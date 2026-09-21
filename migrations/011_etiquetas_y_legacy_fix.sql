-- =====================================================================
-- 011_etiquetas_y_legacy_fix.sql
-- 1) Legacy: editar/borrar una opción ya NO borra las respuestas históricas de los alumnos
--    (respuestas_usuario.opcion_seleccionada_id pasa de ON DELETE CASCADE a ON DELETE SET NULL;
--    es_correcta y puntaje_obtenido ya están guardados en la propia fila).
-- 2) Etiquetas libres para el banco de preguntas (institución, año, tipo de examen, tema...).
--    Las crea el admin; una pregunta puede tener 0..N. Sirven de filtro para admin y alumnos.
-- Idempotente. Aplicar:  node migrations/run.js 011_etiquetas_y_legacy_fix.sql
-- =====================================================================
BEGIN;

-- ---------- 1. FK legacy ----------
-- Seguridad: la columna debe admitir NULL para que ON DELETE SET NULL funcione (idempotente)
ALTER TABLE respuestas_usuario ALTER COLUMN opcion_seleccionada_id DROP NOT NULL;
ALTER TABLE respuestas_usuario DROP CONSTRAINT IF EXISTS respuestas_usuario_opcion_seleccionada_id_fkey;
ALTER TABLE respuestas_usuario
    ADD CONSTRAINT respuestas_usuario_opcion_seleccionada_id_fkey
    FOREIGN KEY (opcion_seleccionada_id) REFERENCES opciones_respuesta(id) ON UPDATE CASCADE ON DELETE SET NULL
    NOT VALID;   -- no revalida las ~390k filas con lock de escritura; se valida abajo, fuera de la transacción

-- ---------- 2. Etiquetas ----------
CREATE TABLE IF NOT EXISTS sim_etiqueta_grupos (
    id       serial PRIMARY KEY,
    nombre   text NOT NULL,            -- "Institución", "Año", "Tipo de examen"
    slug     text NOT NULL UNIQUE,
    color    text NOT NULL DEFAULT '#1e40af',
    orden    int  NOT NULL DEFAULT 0,
    visible_alumno boolean NOT NULL DEFAULT true,   -- si el alumno puede filtrar por este grupo en el entrenador
    activo   boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS sim_etiquetas (
    id        serial PRIMARY KEY,
    grupo_id  int NOT NULL REFERENCES sim_etiqueta_grupos(id) ON DELETE CASCADE,
    nombre    text NOT NULL,           -- "U. de Cuenca", "2025", "Examen San Francisco"
    slug      text NOT NULL,
    descripcion text,
    activa    boolean NOT NULL DEFAULT true,
    creada_en timestamptz NOT NULL DEFAULT now(),
    UNIQUE (grupo_id, slug)
);

CREATE TABLE IF NOT EXISTS sim_pregunta_etiquetas (
    pregunta_id uuid NOT NULL REFERENCES sim_preguntas(id) ON DELETE CASCADE,
    etiqueta_id int  NOT NULL REFERENCES sim_etiquetas(id) ON DELETE CASCADE,
    asignada_en timestamptz NOT NULL DEFAULT now(),
    origen      text NOT NULL DEFAULT 'manual' CHECK (origen IN ('manual', 'auto')),
    PRIMARY KEY (pregunta_id, etiqueta_id)
);
CREATE INDEX IF NOT EXISTS idx_sim_pregunta_etiquetas_etiqueta ON sim_pregunta_etiquetas (etiqueta_id);

-- Grupos de arranque (el admin puede renombrar, crear más o desactivar)
INSERT INTO sim_etiqueta_grupos (nombre, slug, color, orden) VALUES
    ('Tipo de examen', 'tipo-examen', '#1e40af', 1),
    ('Institución',    'institucion', '#7c3aed', 2),
    ('Año',            'anio',        '#0891b2', 3),
    ('Convocatoria',   'convocatoria','#059669', 4),
    ('Fuente',         'fuente',      '#d97706', 5)
ON CONFLICT (slug) DO NOTHING;

-- Arranque automático desde los títulos de los simulacros de origen:
--   "EXAMEN MAYO 2025 PT. 4" → Año 2025, Convocatoria "Mayo 2025", Tipo "CACES"
--   " - 2025" / "2026" sueltos → Año
CREATE TEMP TABLE tmp_orig AS
SELECT DISTINCT o.pregunta_id, lower(o.simulacro_titulo) AS t
FROM sim_pregunta_origenes o WHERE o.simulacro_titulo IS NOT NULL;

-- Año
INSERT INTO sim_etiquetas (grupo_id, nombre, slug)
SELECT g.id, y, y FROM (SELECT DISTINCT (regexp_match(t, '(20[2-3][0-9])'))[1] AS y FROM tmp_orig) s
JOIN sim_etiqueta_grupos g ON g.slug = 'anio' WHERE y IS NOT NULL
ON CONFLICT (grupo_id, slug) DO NOTHING;
INSERT INTO sim_pregunta_etiquetas (pregunta_id, etiqueta_id, origen)
SELECT o.pregunta_id, e.id, 'auto' FROM tmp_orig o
JOIN sim_etiqueta_grupos g ON g.slug = 'anio'
JOIN sim_etiquetas e ON e.grupo_id = g.id AND e.slug = (regexp_match(o.t, '(20[2-3][0-9])'))[1]
ON CONFLICT DO NOTHING;

-- Convocatoria "mes año"
INSERT INTO sim_etiquetas (grupo_id, nombre, slug)
SELECT g.id, initcap(m[1]) || ' ' || m[2], m[1] || '-' || m[2]
FROM (SELECT DISTINCT regexp_match(t, '(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\s+(20[2-3][0-9])') AS m FROM tmp_orig) s
JOIN sim_etiqueta_grupos g ON g.slug = 'convocatoria' WHERE m IS NOT NULL
ON CONFLICT (grupo_id, slug) DO NOTHING;
INSERT INTO sim_pregunta_etiquetas (pregunta_id, etiqueta_id, origen)
SELECT o.pregunta_id, e.id, 'auto' FROM tmp_orig o
JOIN sim_etiqueta_grupos g ON g.slug = 'convocatoria'
JOIN LATERAL (SELECT regexp_match(o.t, '(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\s+(20[2-3][0-9])') AS m) x ON x.m IS NOT NULL
JOIN sim_etiquetas e ON e.grupo_id = g.id AND e.slug = x.m[1] || '-' || x.m[2]
ON CONFLICT DO NOTHING;

-- Tipo de examen: los simulacros que dicen "examen" son de examen real CACES; el resto, práctica del curso
INSERT INTO sim_etiquetas (grupo_id, nombre, slug)
SELECT g.id, v.nombre, v.slug FROM sim_etiqueta_grupos g, (VALUES ('CACES / EHEP', 'caces'), ('Práctica del curso', 'practica-curso')) v(nombre, slug)
WHERE g.slug = 'tipo-examen'
ON CONFLICT (grupo_id, slug) DO NOTHING;
INSERT INTO sim_pregunta_etiquetas (pregunta_id, etiqueta_id, origen)
SELECT o.pregunta_id, e.id, 'auto' FROM tmp_orig o
JOIN sim_etiqueta_grupos g ON g.slug = 'tipo-examen'
JOIN sim_etiquetas e ON e.grupo_id = g.id AND e.slug = CASE WHEN o.t LIKE '%examen%' THEN 'caces' ELSE 'practica-curso' END
ON CONFLICT DO NOTHING;

DROP TABLE tmp_orig;

COMMIT;

-- Validación fuera de la transacción: solo SHARE UPDATE EXCLUSIVE (no bloquea a los alumnos que responden)
ALTER TABLE respuestas_usuario VALIDATE CONSTRAINT respuestas_usuario_opcion_seleccionada_id_fkey;

SELECT g.nombre AS grupo, e.nombre AS etiqueta, COUNT(pe.pregunta_id) AS preguntas
FROM sim_etiquetas e JOIN sim_etiqueta_grupos g ON g.id = e.grupo_id
LEFT JOIN sim_pregunta_etiquetas pe ON pe.etiqueta_id = e.id
GROUP BY 1, 2 ORDER BY 1, 2;
