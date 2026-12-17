-- =====================================================================
-- 015_orden_cursos.sql
-- Orden manual de los cursos (Gestión de Cursos → "Ordenar cursos").
-- orden NULL = curso aún sin colocar: sale primero y por fecha, igual que antes de esta migración,
-- así que aplicarla no cambia nada a la vista hasta que el admin guarde un orden. Idempotente e instantáneo.
-- Aplicar ANTES de desplegar el código:  node migrations/run.js 015_orden_cursos.sql
-- =====================================================================
ALTER TABLE cursos ADD COLUMN IF NOT EXISTS orden integer;
