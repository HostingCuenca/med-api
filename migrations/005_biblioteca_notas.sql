-- =====================================================================
-- 005_biblioteca_notas.sql
-- Biblioteca: notas personales por página de un material. Idempotente.
-- Aplicar:  node migrations/run.js 005_biblioteca_notas.sql
-- =====================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS biblioteca_notas (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    usuario_id     uuid NOT NULL REFERENCES perfiles_usuario(id) ON DELETE CASCADE,
    material_id    uuid NOT NULL REFERENCES materiales(id) ON DELETE CASCADE,
    pagina         int  NOT NULL DEFAULT 1,
    texto          text NOT NULL,
    color          text,
    creada_en      timestamptz NOT NULL DEFAULT now(),
    actualizada_en timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_biblioteca_notas_material ON biblioteca_notas (usuario_id, material_id, pagina);

COMMIT;