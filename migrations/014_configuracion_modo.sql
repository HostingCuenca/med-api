-- =====================================================================
-- 014_configuracion_modo.sql
-- Garantiza simulacros.configuracion_modo (la usa el "Repaso de mis errores" legacy) y evita que dos envíos
-- simultáneos creen dos simulacros ocultos de repaso para el mismo curso. Idempotente e instantáneo.
-- Aplicar:  node migrations/run.js 014_configuracion_modo.sql
-- =====================================================================
ALTER TABLE simulacros ADD COLUMN IF NOT EXISTS configuracion_modo jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS uq_simulacro_repaso_por_curso ON simulacros (curso_id) WHERE configuracion_modo->>'sistema' = 'repaso_errores';
