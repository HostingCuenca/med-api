// middleware/auth.js
const jwt = require('jsonwebtoken')
const pool = require('../config/database')
const sesiones = require('../config/sesiones')

// Caché en memoria del usuario autenticado (evita 1 consulta a la BD por request).
// TTL corto para que desactivaciones/cambios de rol se reflejen rápido.
const USER_CACHE_TTL_MS = 30 * 1000
const userCache = new Map()

const getUserCached = async (userId) => {
    const hit = userCache.get(userId)
    if (hit && hit.expira > Date.now()) return hit.user
    const result = await pool.query(
        'SELECT id, email, nombre_completo, nombre_usuario, tipo_usuario, activo FROM perfiles_usuario WHERE id = $1',
        [userId]
    )
    const user = result.rows[0] || null
    userCache.set(userId, { user, expira: Date.now() + USER_CACHE_TTL_MS })
    if (userCache.size > 5000) userCache.clear()
    return user
}

const invalidateUserCache = (userId) => userCache.delete(userId)

const authenticateToken = async (req, res, next) => {
    let decoded
    try {
        const authHeader = req.headers['authorization']
        const token = authHeader && authHeader.split(' ')[1]

        if (!token) {
            return res.status(401).json({
                success: false,
                message: 'Token requerido'
            })
        }

        decoded = jwt.verify(token, process.env.JWT_SECRET)
    } catch (error) {
        return res.status(401).json({
            success: false,
            code: 'TOKEN_INVALIDO',
            message: 'Token inválido'
        })
    }

    try {
        // Tokens anteriores al control de sesiones (sin sid) ya no valen: se pide iniciar sesión una vez.
        if (!decoded.sid) {
            return res.status(401).json({ success: false, code: 'SESION_EXPIRADA', message: sesiones.MOTIVOS.expirada })
        }
        const ses = await sesiones.validarSesion(decoded.sid, decoded.userId, req)
        if (!ses.ok) {
            return res.status(401).json({
                success: false,
                code: ses.motivo === 'expulsada' ? 'SESION_EXPULSADA' : ses.motivo === 'dispositivo' ? 'DISPOSITIVO_REEMPLAZADO' : 'SESION_REVOCADA',
                motivo: ses.motivo,
                message: sesiones.MOTIVOS[ses.motivo] || sesiones.MOTIVOS.expirada
            })
        }

        const user = await getUserCached(decoded.userId)

        if (!user) {
            return res.status(401).json({
                success: false,
                message: 'Usuario no encontrado'
            })
        }

        if (!user.activo) {
            return res.status(401).json({
                success: false,
                message: 'Cuenta desactivada'
            })
        }

        req.user = user
        req.sid = decoded.sid
        next()
    } catch (error) {
        console.error('❌ authenticateToken:', error.message)
        return res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

const requireRole = (roles) => {
    return (req, res, next) => {
        if (!roles.includes(req.user.tipo_usuario)) {
            return res.status(403).json({
                success: false,
                message: 'Permisos insuficientes'
            })
        }
        next()
    }
}

module.exports = { authenticateToken, requireRole, invalidateUserCache }
