-- =====================================================================
-- 012_dispositivo_huella_hw.sql
-- Huella de hardware del dispositivo: varios navegadores en la misma computadora comparten huella y se
-- agrupan como UN dispositivo (antes cada navegador contaba como uno distinto). Idempotente.
-- Aplicar:  node migrations/run.js 012_dispositivo_huella_hw.sql
-- =====================================================================
BEGIN;
ALTER TABLE dispositivos_usuario ADD COLUMN IF NOT EXISTS huella_hw text;
CREATE INDEX IF NOT EXISTS idx_dispositivos_usuario_hw ON dispositivos_usuario (usuario_id, huella_hw) WHERE revocado_en IS NULL;
COMMIT;
