// config/sesiones.js
// Sesiones con estado en el servidor, dispositivos por usuario y límites de cuenta compartida.
//
//  - Cada login crea una fila en sesiones_usuario; su id viaja en el JWT como `sid`.
//  - El middleware valida que la sesión exista y no esté revocada (cacheado 30 s) y actualiza
//    ultima_actividad como máximo cada HEARTBEAT_SEG (eso da "en línea" y "última vez").
//  - Límites (global por .env, por usuario en usuario_seguridad):
//      MAX_DISPOSITIVOS (2): navegadores distintos registrados. Un 3.º reemplaza al más antiguo (y cierra sus sesiones).
//      MAX_SESIONES     (2): sesiones activas a la vez. Una 3.ª expulsa a la más antigua (por última actividad).
//      MAX_DISPOSITIVOS_NUEVOS_30D (3): freno a la rotación de aparatos (revendedores). Al superarlo el login se rechaza.
//    LIMITES_SESIONES=observar registra todo pero no expulsa ni rechaza (modo observación).
const crypto = require('crypto')
const net = require('net')
const pool = require('./database')

let geoip = null
try { geoip = require('geoip-lite') } catch { console.warn('⚠️  geoip-lite no disponible: sin ciudad/país en sesiones') }

const LIMITES = {
    maxDispositivos: parseInt(process.env.MAX_DISPOSITIVOS, 10) || 2,
    maxSesiones: parseInt(process.env.MAX_SESIONES, 10) || 2,
    maxDispositivosNuevos30d: parseInt(process.env.MAX_DISPOSITIVOS_NUEVOS_30D, 10) || 3,
    // Solo se expulsa si se pide explícitamente; si falta la variable, se observa (más seguro en producción)
    aplicar: process.env.LIMITES_SESIONES === 'aplicar',
    // Fecha anunciada a los alumnos desde la que se aplicarán los límites (solo informativa, para el aviso en modo observar)
    desde: /^\d{4}-\d{2}-\d{2}$/.test(process.env.LIMITES_DESDE || '') ? process.env.LIMITES_DESDE : null,
    duracionDias: parseInt(process.env.SESION_DIAS, 10) || 7
}
const HEARTBEAT_SEG = 60
const ONLINE_MIN = 3   // sin actividad en 3 min = desconectado

// ---------- IP y geolocalización ----------
const ipDe = (req) => {
    let ip = req.ip || req.socket?.remoteAddress || ''
    if (ip.startsWith('::ffff:')) ip = ip.slice(7)
    if (ip === '::1') ip = '127.0.0.1'
    // Si X-Forwarded-For trae basura (el puerto del API es alcanzable directo), usar la IP del socket
    if (!net.isIP(ip)) {
        ip = String(req.socket?.remoteAddress || '')
        if (ip.startsWith('::ffff:')) ip = ip.slice(7)
        if (ip === '::1') ip = '127.0.0.1'
    }
    return net.isIP(ip) ? ip : null
}
const geoDe = (ip) => {
    if (!geoip || !ip) return { ciudad: null, pais: null }
    if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) return { ciudad: 'Red local', pais: null }
    const g = geoip.lookup(ip)
    return { ciudad: g?.city || null, pais: g?.country || null }
}

// ---------- Dispositivo ----------
// Parseo mínimo del user-agent (sin dependencias): navegador, sistema y tipo
const parsearUA = (ua = '') => {
    const s = ua || ''
    const navegador =
        /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /SamsungBrowser/.test(s) ? 'Samsung Internet'
        : /Chrome\//.test(s) && !/Chromium/.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox'
        : /Safari\//.test(s) && /Version\//.test(s) ? 'Safari' : 'Navegador'
    const sistema =
        /Windows NT/.test(s) ? 'Windows' : /Android/.test(s) ? 'Android' : /iPhone|iPad|iPod/.test(s) ? 'iOS'
        : /Mac OS X/.test(s) ? 'macOS' : /CrOS/.test(s) ? 'ChromeOS' : /Linux/.test(s) ? 'Linux' : 'Sistema'
    const tipo = /iPad|Tablet|(Android(?!.*Mobile))/.test(s) ? 'tablet' : /Mobi|iPhone|Android/.test(s) ? 'movil' : 'pc'
    return { navegador, sistema, tipo, nombre: `${navegador} · ${sistema}` }
}

// El front manda X-Device-Id (UUID persistente) y X-Device-Info (JSON: platform, screen, lang). Si falta el id,
// se deriva uno del UA+IP (menos estable, pero evita dejar la cuenta sin límite).
const dispositivoDe = (req) => {
    const ua = req.headers['user-agent'] || ''
    const id = String(req.headers['x-device-id'] || '').trim()
    let info = null
    try { info = req.headers['x-device-info'] ? JSON.parse(req.headers['x-device-info']) : null } catch { info = null }
    const dispositivoId = /^[A-Za-z0-9_-]{8,80}$/.test(id) ? id : 'ua:' + crypto.createHash('sha1').update(ua + '|' + ipDe(req)).digest('hex').slice(0, 24)
    const parsed = parsearUA(ua)
    const huella = info ? [info.platform, info.screen, info.lang, info.tz].filter(Boolean).join(' · ').slice(0, 200) : null
    // Huella del equipo (hardware): la misma computadora con Chrome, Firefox o Edge comparte huella → un solo dispositivo
    const huellaHw = info && /^hw[a-z0-9]{1,16}$/.test(String(info.hw || '')) ? String(info.hw) : null
    return { dispositivoId, ua: ua.slice(0, 500), huella, huellaHw, ...parsed }
}

// ---------- Límites efectivos ----------
const limitesDe = async (userId, client = pool) => {
    const r = await client.query('SELECT max_dispositivos, max_sesiones FROM usuario_seguridad WHERE usuario_id = $1', [userId])
    const s = r.rows[0] || {}
    return {
        maxDispositivos: s.max_dispositivos || LIMITES.maxDispositivos,
        maxSesiones: s.max_sesiones || LIMITES.maxSesiones,
        maxDispositivosNuevos30d: LIMITES.maxDispositivosNuevos30d,
        aplicar: LIMITES.aplicar
    }
}

// ---------- Inicio de sesión ----------
// Devuelve { sid, expiraEn, dispositivo, expulsadas, dispositivoReemplazado } o lanza { code, message } si se rechaza.
const iniciarSesion = async (userId, req, proveedor = 'password') => {
    const d = dispositivoDe(req)
    const ip = ipDe(req)
    const geo = geoDe(ip)
    const lim = await limitesDe(userId)
    const client = await pool.connect()
    try {
        await client.query('BEGIN')
        // Serializa logins del mismo usuario (dos logins simultáneos no deben saltarse el límite)
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['sesion:' + userId])

        // 1) Dispositivo: existente (no revocado) → actualizar; nuevo → aplicar límites
        let disp = (await client.query(
            'SELECT * FROM dispositivos_usuario WHERE usuario_id = $1 AND dispositivo_id = $2', [userId, d.dispositivoId]
        )).rows[0]
        // Otro navegador en el MISMO equipo (misma huella de hardware) no es otro dispositivo: se reutiliza el registro
        if ((!disp || disp.revocado_en) && d.huellaHw) {
            const mismoEquipo = (await client.query(
                `SELECT * FROM dispositivos_usuario WHERE usuario_id = $1 AND huella_hw = $2 AND revocado_en IS NULL ORDER BY ultima_vez DESC LIMIT 1`, [userId, d.huellaHw]
            )).rows[0]
            if (mismoEquipo) {
                disp = mismoEquipo
                if (disp.navegador && disp.navegador !== d.navegador && !/varios navegadores/.test(disp.nombre || '')) {
                    d.nombre = `${d.sistema} · varios navegadores`
                } else d.nombre = disp.nombre || d.nombre
            }
        }
        let dispositivoReemplazado = null
        const esNuevo = !disp || !!disp.revocado_en
        if (esNuevo) {
            const activos = (await client.query(
                `SELECT id, nombre, ultima_vez FROM dispositivos_usuario WHERE usuario_id = $1 AND revocado_en IS NULL ORDER BY ultima_vez ASC`, [userId]
            )).rows
            const nuevos30d = parseInt((await client.query(
                `SELECT COUNT(*) FROM dispositivos_usuario WHERE usuario_id = $1 AND primera_vez > now() - interval '30 days'`, [userId]
            )).rows[0].count)
            if (lim.aplicar && nuevos30d >= lim.maxDispositivosNuevos30d) {
                await client.query('ROLLBACK')
                throw { status: 403, code: 'LIMITE_DISPOSITIVOS', message: 'Esta cuenta se ha abierto en demasiados dispositivos nuevos últimamente. Entra desde uno de tus dispositivos habituales o escribe a soporte.' }
            }
            if (lim.aplicar && activos.length >= lim.maxDispositivos) {
                // Reemplaza al más antiguo (por última vez usado) y cierra sus sesiones
                const viejo = activos[0]
                await client.query(
                    `UPDATE dispositivos_usuario SET revocado_en = now(), motivo_revocado = 'reemplazado' WHERE id = $1`, [viejo.id]
                )
                await client.query(
                    `UPDATE sesiones_usuario SET revocada_en = now(), motivo = 'dispositivo' WHERE dispositivo_id = $1 AND revocada_en IS NULL`, [viejo.id]
                )
                dispositivoReemplazado = { id: viejo.id, nombre: viejo.nombre }
            }
            disp = (await client.query(
                `INSERT INTO dispositivos_usuario (usuario_id, dispositivo_id, nombre, navegador, sistema, tipo, huella, huella_hw, ultima_ip, ultima_ciudad, ultimo_pais)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
                 ON CONFLICT (usuario_id, dispositivo_id) DO UPDATE
                    SET revocado_en = NULL, revocado_por = NULL, motivo_revocado = NULL, ultima_vez = now(),
                        nombre = EXCLUDED.nombre, navegador = EXCLUDED.navegador, sistema = EXCLUDED.sistema, tipo = EXCLUDED.tipo, huella = EXCLUDED.huella, huella_hw = EXCLUDED.huella_hw,
                        ultima_ip = EXCLUDED.ultima_ip, ultima_ciudad = EXCLUDED.ultima_ciudad, ultimo_pais = EXCLUDED.ultimo_pais
                 RETURNING *`,
                [userId, d.dispositivoId, d.nombre, d.navegador, d.sistema, d.tipo, d.huella, d.huellaHw, ip, geo.ciudad, geo.pais]
            )).rows[0]
        } else {
            await client.query(
                `UPDATE dispositivos_usuario SET ultima_vez = now(), ultima_ip = $2, ultima_ciudad = $3, ultimo_pais = $4, nombre = $5, navegador = $6, sistema = $7, tipo = $8,
                        huella_hw = COALESCE($9, huella_hw)
                 WHERE id = $1`,
                [disp.id, ip, geo.ciudad, geo.pais, d.nombre, d.navegador, d.sistema, d.tipo, d.huellaHw]
            )
        }

        // 2) Sesiones activas: si ya hay maxSesiones, expulsar la(s) más antigua(s) por última actividad
        const activas = (await client.query(
            `SELECT s.id, s.ultima_actividad, s.ciudad, dv.nombre AS dispositivo
             FROM sesiones_usuario s LEFT JOIN dispositivos_usuario dv ON dv.id = s.dispositivo_id
             WHERE s.usuario_id = $1 AND s.revocada_en IS NULL AND s.expira_en > now()
             ORDER BY s.ultima_actividad ASC`, [userId]
        )).rows
        let expulsadas = []
        if (lim.aplicar && activas.length >= lim.maxSesiones) {
            expulsadas = activas.slice(0, activas.length - lim.maxSesiones + 1)
            await client.query(
                `UPDATE sesiones_usuario SET revocada_en = now(), motivo = 'expulsada' WHERE id = ANY($1::uuid[])`, [expulsadas.map(s => s.id)]
            )
        }

        // 3) Crear la sesión
        const ses = (await client.query(
            `INSERT INTO sesiones_usuario (usuario_id, dispositivo_id, proveedor, ip, ciudad, pais, user_agent, expira_en)
             VALUES ($1, $2, $3, $4, $5, $6, $7, now() + ($8 || ' days')::interval) RETURNING id, expira_en`,
            [userId, disp.id, proveedor, ip, geo.ciudad, geo.pais, d.ua, String(LIMITES.duracionDias)]
        )).rows[0]
        await client.query('INSERT INTO sesion_ips (sesion_id, usuario_id, ip, ciudad, pais) VALUES ($1, $2, $3, $4, $5)', [ses.id, userId, ip, geo.ciudad, geo.pais])
        // Modo observación: no se expulsa, pero se avisa al alumno si ya supera los límites que se aplicarán
        let aviso = null
        if (!lim.aplicar) {
            const c = (await client.query(
                `SELECT (SELECT COUNT(*) FROM dispositivos_usuario WHERE usuario_id = $1 AND revocado_en IS NULL) AS dispositivos,
                        (SELECT COUNT(*) FROM sesiones_usuario WHERE usuario_id = $1 AND revocada_en IS NULL AND expira_en > now()) AS sesiones`, [userId]
            )).rows[0]
            const dispositivos = parseInt(c.dispositivos), sesionesActivas = parseInt(c.sesiones)
            if (dispositivos > lim.maxDispositivos || sesionesActivas > lim.maxSesiones) {
                aviso = { dispositivos, sesiones: sesionesActivas, maxDispositivos: lim.maxDispositivos, maxSesiones: lim.maxSesiones, desde: LIMITES.desde }
            }
        }
        await client.query('COMMIT')
        // Un login puede haber cerrado sesiones (expulsadas o del dispositivo reemplazado): que dejen de valer ya, no en 30 s
        invalidarSesionesDeUsuario(userId)
        return {
            sid: ses.id, expiraEn: ses.expira_en,
            dispositivo: { id: disp.id, nombre: disp.nombre, tipo: disp.tipo, nuevo: esNuevo },
            expulsadas: expulsadas.map(s => ({ dispositivo: s.dispositivo, ciudad: s.ciudad, ultimaActividad: s.ultima_actividad })),
            dispositivoReemplazado, aviso,
            limites: { maxDispositivos: lim.maxDispositivos, maxSesiones: lim.maxSesiones, aplicar: lim.aplicar, desde: LIMITES.desde }
        }
    } catch (e) {
        try { await client.query('ROLLBACK') } catch { /* ya cerrada */ }
        throw e
    } finally {
        client.release()
    }
}

// ---------- Validación en cada request (con caché) ----------
const SESION_CACHE_TTL_MS = 30 * 1000
const sesionCache = new Map()
const invalidarSesionCache = (sid) => sesionCache.delete(sid)
const invalidarSesionesDeUsuario = (userId) => { for (const [k, v] of sesionCache) if (v.usuarioId === userId) sesionCache.delete(k) }

// Devuelve { ok, motivo } y dispara heartbeat/IP en segundo plano.
const validarSesion = async (sid, userId, req) => {
    let hit = sesionCache.get(sid)
    if (!hit || hit.expira < Date.now()) {
        const r = await pool.query(
            'SELECT id, usuario_id, revocada_en, motivo, expira_en, ultima_actividad, host(ip) AS ip FROM sesiones_usuario WHERE id = $1', [sid]
        )
        const s = r.rows[0]
        hit = {
            expira: Date.now() + SESION_CACHE_TTL_MS, usuarioId: s?.usuario_id || userId,
            revocada: !s || !!s.revocada_en || new Date(s.expira_en) < new Date(),
            motivo: !s ? 'expirada' : s.motivo || (s.revocada_en ? 'admin' : new Date(s.expira_en) < new Date() ? 'expirada' : null),
            ultimaActividad: s ? new Date(s.ultima_actividad).getTime() : 0, ip: s?.ip || null
        }
        sesionCache.set(sid, hit)
        if (sesionCache.size > 10000) sesionCache.clear()
    }
    if (hit.revocada || hit.usuarioId !== userId) return { ok: false, motivo: hit.motivo || 'expirada' }

    // Heartbeat + cambio de IP, como máximo una vez por minuto y sin bloquear la respuesta
    const ahora = Date.now()
    if (ahora - hit.ultimaActividad > HEARTBEAT_SEG * 1000) {
        hit.ultimaActividad = ahora
        const ip = ipDe(req)
        const cambioIp = ip && ip !== hit.ip
        if (cambioIp) hit.ip = ip
        const geo = cambioIp ? geoDe(ip) : null
        pool.query(
            cambioIp
                ? `WITH s AS (UPDATE sesiones_usuario SET ultima_actividad = now(), ip = $2, ciudad = $3, pais = $4 WHERE id = $1 AND revocada_en IS NULL RETURNING usuario_id, dispositivo_id),
                        d AS (UPDATE dispositivos_usuario SET ultima_vez = now(), ultima_ip = $2, ultima_ciudad = $3, ultimo_pais = $4 WHERE id = (SELECT dispositivo_id FROM s))
                   INSERT INTO sesion_ips (sesion_id, usuario_id, ip, ciudad, pais) SELECT $1, usuario_id, $2, $3, $4 FROM s`
                : `WITH s AS (UPDATE sesiones_usuario SET ultima_actividad = now() WHERE id = $1 AND revocada_en IS NULL RETURNING dispositivo_id)
                   UPDATE dispositivos_usuario SET ultima_vez = now() WHERE id = (SELECT dispositivo_id FROM s)`,
            cambioIp ? [sid, ip, geo.ciudad, geo.pais] : [sid]
        ).catch(err => console.error('heartbeat sesión:', err.message))
    }
    return { ok: true }
}

// ---------- Revocación ----------
const revocarSesion = async (sid, motivo = 'logout', porUsuario = null) => {
    await pool.query('UPDATE sesiones_usuario SET revocada_en = now(), motivo = $2, revocada_por = $3 WHERE id = $1 AND revocada_en IS NULL', [sid, motivo, porUsuario])
    invalidarSesionCache(sid)
}
// Todas las del usuario (opcionalmente conservando la actual)
const revocarSesionesDeUsuario = async (userId, motivo = 'password', porUsuario = null, exceptoSid = null) => {
    await pool.query(
        `UPDATE sesiones_usuario SET revocada_en = now(), motivo = $2, revocada_por = $3
         WHERE usuario_id = $1 AND revocada_en IS NULL AND ($4::uuid IS NULL OR id <> $4::uuid)`,
        [userId, motivo, porUsuario, exceptoSid]
    )
    invalidarSesionesDeUsuario(userId)
}
const revocarDispositivo = async (dispId, userId, porUsuario = null, motivo = 'usuario') => {
    const r = await pool.query(
        `UPDATE dispositivos_usuario SET revocado_en = now(), revocado_por = $3, motivo_revocado = $4 WHERE id = $1 AND usuario_id = $2 AND revocado_en IS NULL RETURNING id`,
        [dispId, userId, porUsuario, motivo]
    )
    if (!r.rows[0]) return false
    await pool.query(`UPDATE sesiones_usuario SET revocada_en = now(), motivo = 'dispositivo', revocada_por = $2 WHERE dispositivo_id = $1 AND revocada_en IS NULL`, [dispId, porUsuario])
    invalidarSesionesDeUsuario(userId)
    return true
}

const MOTIVOS = {
    logout: 'Cerraste sesión.',
    expulsada: 'Tu cuenta se abrió en otro dispositivo y esta sesión se cerró. Tu cuenta es personal: solo puede usarla una persona.',
    dispositivo: 'Tu cuenta se abrió en un dispositivo nuevo y este quedó fuera. Si eres tú, vuelve a iniciar sesión.',
    admin: 'Un administrador cerró esta sesión.',
    password: 'La contraseña cambió: inicia sesión de nuevo.',
    expirada: 'Tu sesión caducó. Inicia sesión de nuevo.',
    usuario: 'Cerraste esta sesión desde otro dispositivo.'
}

module.exports = {
    LIMITES, HEARTBEAT_SEG, ONLINE_MIN, MOTIVOS,
    ipDe, geoDe, parsearUA, dispositivoDe, limitesDe,
    iniciarSesion, validarSesion, revocarSesion, revocarSesionesDeUsuario, revocarDispositivo,
    invalidarSesionCache, invalidarSesionesDeUsuario
}
