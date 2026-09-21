-- =====================================================================
-- 007_cronogramas.sql
-- Cronogramas de curso: guía día a día (bloque → sección → clase) con fecha,
-- modalidad y vínculo opcional a la clase grabada del curso. Idempotente.
-- Aplicar:  node migrations/run.js 007_cronogramas.sql
-- =====================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS cronogramas (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    curso_id        uuid NOT NULL REFERENCES cursos(id) ON DELETE CASCADE,
    titulo          text NOT NULL,
    descripcion     text,
    cohorte         text,                          -- "EHEP CACES MAYO 2026"
    fecha_inicio    date,
    fecha_fin       date,
    fecha_examen    date,
    examen_etiqueta text,                          -- "Examen EHEP CACES · 30/31 de mayo de 2026"
    publicado       boolean NOT NULL DEFAULT true, -- visible para los alumnos
    activo          boolean NOT NULL DEFAULT true,
    origen          text,                          -- archivo/PDF del que se importó
    creado_por      uuid,
    creado_en       timestamptz NOT NULL DEFAULT now(),
    actualizado_en  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cronogramas_curso ON cronogramas (curso_id) WHERE activo;

CREATE TABLE IF NOT EXISTS cronograma_items (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    cronograma_id  uuid NOT NULL REFERENCES cronogramas(id) ON DELETE CASCADE,
    fecha          date NOT NULL,
    orden          int  NOT NULL DEFAULT 0,        -- orden dentro del día
    bloque         text,                           -- "2. Medicina Interna"
    seccion        text,                           -- "NEFROLOGÍA Y UROLOGÍA"
    titulo         text NOT NULL,                  -- "SÍNDROME NEFRÓTICO VS SÍNDROME NEFRÍTICO"
    tipo           text NOT NULL DEFAULT 'clase' CHECK (tipo IN ('clase', 'repaso', 'evaluacion', 'evento', 'descanso')),
    modalidad      text CHECK (modalidad IS NULL OR modalidad IN ('asincronica', 'en_vivo')),
    hora           time,
    link           text,                           -- enlace de la sesión en vivo, si aplica
    notas          text,
    clase_id       uuid REFERENCES clases(id) ON DELETE SET NULL,   -- clase grabada del curso
    creado_en      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cronograma_items_fecha ON cronograma_items (cronograma_id, fecha, orden);

-- Marca manual "hecho" del alumno para items sin clase vinculada (los vinculados usan progreso_clases)
CREATE TABLE IF NOT EXISTS cronograma_marcas (
    usuario_id uuid NOT NULL REFERENCES perfiles_usuario(id) ON DELETE CASCADE,
    item_id    uuid NOT NULL REFERENCES cronograma_items(id) ON DELETE CASCADE,
    hecho_en   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (usuario_id, item_id)
);

COMMIT;
