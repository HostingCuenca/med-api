// controllers/seguridadController.js
// Panel de administración "Seguridad de cuentas": quién está en línea, desde dónde, cuántos dispositivos usa
// cada cuenta y herramientas para cerrar sesiones / quitar dispositivos / ajustar límites por usuario.
const pool = require('../config/database')
const sesiones = require('../config/sesiones')
const { formatSesion, formatDispositivo } = require('./authController')

const ONLINE = `${sesiones.ONLINE_MIN} minutes`

// Señales por usuario en una sola consulta (últimos 7/30 días) + puntaje de riesgo
const SQL_SENALES = `
    WITH s7 AS (
        SELECT usuario_id,
               COUNT(*) FILTER (WHERE revocada_en IS NULL AND expira_en > now()) AS sesiones_activas,
               COUNT(*) FILTER (WHERE motivo IN ('expulsada', 'dispositivo') AND revocada_en > now() - interval '7 days') AS expulsiones_7d,
               COUNT(*) FILTER (WHERE creada_en > now() - interval '7 days') AS logins_7d,
               MAX(ultima_actividad) AS ultima_actividad
        FROM sesiones_usuario GROUP BY usuario_id
    ), d AS (
        SELECT usuario_id,
               COUNT(*) FILTER (WHERE revocado_en IS NULL) AS dispositivos_activos,
               COUNT(*) FILTER (WHERE primera_vez > now() - interval '30 days') AS dispositivos_30d
        FROM dispositivos_usuario GROUP BY usuario_id
    ), ip AS (
        SELECT usuario_id,
               COUNT(DISTINCT ip) AS ips_7d,
               COUNT(DISTINCT ciudad) FILTER (WHERE ciudad IS NOT NULL AND ciudad <> 'Red local') AS ciudades_7d,
               string_agg(DISTINCT ciudad, ', ') FILTER (WHERE ciudad IS NOT NULL) AS ciudades
        FROM sesion_ips WHERE visto_en > now() - interval '7 days' GROUP BY usuario_id
    )
    SELECT u.id, u.email, u.nombre_completo, u.tipo_usuario, u.activo,
           COALESCE(s7.sesiones_activas, 0) AS sesiones_activas, COALESCE(s7.expulsiones_7d, 0) AS expulsiones_7d, COALESCE(s7.logins_7d, 0) AS logins_7d,
           s7.ultima_actividad,
           COALESCE(d.dispositivos_activos, 0) AS dispositivos_activos, COALESCE(d.dispositivos_30d, 0) AS dispositivos_30d,
           COALESCE(ip.ips_7d, 0) AS ips_7d, COALESCE(ip.ciudades_7d, 0) AS ciudades_7d, ip.ciudades,
           us.max_dispositivos, us.max_sesiones, us.notas,
           (COALESCE(d.dispositivos_30d, 0) * 2 + COALESCE(ip.ciudades_7d, 0) * 3 + COALESCE(s7.expulsiones_7d, 0) * 2
            + GREATEST(0, COALESCE(ip.ips_7d, 0) - 3)) AS riesgo
    FROM perfiles_usuario u
    LEFT JOIN s7 ON s7.usuario_id = u.id
    LEFT JOIN d ON d.usuario_id = u.id
    LEFT JOIN ip ON ip.usuario_id = u.id
    LEFT JOIN usuario_seguridad us ON us.usuario_id = u.id`

const formatUsuario = (r) => ({
    id: r.id, email: r.email, nombre: r.nombre_completo, rol: r.tipo_usuario, activo: r.activo,
    sesionesActivas: parseInt(r.sesiones_activas), expulsiones7d: parseInt(r.expulsiones_7d), logins7d: parseInt(r.logins_7d),
    ultimaActividad: r.ultima_actividad,
    enLinea: r.ultima_actividad ? (Date.now() - new Date(r.ultima_actividad).getTime()) < sesiones.ONLINE_MIN * 60 * 1000 : false,
    dispositivosActivos: parseInt(r.dispositivos_activos), dispositivos30d: parseInt(r.dispositivos_30d),
    ips7d: parseInt(r.ips_7d), ciudades7d: parseInt(r.ciudades_7d), ciudades: r.ciudades,
    limites: { maxDispositivos: r.max_dispositivos, maxSesiones: r.max_sesiones }, notas: r.notas,
    riesgo: parseInt(r.riesgo)
})

// GET /seguridad/resumen
const resumen = async (req, res) => {
    try {
        const r = await pool.query(
            `SELECT
                (SELECT COUNT(DISTINCT usuario_id) FROM sesiones_usuario WHERE revocada_en IS NULL AND ultima_actividad > now() - interval '${ONLINE}') AS online,
                (SELECT COUNT(*) FROM sesiones_usuario WHERE revocada_en IS NULL AND expira_en > now()) AS sesiones_activas,
                (SELECT COUNT(DISTINCT usuario_id) FROM sesiones_usuario WHERE creada_en > now() - interval '24 hours') AS usuarios_24h,
                (SELECT COUNT(*) FROM sesiones_usuario WHERE motivo IN ('expulsada', 'dispositivo') AND revocada_en > now() - interval '7 days') AS expulsiones_7d,
                (SELECT COUNT(*) FROM (SELECT usuario_id FROM dispositivos_usuario WHERE primera_vez > now() - interval '30 days' GROUP BY usuario_id HAVING COUNT(*) >= 3) t) AS cuentas_3_dispositivos_30d,
                (SELECT COUNT(*) FROM (SELECT usuario_id FROM sesion_ips WHERE visto_en > now() - interval '7 days' AND ciudad IS NOT NULL AND ciudad <> 'Red local' GROUP BY usuario_id HAVING COUNT(DISTINCT ciudad) >= 2) t) AS cuentas_2_ciudades_7d`
        )
        const x = r.rows[0]
        res.json({ success: true, data: {
            online: parseInt(x.online), sesionesActivas: parseInt(x.sesiones_activas), usuarios24h: parseInt(x.usuarios_24h),
            expulsiones7d: parseInt(x.expulsiones_7d), cuentas3Dispositivos30d: parseInt(x.cuentas_3_dispositivos_30d), cuentas2Ciudades7d: parseInt(x.cuentas_2_ciudades_7d),
            limites: sesiones.LIMITES, onlineMin: sesiones.ONLINE_MIN
        } })
    } catch (error) {
        console.error('❌ seguridad/resumen:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// GET /seguridad/online — sesiones con actividad reciente
const online = async (req, res) => {
    try {
        const r = await pool.query(
            `SELECT s.id, s.usuario_id, u.email, u.nombre_completo, u.tipo_usuario, s.ultima_actividad, s.creada_en, host(s.ip) AS ip, s.ciudad, s.pais,
                    d.nombre AS dispositivo, d.tipo AS dispositivo_tipo,
                    COUNT(*) OVER (PARTITION BY s.usuario_id) AS sesiones_usuario
             FROM sesiones_usuario s
             JOIN perfiles_usuario u ON u.id = s.usuario_id
             LEFT JOIN dispositivos_usuario d ON d.id = s.dispositivo_id
             WHERE s.revocada_en IS NULL AND s.ultima_actividad > now() - interval '${ONLINE}'
             ORDER BY sesiones_usuario DESC, s.ultima_actividad DESC LIMIT 500`
        )
        res.json({ success: true, data: { sesiones: r.rows.map(x => ({
            id: x.id, usuarioId: x.usuario_id, email: x.email, nombre: x.nombre_completo, rol: x.tipo_usuario,
            ultimaActividad: x.ultima_actividad, creadaEn: x.creada_en, ip: x.ip, ciudad: x.ciudad, pais: x.pais,
            dispositivo: x.dispositivo, dispositivoTipo: x.dispositivo_tipo, sesionesUsuario: parseInt(x.sesiones_usuario)
        })) } })
    } catch (error) {
        console.error('❌ seguridad/online:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// GET /seguridad/usuarios?q=&orden=riesgo|actividad&solo=riesgo|online&limit=
const usuarios = async (req, res) => {
    try {
        const q = String(req.query.q || '').trim().toLowerCase()
        const solo = req.query.solo
        const orden = req.query.orden === 'actividad' ? 'ultima_actividad DESC NULLS LAST' : 'riesgo DESC, ultima_actividad DESC NULLS LAST'
        const limit = Math.min(500, Math.max(10, parseInt(req.query.limit, 10) || 100))
        const params = []
        const where = ['u.tipo_usuario = \'estudiante\'']
        if (q) { params.push(`%${q}%`); where.push(`(LOWER(u.email) LIKE $${params.length} OR LOWER(u.nombre_completo) LIKE $${params.length})`) }
        let having = ''
        if (solo === 'riesgo') having = ' WHERE riesgo >= 4'
        if (solo === 'online') having = ` WHERE ultima_actividad > now() - interval '${ONLINE}'`
        if (solo === 'conSesion') having = ' WHERE sesiones_activas > 0'
        const r = await pool.query(
            `SELECT * FROM (${SQL_SENALES} WHERE ${where.join(' AND ')}) t ${having} ORDER BY ${orden} LIMIT ${limit}`, params
        )
        res.json({ success: true, data: { usuarios: r.rows.map(formatUsuario) } })
    } catch (error) {
        console.error('❌ seguridad/usuarios:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// GET /seguridad/usuarios/:id — detalle: sesiones, dispositivos, IPs
const usuario = async (req, res) => {
    try {
        const id = req.params.id
        const [u, ses, disp, ips] = await Promise.all([
            pool.query(`SELECT * FROM (${SQL_SENALES} WHERE u.id = $1) t`, [id]),
            pool.query(
                `SELECT s.*, host(s.ip) AS ip, d.nombre AS dispositivo_nombre, d.tipo AS dispositivo_tipo
                 FROM sesiones_usuario s LEFT JOIN dispositivos_usuario d ON d.id = s.dispositivo_id
                 WHERE s.usuario_id = $1 ORDER BY (s.revocada_en IS NULL AND s.expira_en > now()) DESC, s.ultima_actividad DESC LIMIT 40`, [id]),
            pool.query(
                `SELECT d.*, host(d.ultima_ip) AS ultima_ip,
                        (SELECT COUNT(*) FROM sesiones_usuario s WHERE s.dispositivo_id = d.id AND s.revocada_en IS NULL AND s.expira_en > now()) AS sesiones_activas
                 FROM dispositivos_usuario d WHERE d.usuario_id = $1 ORDER BY (d.revocado_en IS NULL) DESC, d.ultima_vez DESC`, [id]),
            pool.query(
                `SELECT host(ip) AS ip, ciudad, pais, COUNT(*) AS veces, MIN(visto_en) AS primera, MAX(visto_en) AS ultima
                 FROM sesion_ips WHERE usuario_id = $1 AND visto_en > now() - interval '30 days' GROUP BY 1, 2, 3 ORDER BY ultima DESC LIMIT 50`, [id])
        ])
        if (!u.rows[0]) return res.status(404).json({ success: false, message: 'Usuario no encontrado' })
        res.json({ success: true, data: {
            usuario: formatUsuario(u.rows[0]),
            sesiones: ses.rows.map(s => formatSesion(s, null)),
            dispositivos: disp.rows.map(formatDispositivo),
            ips: ips.rows.map(x => ({ ip: x.ip, ciudad: x.ciudad, pais: x.pais, veces: parseInt(x.veces), primera: x.primera, ultima: x.ultima })),
            limitesGlobales: sesiones.LIMITES
        } })
    } catch (error) {
        console.error('❌ seguridad/usuario:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// POST /seguridad/usuarios/:id/cerrar-sesiones
const cerrarSesiones = async (req, res) => {
    try {
        await sesiones.revocarSesionesDeUsuario(req.params.id, 'admin', req.user.id)
        res.json({ success: true, message: 'Se cerraron todas las sesiones del usuario' })
    } catch (error) {
        console.error('❌ seguridad/cerrarSesiones:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// DELETE /seguridad/sesiones/:id
const cerrarSesion = async (req, res) => {
    try {
        await sesiones.revocarSesion(req.params.id, 'admin', req.user.id)
        res.json({ success: true, message: 'Sesión cerrada' })
    } catch (error) {
        console.error('❌ seguridad/cerrarSesion:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// DELETE /seguridad/dispositivos/:id
const quitarDispositivo = async (req, res) => {
    try {
        const d = await pool.query('SELECT usuario_id FROM dispositivos_usuario WHERE id = $1', [req.params.id])
        if (!d.rows[0]) return res.status(404).json({ success: false, message: 'Dispositivo no encontrado' })
        await sesiones.revocarDispositivo(req.params.id, d.rows[0].usuario_id, req.user.id, 'admin')
        res.json({ success: true, message: 'Dispositivo quitado y sus sesiones cerradas' })
    } catch (error) {
        console.error('❌ seguridad/quitarDispositivo:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// PUT /seguridad/usuarios/:id/limites { maxDispositivos|null, maxSesiones|null, notas }
const limites = async (req, res) => {
    try {
        const lim = (v) => (v === null || v === undefined || v === '') ? null : Math.min(20, Math.max(1, parseInt(v, 10) || 1))
        const r = await pool.query(
            `INSERT INTO usuario_seguridad (usuario_id, max_dispositivos, max_sesiones, notas, actualizado_por, actualizado_en)
             VALUES ($1, $2, $3, $4, $5, now())
             ON CONFLICT (usuario_id) DO UPDATE SET max_dispositivos = EXCLUDED.max_dispositivos, max_sesiones = EXCLUDED.max_sesiones,
                notas = EXCLUDED.notas, actualizado_por = EXCLUDED.actualizado_por, actualizado_en = now()
             RETURNING *`,
            [req.params.id, lim(req.body.maxDispositivos), lim(req.body.maxSesiones), String(req.body.notas || '').slice(0, 1000) || null, req.user.id]
        )
        res.json({ success: true, data: { limites: { maxDispositivos: r.rows[0].max_dispositivos, maxSesiones: r.rows[0].max_sesiones }, notas: r.rows[0].notas } })
    } catch (error) {
        console.error('❌ seguridad/limites:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

module.exports = { resumen, online, usuarios, usuario, cerrarSesiones, cerrarSesion, quitarDispositivo, limites }
