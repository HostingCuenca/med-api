-- =====================================================================
-- 010_sesiones_dispositivos.sql
-- Sesiones con estado en el servidor + dispositivos por usuario + IP/ciudad.
-- Objetivo: limitar cuentas compartidas (máx. N dispositivos y N sesiones activas,
-- la más antigua se expulsa), poder revocar tokens y saber quién está en línea y desde dónde.
-- Idempotente. Aplicar:  node migrations/run.js 010_sesiones_dispositivos.sql
-- =====================================================================
BEGIN;

-- Dispositivo = navegador concreto (UUID que genera el front y guarda en localStorage)
CREATE TABLE IF NOT EXISTS dispositivos_usuario (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    usuario_id      uuid NOT NULL REFERENCES perfiles_usuario(id) ON DELETE CASCADE,
    dispositivo_id  text NOT NULL,                  -- UUID del navegador
    nombre          text,                           -- "Chrome · Windows"
    navegador       text,
    sistema         text,
    tipo            text NOT NULL DEFAULT 'pc' CHECK (tipo IN ('pc', 'movil', 'tablet', 'otro')),
    huella          text,                           -- plataforma/pantalla/idioma que manda el front
    primera_vez     timestamptz NOT NULL DEFAULT now(),
    ultima_vez      timestamptz NOT NULL DEFAULT now(),
    ultima_ip       inet,
    ultima_ciudad   text,
    ultimo_pais     text,
    revocado_en     timestamptz,
    revocado_por    uuid REFERENCES perfiles_usuario(id) ON DELETE SET NULL,
    motivo_revocado text,
    UNIQUE (usuario_id, dispositivo_id)
);
CREATE INDEX IF NOT EXISTS idx_dispositivos_usuario_activos ON dispositivos_usuario (usuario_id) WHERE revocado_en IS NULL;

-- Sesión = un login. Su id viaja dentro del JWT (sid); si está revocada el token deja de valer.
CREATE TABLE IF NOT EXISTS sesiones_usuario (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    usuario_id       uuid NOT NULL REFERENCES perfiles_usuario(id) ON DELETE CASCADE,
    dispositivo_id   uuid REFERENCES dispositivos_usuario(id) ON DELETE SET NULL,
    proveedor        text NOT NULL DEFAULT 'password' CHECK (proveedor IN ('password', 'google')),
    ip               inet,
    ciudad           text,
    pais             text,
    user_agent       text,
    creada_en        timestamptz NOT NULL DEFAULT now(),
    ultima_actividad timestamptz NOT NULL DEFAULT now(),
    expira_en        timestamptz NOT NULL,
    revocada_en      timestamptz,
    motivo           text CHECK (motivo IN ('logout', 'expulsada', 'dispositivo', 'admin', 'password', 'expirada', 'usuario')),
    revocada_por     uuid REFERENCES perfiles_usuario(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_sesiones_usuario_activas ON sesiones_usuario (usuario_id, ultima_actividad DESC) WHERE revocada_en IS NULL;
CREATE INDEX IF NOT EXISTS idx_sesiones_ultima_actividad ON sesiones_usuario (ultima_actividad DESC) WHERE revocada_en IS NULL;

-- Cambios de IP dentro de una sesión (para ver desde dónde se conecta cada cuenta)
CREATE TABLE IF NOT EXISTS sesion_ips (
    id        bigserial PRIMARY KEY,
    sesion_id uuid NOT NULL REFERENCES sesiones_usuario(id) ON DELETE CASCADE,
    usuario_id uuid NOT NULL,
    ip        inet NOT NULL,
    ciudad    text,
    pais      text,
    visto_en  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sesion_ips_usuario ON sesion_ips (usuario_id, visto_en DESC);

-- Límites por usuario (NULL = usar el global de .env) y bloqueo manual
CREATE TABLE IF NOT EXISTS usuario_seguridad (
    usuario_id       uuid PRIMARY KEY REFERENCES perfiles_usuario(id) ON DELETE CASCADE,
    max_dispositivos int,
    max_sesiones     int,
    notas            text,
    actualizado_por  uuid REFERENCES perfiles_usuario(id) ON DELETE SET NULL,
    actualizado_en   timestamptz NOT NULL DEFAULT now()
);

COMMIT;
