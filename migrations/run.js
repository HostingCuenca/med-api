// migrations/run.js - Ejecuta un archivo SQL contra DATABASE_URL (.env)
// Uso:  node migrations/run.js 001_simulador_interactivo.sql
require('dotenv').config()
const fs = require('fs')
const path = require('path')
const { Pool } = require('pg')

const file = process.argv[2]
if (!file) {
    console.error('Uso: node migrations/run.js <archivo.sql>')
    process.exit(1)
}

const sqlPath = path.isAbsolute(file) ? file : path.join(__dirname, file)
const sql = fs.readFileSync(sqlPath, 'utf8')

// Igual que config/database.js: sin SSL para PostgreSQL local o cuando la URL trae sslmode=disable
const url = process.env.DATABASE_URL || ''
const esLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(url) || /sslmode=disable/.test(url)
const pool = new Pool({
    connectionString: url.replace(/[?&]sslmode=[^&]*/, ''),
    ssl: !esLocal && process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
})

;(async () => {
    const client = await pool.connect()
    try {
        const db = (await client.query('SELECT current_database() db')).rows[0].db
        console.log(`Aplicando ${path.basename(sqlPath)} en base "${db}"...`)
        const result = await client.query(sql)
        const results = Array.isArray(result) ? result : [result]
        results.filter(r => r.rows && r.rows.length).forEach(r => console.table(r.rows))
        console.log('OK')
    } catch (err) {
        console.error('ERROR:', err.message)
        process.exitCode = 1
    } finally {
        client.release()
        await pool.end()
    }
})()
