-- =====================================================================
-- 013_simulacro_etiquetas.sql
-- Etiquetas a nivel de simulacro (bloque): el admin marca "Año 2025" en el simulacro y todas sus preguntas
-- del banco la heredan (y las nuevas al sincronizarse). Arranque: año detectado en el título del simulacro.
-- Idempotente. Aplicar:  node migrations/run.js 013_simulacro_etiquetas.sql
-- =====================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS sim_simulacro_etiquetas (
    simulacro_id uuid NOT NULL,                 -- simulacros.id (sin FK: el legacy puede borrarse)
    etiqueta_id  int  NOT NULL REFERENCES sim_etiquetas(id) ON DELETE CASCADE,
    asignada_en  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (simulacro_id, etiqueta_id)
);

-- Arranque: año del título ("EXAMEN MAYO 2025", "- 2025", "MAYO 2026")
INSERT INTO sim_simulacro_etiquetas (simulacro_id, etiqueta_id)
SELECT s.id, e.id
FROM simulacros s
JOIN sim_etiqueta_grupos g ON g.slug = 'anio'
JOIN sim_etiquetas e ON e.grupo_id = g.id AND e.slug = (regexp_match(s.titulo, '(20[2-3][0-9])'))[1]
ON CONFLICT DO NOTHING;

-- Propagar a las preguntas del banco que vienen de esos simulacros (como 'auto')
INSERT INTO sim_pregunta_etiquetas (pregunta_id, etiqueta_id, origen)
SELECT DISTINCT o.pregunta_id, se.etiqueta_id, 'auto'
FROM sim_simulacro_etiquetas se JOIN sim_pregunta_origenes o ON o.simulacro_id = se.simulacro_id
ON CONFLICT DO NOTHING;

COMMIT;

SELECT e.nombre AS anio, COUNT(*) AS simulacros FROM sim_simulacro_etiquetas se JOIN sim_etiquetas e ON e.id = se.etiqueta_id GROUP BY 1 ORDER BY 1;
