-- =====================================================================
-- 002_simulador_ruta_aprendizaje.sql
-- Ruta de aprendizaje (unidades → lecciones), progreso por lección,
-- XP / racha por usuario y campos JSONB flexibles. Idempotente.
-- Requiere: 001_simulador_interactivo.sql
-- =====================================================================
BEGIN;

-- ---------------------------------------------------------------------
-- 1. Datos flexibles (JSONB) en sesiones y respuestas
-- ---------------------------------------------------------------------
ALTER TABLE sim_sesiones          ADD COLUMN IF NOT EXISTS datos jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE sim_sesion_preguntas  ADD COLUMN IF NOT EXISTS datos jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Nuevos orígenes de sesión: lección de la ruta y prueba de unidad
ALTER TABLE sim_sesiones DROP CONSTRAINT IF EXISTS sim_sesiones_origen_check;
ALTER TABLE sim_sesiones ADD CONSTRAINT sim_sesiones_origen_check
    CHECK (origen IN ('area', 'aleatorio', 'errores', 'adaptativo', 'simulacro', 'leccion', 'prueba_unidad'));

-- ---------------------------------------------------------------------
-- 2. Ruta de aprendizaje
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sim_ruta_unidades (
    id        serial PRIMARY KEY,
    carrera   text NOT NULL CHECK (carrera IN ('medicina', 'odontologia', 'enfermeria')),
    orden     int  NOT NULL,
    titulo    text NOT NULL,
    subtitulo text,
    tipo      text NOT NULL DEFAULT 'simulacro' CHECK (tipo IN ('simulacro', 'area', 'custom')),
    ref_id    text,                                   -- simulacro_id / area_id según tipo
    curso_id  uuid,                                   -- para control de acceso
    color     text,
    config    jsonb NOT NULL DEFAULT '{}'::jsonb,
    activa    boolean NOT NULL DEFAULT true,
    creada_en timestamptz NOT NULL DEFAULT now(),
    UNIQUE (carrera, tipo, ref_id)
);
CREATE INDEX IF NOT EXISTS idx_sim_ruta_unidades_carrera ON sim_ruta_unidades (carrera, orden) WHERE activa;

CREATE TABLE IF NOT EXISTS sim_ruta_lecciones (
    id           serial PRIMARY KEY,
    unidad_id    int NOT NULL REFERENCES sim_ruta_unidades(id) ON DELETE CASCADE,
    orden        int NOT NULL,
    titulo       text NOT NULL,
    pregunta_ids uuid[] NOT NULL,
    config       jsonb NOT NULL DEFAULT '{}'::jsonb,
    activa       boolean NOT NULL DEFAULT true,
    UNIQUE (unidad_id, orden)
);

CREATE TABLE IF NOT EXISTS sim_ruta_progreso (
    usuario_id     uuid NOT NULL REFERENCES perfiles_usuario(id) ON DELETE CASCADE,
    leccion_id     int  NOT NULL REFERENCES sim_ruta_lecciones(id) ON DELETE CASCADE,
    estado         text NOT NULL DEFAULT 'en_curso' CHECK (estado IN ('en_curso', 'completada', 'dominada')),
    mejor_acierto  numeric(5,2),
    intentos       int NOT NULL DEFAULT 0,
    completada_en  timestamptz,
    actualizado_en timestamptz NOT NULL DEFAULT now(),
    datos          jsonb NOT NULL DEFAULT '{}'::jsonb,
    PRIMARY KEY (usuario_id, leccion_id)
);

CREATE TABLE IF NOT EXISTS sim_ruta_unidad_progreso (
    usuario_id      uuid NOT NULL REFERENCES perfiles_usuario(id) ON DELETE CASCADE,
    unidad_id       int  NOT NULL REFERENCES sim_ruta_unidades(id) ON DELETE CASCADE,
    prueba_aprobada boolean NOT NULL DEFAULT false,
    mejor_prueba    numeric(5,2),
    intentos_prueba int NOT NULL DEFAULT 0,
    dominada_en     timestamptz,
    datos           jsonb NOT NULL DEFAULT '{}'::jsonb,
    PRIMARY KEY (usuario_id, unidad_id)
);

-- ---------------------------------------------------------------------
-- 3. XP y racha por usuario
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sim_usuario_stats (
    usuario_id        uuid PRIMARY KEY REFERENCES perfiles_usuario(id) ON DELETE CASCADE,
    xp                int NOT NULL DEFAULT 0,
    racha_dias        int NOT NULL DEFAULT 0,
    mejor_racha       int NOT NULL DEFAULT 0,
    ultimo_dia_activo date,
    datos             jsonb NOT NULL DEFAULT '{}'::jsonb,
    actualizado_en    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 4. Generar la ruta desde los simulacros de origen (idempotente)
--    Unidad = simulacro legacy; lección = bloque de 10 preguntas en su orden original.
-- ---------------------------------------------------------------------
INSERT INTO sim_ruta_unidades (carrera, orden, titulo, subtitulo, tipo, ref_id, curso_id, config)
SELECT cc.carrera,
       row_number() OVER (PARTITION BY cc.carrera ORDER BY c.es_gratuito DESC, s.fecha_creacion, s.id),
       s.titulo,
       c.titulo,
       'simulacro',
       s.id::text,
       c.id,
       jsonb_build_object('simulacroId', s.id, 'cursoId', c.id, 'esGratuito', c.es_gratuito, 'creadoOriginal', s.fecha_creacion)
FROM simulacros s
JOIN cursos c ON c.id = s.curso_id
JOIN sim_cursos_carrera cc ON cc.curso_id = c.id
WHERE EXISTS (SELECT 1 FROM sim_pregunta_origenes o WHERE o.simulacro_id = s.id)
ON CONFLICT (carrera, tipo, ref_id) DO NOTHING;

WITH base AS (
    SELECT DISTINCT ON (u.id, o.pregunta_id)
           u.id AS unidad_id, o.pregunta_id, p.fecha_creacion, p.id AS legacy_id
    FROM sim_ruta_unidades u
    JOIN sim_pregunta_origenes o ON o.simulacro_id::text = u.ref_id
    JOIN sim_preguntas q ON q.id = o.pregunta_id AND q.activa
    JOIN preguntas p ON p.id = o.pregunta_legacy_id
    WHERE u.tipo = 'simulacro'
      AND NOT EXISTS (SELECT 1 FROM sim_ruta_lecciones l WHERE l.unidad_id = u.id)
    ORDER BY u.id, o.pregunta_id, p.fecha_creacion
),
numeradas AS (
    SELECT unidad_id, pregunta_id,
           row_number() OVER (PARTITION BY unidad_id ORDER BY fecha_creacion, legacy_id) AS rn,
           COUNT(*) OVER (PARTITION BY unidad_id) AS total
    FROM base
),
grupos AS (
    -- bloques de 10; si el último bloque tiene <5 preguntas se fusiona con el anterior
    SELECT unidad_id, pregunta_id, rn,
           LEAST(((rn - 1) / 10) + 1,
                 GREATEST(1, CASE WHEN total % 10 < 5 THEN total / 10 ELSE CEIL(total / 10.0)::int END)) AS leccion_orden
    FROM numeradas
)
INSERT INTO sim_ruta_lecciones (unidad_id, orden, titulo, pregunta_ids)
SELECT unidad_id, leccion_orden, 'Lección ' || leccion_orden, array_agg(pregunta_id ORDER BY rn)
FROM grupos
GROUP BY unidad_id, leccion_orden
ON CONFLICT (unidad_id, orden) DO NOTHING;

COMMIT;

SELECT 'unidades' AS tabla, COUNT(*) FROM sim_ruta_unidades
UNION ALL SELECT 'lecciones', COUNT(*) FROM sim_ruta_lecciones
UNION ALL SELECT 'preguntas_en_ruta', SUM(array_length(pregunta_ids, 1)) FROM sim_ruta_lecciones;
