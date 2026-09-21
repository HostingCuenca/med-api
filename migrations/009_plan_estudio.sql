-- =====================================================================
-- 009_plan_estudio.sql
-- Plan de estudio del alumno: objetivos con progreso automático y tareas libres.
-- Las metas (fecha del examen, preguntas/semana, minutos de lectura/semana) viven en
-- sim_usuario_stats.datos->'plan'->carrera. Idempotente.
-- Aplicar:  node migrations/run.js 009_plan_estudio.sql
-- =====================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS plan_objetivos (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    usuario_id     uuid NOT NULL REFERENCES perfiles_usuario(id) ON DELETE CASCADE,
    carrera        text NOT NULL CHECK (carrera IN ('medicina', 'odontologia', 'enfermeria')),
    tipo           text NOT NULL CHECK (tipo IN ('tarea', 'area', 'material', 'clase', 'preguntas')),
    ref_id         text,                       -- area_id | material_id | clase_id según tipo
    titulo         text NOT NULL,
    descripcion    text,
    meta_valor     int,                        -- tipo 'preguntas': cuántas
    fecha_limite   date,
    orden          int NOT NULL DEFAULT 0,
    hecho          boolean NOT NULL DEFAULT false,
    hecho_en       timestamptz,
    origen         text NOT NULL DEFAULT 'manual' CHECK (origen IN ('manual', 'sugerido')),
    creado_en      timestamptz NOT NULL DEFAULT now(),
    actualizado_en timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_plan_objetivos_usuario ON plan_objetivos (usuario_id, carrera, hecho, fecha_limite);

COMMIT;
