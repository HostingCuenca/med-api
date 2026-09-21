-- =====================================================================
-- 004_biblioteca_lecturas.sql
-- Biblioteca: progreso de lectura de materiales (PDF) por estudiante.
-- NO modifica tablas legacy. Idempotente.
-- Aplicar:  node migrations/run.js 004_biblioteca_lecturas.sql
-- =====================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS biblioteca_lecturas (
    usuario_id        uuid NOT NULL REFERENCES perfiles_usuario(id) ON DELETE CASCADE,
    material_id       uuid NOT NULL REFERENCES materiales(id) ON DELETE CASCADE,
    ultima_pagina     int  NOT NULL DEFAULT 1,
    total_paginas     int,
    pagina_maxima     int  NOT NULL DEFAULT 1,      -- página más lejana alcanzada
    segundos_lectura  int  NOT NULL DEFAULT 0,
    aperturas         int  NOT NULL DEFAULT 0,
    completado        boolean NOT NULL DEFAULT false,
    primera_vez       timestamptz NOT NULL DEFAULT now(),
    ultima_vez        timestamptz NOT NULL DEFAULT now(),
    datos             jsonb NOT NULL DEFAULT '{}'::jsonb,
    PRIMARY KEY (usuario_id, material_id)
);
CREATE INDEX IF NOT EXISTS idx_biblioteca_lecturas_usuario ON biblioteca_lecturas (usuario_id, ultima_vez DESC);

COMMIT;
