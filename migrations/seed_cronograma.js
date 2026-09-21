// migrations/seed_cronograma.js - Carga un cronograma desde JSON (generado del PDF) en un curso.
// Uso:  node migrations/seed_cronograma.js data/cronograma_medicina_mayo2026.json "EHEP CACES MEDICINA OCTUBRE" [--inicio 2026-09-21] [--publicar]
//   --inicio  desplaza todas las fechas para que la primera clase caiga ese día (el examen se mueve igual)
//   --publicar deja el cronograma visible a los alumnos (por defecto queda oculto para revisarlo)
// Si ya existe un cronograma con el mismo título en ese curso, se reemplazan sus items.
require('dotenv').config()
const fs = require('fs')
const path = require('path')
const pool = require('../config/database')
const { autoVincular, insertarItems } = require('../controllers/cronogramasController')

const [, , jsonRel, cursoPatron, ...flags] = process.argv
if (!jsonRel || !cursoPatron) { console.error('Uso: node migrations/seed_cronograma.js <json> "<parte del título del curso>" [--inicio AAAA-MM-DD] [--publicar]'); process.exit(1) }
const inicioIdx = flags.indexOf('--inicio')
const nuevoInicio = inicioIdx >= 0 ? flags[inicioIdx + 1] : null
const publicar = flags.includes('--publicar')

const mover = (fecha, dias) => new Date(new Date(fecha + 'T00:00:00Z').getTime() + dias * 86400000).toISOString().slice(0, 10)

;(async () => {
    const client = await pool.connect()
    try {
        const data = JSON.parse(fs.readFileSync(path.isAbsolute(jsonRel) ? jsonRel : path.join(__dirname, jsonRel), 'utf8'))
        const curso = (await client.query('SELECT id, titulo FROM cursos WHERE titulo ILIKE $1 ORDER BY activo DESC, fecha_creacion DESC LIMIT 1', [`%${cursoPatron}%`])).rows[0]
        if (!curso) throw new Error(`No se encontró un curso con "${cursoPatron}"`)
        const dias = nuevoInicio ? Math.round((new Date(nuevoInicio + 'T00:00:00Z') - new Date(data.fechaInicio + 'T00:00:00Z')) / 86400000) : 0
        const f = (d) => (d && dias ? mover(d, dias) : d)
        console.log(`Curso: ${curso.titulo}\nCronograma: ${data.titulo} · ${data.items.length} items · desplazamiento ${dias} días`)

        await client.query('BEGIN')
        const existente = (await client.query('SELECT id FROM cronogramas WHERE curso_id = $1 AND titulo = $2', [curso.id, data.titulo])).rows[0]
        let cronId
        if (existente) {
            cronId = existente.id
            await client.query('DELETE FROM cronograma_items WHERE cronograma_id = $1', [cronId])
            await client.query(
                `UPDATE cronogramas SET cohorte = $2, fecha_inicio = $3, fecha_fin = $4, fecha_examen = $5, examen_etiqueta = $6, origen = $7, publicado = $8, activo = true, actualizado_en = now() WHERE id = $1`,
                [cronId, data.cohorte, f(data.fechaInicio), f(data.fechaFin), f(data.fechaExamen), dias ? `Examen EHEP CACES · ${f(data.fechaExamen)}` : data.examenEtiqueta, data.origen, publicar]
            )
            console.log('Cronograma existente actualizado:', cronId)
        } else {
            cronId = (await client.query(
                `INSERT INTO cronogramas (curso_id, titulo, descripcion, cohorte, fecha_inicio, fecha_fin, fecha_examen, examen_etiqueta, publicado, origen)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
                [curso.id, data.titulo, data.descripcion || `Guía día a día del curso. ${data.etiqueta || ''}`.trim(), data.cohorte, f(data.fechaInicio), f(data.fechaFin), f(data.fechaExamen),
                 dias ? `Examen EHEP CACES · ${f(data.fechaExamen)}` : data.examenEtiqueta, publicar, data.origen]
            )).rows[0].id
            console.log('Cronograma creado:', cronId)
        }
        await insertarItems(client, cronId, data.items.map(i => ({ ...i, fecha: f(i.fecha), tipo: /^repaso/i.test(i.titulo) ? 'repaso' : 'clase', orden: undefined })))
        await client.query('COMMIT')

        const v = await autoVincular(cronId)
        console.log(`Clases vinculadas automáticamente: ${v.vinculados} de ${v.total}`)
        v.detalle.slice(0, 8).forEach(d => console.log(`  ${d.similitud}%  ${d.titulo}  →  ${d.claseTitulo}`))
        const sin = (await pool.query(`SELECT titulo FROM cronograma_items WHERE cronograma_id = $1 AND clase_id IS NULL AND tipo = 'clase' ORDER BY fecha LIMIT 12`, [cronId])).rows
        console.log(`Sin clase vinculada (${sin.length} primeras):`); sin.forEach(s => console.log('  -', s.titulo))
        console.log('OK')
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {})
        console.error('ERROR:', e.message)
        process.exitCode = 1
    } finally {
        client.release()
        await pool.end()
    }
})()
