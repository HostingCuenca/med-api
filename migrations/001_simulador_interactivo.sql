-- =====================================================================
-- 001_simulador_interactivo.sql
-- Módulo "Simulador Interactivo": banco de preguntas + sesiones con estado
-- + progreso por estudiante. NO modifica ninguna tabla legacy.
-- Idempotente: se puede ejecutar varias veces.
-- Aplicar:  psql -d <db> -f migrations/001_simulador_interactivo.sql
-- =====================================================================

BEGIN;

-- ---------------------------------------------------------------------
-- 1. Carrera de cada curso (derivada del título, editable por admin)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sim_cursos_carrera (
    curso_id   uuid PRIMARY KEY REFERENCES cursos(id) ON DELETE CASCADE,
    carrera    text NOT NULL CHECK (carrera IN ('medicina', 'odontologia', 'enfermeria')),
    creado_en  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO sim_cursos_carrera (curso_id, carrera)
SELECT c.id,
       CASE
           WHEN c.titulo ILIKE '%odontolog%' THEN 'odontologia'
           WHEN c.titulo ILIKE '%enfermer%'  THEN 'enfermeria'
           ELSE 'medicina'
       END
FROM cursos c
WHERE c.titulo ILIKE '%medicina%' OR c.titulo ILIKE '%odontolog%' OR c.titulo ILIKE '%enfermer%'
   OR c.titulo ILIKE '%cardiolog%' OR c.titulo ILIKE '%bioética%' OR c.titulo ILIKE '%bioetica%'
ON CONFLICT (curso_id) DO NOTHING;

-- ---------------------------------------------------------------------
-- 2. Áreas (taxonomía). Por ahora una área "General" por carrera;
--    la recategorización por especialidad se hace después.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sim_areas (
    id        serial PRIMARY KEY,
    carrera   text NOT NULL CHECK (carrera IN ('medicina', 'odontologia', 'enfermeria')),
    nombre    text NOT NULL,
    slug      text NOT NULL,
    color     text,
    orden     int  NOT NULL DEFAULT 0,
    activa    boolean NOT NULL DEFAULT true,
    UNIQUE (carrera, slug)
);

INSERT INTO sim_areas (carrera, nombre, slug, color, orden) VALUES
    ('medicina',    'Medicina general',    'general', '#1e40af', 0),
    ('odontologia', 'Odontología general', 'general', '#1e40af', 0),
    ('enfermeria',  'Enfermería general',  'general', '#1e40af', 0)
ON CONFLICT (carrera, slug) DO NOTHING;

-- ---------------------------------------------------------------------
-- 3. Banco de preguntas (deduplicado) + opciones
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sim_preguntas (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    carrera              text NOT NULL CHECK (carrera IN ('medicina', 'odontologia', 'enfermeria')),
    area_id              int REFERENCES sim_areas(id) ON DELETE SET NULL,
    tema                 text,
    dificultad           smallint CHECK (dificultad BETWEEN 1 AND 3),
    enunciado            text NOT NULL,
    explicacion          text,
    imagen_url           text,
    hash_contenido       text NOT NULL,          -- md5(enunciado + opciones) para deduplicar
    activa               boolean NOT NULL DEFAULT true,
    creada_en            timestamptz NOT NULL DEFAULT now(),
    actualizada_en       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (carrera, hash_contenido)
);
CREATE INDEX IF NOT EXISTS idx_sim_preguntas_carrera_area ON sim_preguntas (carrera, area_id) WHERE activa;

CREATE TABLE IF NOT EXISTS sim_opciones (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    pregunta_id uuid NOT NULL REFERENCES sim_preguntas(id) ON DELETE CASCADE,
    texto       text NOT NULL,
    es_correcta boolean NOT NULL DEFAULT false,
    orden       smallint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sim_opciones_pregunta ON sim_opciones (pregunta_id);

-- Trazabilidad: de qué pregunta/simulacro/curso legacy proviene cada pregunta del banco.
-- Una pregunta del banco puede venir de varias legacy (duplicados) y de varios cursos.
CREATE TABLE IF NOT EXISTS sim_pregunta_origenes (
    pregunta_id        uuid NOT NULL REFERENCES sim_preguntas(id) ON DELETE CASCADE,
    pregunta_legacy_id uuid NOT NULL,                 -- preguntas.id (sin FK: el legacy puede borrarse)
    simulacro_id       uuid,                          -- simulacros.id
    simulacro_titulo   text,
    curso_id           uuid,                          -- cursos.id
    PRIMARY KEY (pregunta_legacy_id)
);
CREATE INDEX IF NOT EXISTS idx_sim_origenes_pregunta ON sim_pregunta_origenes (pregunta_id);
CREATE INDEX IF NOT EXISTS idx_sim_origenes_curso ON sim_pregunta_origenes (curso_id);
CREATE INDEX IF NOT EXISTS idx_sim_origenes_simulacro ON sim_pregunta_origenes (simulacro_id);

-- ---------------------------------------------------------------------
-- 4. Sesiones (intento con estado en servidor)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sim_sesiones (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    usuario_id         uuid NOT NULL REFERENCES perfiles_usuario(id) ON DELETE CASCADE,
    carrera            text NOT NULL CHECK (carrera IN ('medicina', 'odontologia', 'enfermeria')),
    modo               text NOT NULL CHECK (modo IN ('practica', 'examen')),
    origen             text NOT NULL CHECK (origen IN ('area', 'aleatorio', 'errores', 'adaptativo', 'simulacro')),
    config             jsonb NOT NULL DEFAULT '{}'::jsonb,
    estado             text NOT NULL DEFAULT 'en_curso' CHECK (estado IN ('en_curso', 'finalizada', 'abandonada')),
    total_preguntas    int NOT NULL,
    respondidas        int NOT NULL DEFAULT 0,
    correctas          int NOT NULL DEFAULT 0,
    puntaje            numeric(5,2),
    tiempo_limite_seg  int,
    tiempo_empleado_seg int,
    iniciada_en        timestamptz NOT NULL DEFAULT now(),
    finalizada_en      timestamptz,
    ultima_actividad   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sim_sesiones_usuario ON sim_sesiones (usuario_id, estado, iniciada_en DESC);

-- Preguntas asignadas a la sesión (orden y barajado de opciones persistidos) + respuesta
CREATE TABLE IF NOT EXISTS sim_sesion_preguntas (
    sesion_id      uuid NOT NULL REFERENCES sim_sesiones(id) ON DELETE CASCADE,
    pregunta_id    uuid NOT NULL REFERENCES sim_preguntas(id),
    orden          smallint NOT NULL,
    orden_opciones uuid[] NOT NULL,                  -- ids de sim_opciones en el orden mostrado
    opcion_id      uuid REFERENCES sim_opciones(id) ON DELETE SET NULL,
    es_correcta    boolean,
    tiempo_seg     int,
    marcada        boolean NOT NULL DEFAULT false,
    respondida_en  timestamptz,
    PRIMARY KEY (sesion_id, pregunta_id)
);
CREATE INDEX IF NOT EXISTS idx_sim_sesion_preguntas_pregunta ON sim_sesion_preguntas (pregunta_id);

-- ---------------------------------------------------------------------
-- 5. Progreso por estudiante y pregunta (base para debilidades)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sim_progreso (
    usuario_id      uuid NOT NULL REFERENCES perfiles_usuario(id) ON DELETE CASCADE,
    pregunta_id     uuid NOT NULL REFERENCES sim_preguntas(id) ON DELETE CASCADE,
    veces_vista     int NOT NULL DEFAULT 0,
    veces_correcta  int NOT NULL DEFAULT 0,
    racha           int NOT NULL DEFAULT 0,          -- aciertos consecutivos
    ultima_correcta boolean,
    ultima_vez      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (usuario_id, pregunta_id)
);
CREATE INDEX IF NOT EXISTS idx_sim_progreso_pendientes ON sim_progreso (usuario_id) WHERE ultima_correcta = false;

-- Vista: dominio por usuario y área
CREATE OR REPLACE VIEW sim_v_progreso_area AS
SELECT p.usuario_id,
       q.carrera,
       q.area_id,
       COUNT(*)                                       AS preguntas_vistas,
       SUM(p.veces_vista)                             AS respuestas,
       SUM(p.veces_correcta)                          AS correctas,
       COUNT(*) FILTER (WHERE p.ultima_correcta = false) AS errores_pendientes,
       COUNT(*) FILTER (WHERE p.racha >= 2)           AS dominadas,
       ROUND(100.0 * SUM(p.veces_correcta) / NULLIF(SUM(p.veces_vista), 0), 1) AS acierto_pct
FROM sim_progreso p
JOIN sim_preguntas q ON q.id = p.pregunta_id
GROUP BY p.usuario_id, q.carrera, q.area_id;

-- ---------------------------------------------------------------------
-- 6. Importación del banco desde las tablas legacy (idempotente)
-- ---------------------------------------------------------------------
-- 6a. Preguntas legacy con su firma de contenido
CREATE TEMP TABLE tmp_legacy AS
SELECT p.id            AS pregunta_legacy_id,
       s.id            AS simulacro_id,
       s.titulo        AS simulacro_titulo,
       c.id            AS curso_id,
       cc.carrera,
       p.enunciado,
       p.explicacion,
       NULLIF(TRIM(p.imagen_url), '') AS imagen_url,
       p.fecha_creacion,
       md5(lower(regexp_replace(TRIM(p.enunciado), '\s+', ' ', 'g')) || '|' ||
           (SELECT string_agg(lower(regexp_replace(TRIM(o.texto_opcion), '\s+', ' ', 'g')) || ':' || o.es_correcta::text, '|' ORDER BY o.orden)
            FROM opciones_respuesta o WHERE o.pregunta_id = p.id)) AS hash_contenido
FROM preguntas p
JOIN simulacros s ON s.id = p.simulacro_id
JOIN cursos c ON c.id = s.curso_id
JOIN sim_cursos_carrera cc ON cc.curso_id = c.id
WHERE p.tipo_pregunta = 'multiple'
  AND NOT EXISTS (SELECT 1 FROM sim_pregunta_origenes o WHERE o.pregunta_legacy_id = p.id);

-- 6b. Canónica por (carrera, hash): la más antigua
CREATE TEMP TABLE tmp_canonicas AS
SELECT DISTINCT ON (carrera, hash_contenido) *
FROM tmp_legacy
ORDER BY carrera, hash_contenido, fecha_creacion, pregunta_legacy_id;

-- 6c. Insertar en el banco las que aún no existen
INSERT INTO sim_preguntas (carrera, area_id, enunciado, explicacion, imagen_url, hash_contenido, creada_en)
SELECT t.carrera,
       (SELECT a.id FROM sim_areas a WHERE a.carrera = t.carrera AND a.slug = 'general'),
       t.enunciado, t.explicacion, t.imagen_url, t.hash_contenido, t.fecha_creacion
FROM tmp_canonicas t
ON CONFLICT (carrera, hash_contenido) DO NOTHING;

-- 6d. Opciones (solo para preguntas del banco recién creadas, sin opciones aún)
INSERT INTO sim_opciones (pregunta_id, texto, es_correcta, orden)
SELECT q.id, TRIM(o.texto_opcion), o.es_correcta, o.orden
FROM tmp_canonicas t
JOIN sim_preguntas q ON q.carrera = t.carrera AND q.hash_contenido = t.hash_contenido
JOIN opciones_respuesta o ON o.pregunta_id = t.pregunta_legacy_id
WHERE NOT EXISTS (SELECT 1 FROM sim_opciones so WHERE so.pregunta_id = q.id);

-- 6e. Orígenes: TODAS las legacy (canónicas y duplicadas) apuntan a su pregunta del banco
INSERT INTO sim_pregunta_origenes (pregunta_id, pregunta_legacy_id, simulacro_id, simulacro_titulo, curso_id)
SELECT q.id, t.pregunta_legacy_id, t.simulacro_id, t.simulacro_titulo, t.curso_id
FROM tmp_legacy t
JOIN sim_preguntas q ON q.carrera = t.carrera AND q.hash_contenido = t.hash_contenido
ON CONFLICT (pregunta_legacy_id) DO NOTHING;

DROP TABLE tmp_canonicas;
DROP TABLE tmp_legacy;

COMMIT;

-- Resumen
SELECT 'sim_preguntas' AS tabla, COUNT(*) FROM sim_preguntas
UNION ALL SELECT 'sim_opciones', COUNT(*) FROM sim_opciones
UNION ALL SELECT 'sim_pregunta_origenes', COUNT(*) FROM sim_pregunta_origenes
UNION ALL SELECT 'sim_cursos_carrera', COUNT(*) FROM sim_cursos_carrera
UNION ALL SELECT 'sim_areas', COUNT(*) FROM sim_areas;
