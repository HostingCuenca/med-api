// config/database.js - Pool único de PostgreSQL para todo el API
const { Pool } = require('pg')

const url = process.env.DATABASE_URL || ''
const esProd = process.env.NODE_ENV === 'production'
// En producción la BD vive en el mismo VPS (localhost): TLS no aporta nada y rejectUnauthorized:false anula la verificación
const esLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(url) || /sslmode=disable/.test(url)

const pool = new Pool({
    connectionString: url,
    ssl: esProd && !esLocal ? { rejectUnauthorized: false } : false,
    application_name: 'api-med',

    // Tamaño: con pm2 en cluster el total es instancias × max (PG14: max_connections = 100 por defecto)
    max: parseInt(process.env.PG_POOL_MAX || '20', 10),
    min: 2,                                   // 2 conexiones siempre abiertas: evita el handshake tras ratos sin tráfico
    // Mantener conexiones vivas: reconectar cuesta varios viajes de red (muy notorio cuando la BD es remota)
    keepAlive: true,
    keepAliveInitialDelayMillis: 30 * 1000,
    idleTimeoutMillis: 10 * 60 * 1000,
    // Antes: pool.connect() esperaba para siempre → con el pool saturado el servidor se colgaba en silencio
    connectionTimeoutMillis: 10 * 1000,

    // Límites del lado servidor (pg los envía como parámetros de sesión):
    statement_timeout: 30 * 1000,             // ninguna consulta debe retener una conexión más de 30 s
    idle_in_transaction_session_timeout: 15 * 1000,  // red de seguridad: mata sesiones con un BEGIN huérfano
    query_timeout: 35 * 1000
})

// Sin este listener, un error en una conexión ociosa (reinicio de PG, corte de red) crashea el proceso entero
pool.on('error', (err) => {
    console.error('⚠️ Error en conexión ociosa del pool (se descarta la conexión):', err.message)
})

// Prueba de arranque sin retener un cliente
pool.query('SELECT 1')
    .then(() => console.log(`✅ Conectado a PostgreSQL (pool max ${pool.options.max})`))
    .catch(err => console.error('❌ Error conectando a la base de datos:', err.message))

module.exports = pool
