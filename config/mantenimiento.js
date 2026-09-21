// config/mantenimiento.js - Limpieza periódica en el propio proceso (sin cron externo ni servicios nuevos).
// Tablas que crecían sin límite: tokens caducados, carrito anónimo viejo, sesiones del simulador abandonadas sin respuestas.
const pool = require('./database')

const TAREAS = [
    ["DELETE FROM password_reset_tokens WHERE expires_at < now() - interval '7 days'", 'tokens de reset'],
    ["DELETE FROM email_verification_tokens WHERE expires_at < now() - interval '7 days'", 'tokens de verificación'],
    ["DELETE FROM carrito_temporal WHERE fecha_agregado < now() - interval '30 days'", 'carrito anónimo'],
    ["UPDATE sim_sesiones SET estado = 'abandonada', ultima_actividad = now() WHERE estado = 'en_curso' AND ultima_actividad < now() - interval '2 days'", 'sesiones en curso caducadas'],
    ["DELETE FROM sim_sesiones WHERE estado = 'abandonada' AND respondidas = 0 AND ultima_actividad < now() - interval '7 days'", 'sesiones abandonadas vacías'],
    ["UPDATE sesiones_usuario SET revocada_en = now(), motivo = 'expirada' WHERE revocada_en IS NULL AND expira_en < now()", 'sesiones de usuario caducadas'],
    ["DELETE FROM sesiones_usuario WHERE revocada_en IS NOT NULL AND revocada_en < now() - interval '90 days'", 'sesiones de usuario antiguas'],
    ["DELETE FROM sesion_ips WHERE visto_en < now() - interval '90 days'", 'historial de IPs antiguo']
]

const ejecutar = async () => {
    // Preguntas creadas fuera del flujo del admin (o antes del sync): entran al banco del simulador
    try {
        const r = await require('./bancoSync').sincronizarPendientes()
        if (r.pendientes) console.log('🧹 mantenimiento: banco sincronizado', JSON.stringify(r))
    } catch (e) { console.error('🧹 mantenimiento banco:', e.message) }
    for (const [sql, nombre] of TAREAS) {
        try {
            const r = await pool.query(sql)
            if (r.rowCount) console.log(`🧹 Mantenimiento: ${r.rowCount} ${nombre}`)
        } catch (e) {
            console.error(`⚠️ Mantenimiento (${nombre}):`, e.message)
        }
    }
}

// Solo una instancia lo ejecuta si pm2 va en cluster (NODE_APP_INSTANCE = '0'); en desarrollo siempre
const programar = () => {
    if (process.env.NODE_APP_INSTANCE && process.env.NODE_APP_INSTANCE !== '0') return
    setTimeout(ejecutar, 60 * 1000).unref()                       // al minuto de arrancar
    setInterval(ejecutar, 24 * 60 * 60 * 1000).unref()             // y cada 24 h
}

module.exports = { programar, ejecutar }
