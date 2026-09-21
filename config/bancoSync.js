// config/bancoSync.js
// Sincronización pregunta legacy (preguntas/opciones_respuesta, por simulacro) → banco del simulador (sim_preguntas).
// Se llama al crear / editar / borrar preguntas desde el admin legacy, así el entrenador siempre tiene las nuevas
// sin re-correr migraciones. Clave de enlace: sim_pregunta_origenes.pregunta_legacy_id (no el hash), de modo que
// editar el texto actualiza la MISMA pregunta del banco y el progreso de los alumnos se conserva.
const crypto = require('crypto')
const pool = require('./database')

const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ')
const hashDe = (enunciado, opciones) =>
    crypto.createHash('md5').update(norm(enunciado) + '|' + opciones.map(o => `${norm(o.texto_opcion)}:${o.es_correcta ? 'true' : 'false'}`).join('|')).digest('hex')

// Carga la pregunta legacy con opciones y la carrera del curso (via sim_cursos_carrera)
const cargarLegacy = async (client, legacyId) => {
    const q = (await client.query(
        `SELECT p.id, p.enunciado, p.explicacion, NULLIF(TRIM(p.imagen_url), '') AS imagen_url, p.tipo_pregunta, p.fecha_creacion,
                s.id AS simulacro_id, s.titulo AS simulacro_titulo, c.id AS curso_id, cc.carrera
         FROM preguntas p JOIN simulacros s ON s.id = p.simulacro_id JOIN cursos c ON c.id = s.curso_id
         LEFT JOIN sim_cursos_carrera cc ON cc.curso_id = c.id
         WHERE p.id = $1`, [legacyId]
    )).rows[0]
    if (!q) return null
    q.opciones = (await client.query('SELECT id, texto_opcion, es_correcta, orden FROM opciones_respuesta WHERE pregunta_id = $1 ORDER BY orden, id', [legacyId])).rows
    return q
}

// Actualiza opciones del banco en su sitio (por orden) para no romper referencias de sesiones/distractor
const sincronizarOpciones = async (client, bankId, opciones) => {
    const actuales = (await client.query('SELECT id FROM sim_opciones WHERE pregunta_id = $1 ORDER BY orden, id', [bankId])).rows
    for (let i = 0; i < opciones.length; i++) {
        const o = opciones[i]
        if (actuales[i]) {
            await client.query('UPDATE sim_opciones SET texto = $2, es_correcta = $3, orden = $4 WHERE id = $1', [actuales[i].id, o.texto_opcion.trim(), !!o.es_correcta, i + 1])
        } else {
            await client.query('INSERT INTO sim_opciones (pregunta_id, texto, es_correcta, orden) VALUES ($1, $2, $3, $4)', [bankId, o.texto_opcion.trim(), !!o.es_correcta, i + 1])
        }
    }
    const sobrantes = actuales.slice(opciones.length).map(x => x.id)
    if (sobrantes.length) await client.query('DELETE FROM sim_opciones WHERE id = ANY($1::uuid[])', [sobrantes])   // FKs son SET NULL
}

const areaGeneral = async (client, carrera) =>
    (await client.query(`SELECT id FROM sim_areas WHERE carrera = $1 AND slug = 'general'`, [carrera])).rows[0]?.id || null

// Sincroniza UNA pregunta legacy. Devuelve { accion } para logs. areaId opcional: la elegida en el editor.
const sincronizarPregunta = async (legacyId, { areaId = null, etiquetaIds = null } = {}) => {
    const client = await pool.connect()
    try {
        await client.query('BEGIN')
        const q = await cargarLegacy(client, legacyId)
        if (!q || q.tipo_pregunta !== 'multiple' || !q.carrera || q.opciones.length < 2 || !q.opciones.some(o => o.es_correcta)) {
            await client.query('ROLLBACK')
            return { accion: 'omitida', motivo: !q ? 'no existe' : !q.carrera ? 'curso sin carrera' : 'tipo/opciones no válidas' }
        }
        const hash = hashDe(q.enunciado, q.opciones)
        const origen = (await client.query('SELECT pregunta_id FROM sim_pregunta_origenes WHERE pregunta_legacy_id = $1', [legacyId])).rows[0]
        let bankId = origen?.pregunta_id || null
        let accion = 'sin cambios'

        if (bankId) {
            const bank = (await client.query('SELECT id, carrera, hash_contenido, area_id FROM sim_preguntas WHERE id = $1', [bankId])).rows[0]
            const otros = parseInt((await client.query('SELECT COUNT(*) FROM sim_pregunta_origenes WHERE pregunta_id = $1 AND pregunta_legacy_id <> $2', [bankId, legacyId])).rows[0].count)
            if (!bank) {
                bankId = null
            } else if (bank.hash_contenido !== hash || bank.carrera !== q.carrera) {
                // ¿Ya existe otra pregunta del banco con el nuevo contenido? → apuntar allí
                const dup = (await client.query('SELECT id FROM sim_preguntas WHERE carrera = $1 AND hash_contenido = $2 AND id <> $3', [q.carrera, hash, bankId])).rows[0]
                if (dup) {
                    await client.query('UPDATE sim_pregunta_origenes SET pregunta_id = $1 WHERE pregunta_legacy_id = $2', [dup.id, legacyId])
                    bankId = dup.id; accion = 'reapuntada'
                } else if (otros > 0) {
                    // La pregunta del banco la comparten otras legacy (duplicados): esta ahora es distinta → nueva pregunta
                    bankId = null; accion = 'separada'
                    await client.query('DELETE FROM sim_pregunta_origenes WHERE pregunta_legacy_id = $1', [legacyId])
                } else {
                    // Edición normal: misma pregunta, contenido nuevo; el progreso se conserva
                    await client.query(
                        `UPDATE sim_preguntas SET carrera = $2, enunciado = $3, explicacion = $4, imagen_url = $5, hash_contenido = $6, actualizada_en = now(),
                                area_id = COALESCE($7, area_id) WHERE id = $1`,
                        [bankId, q.carrera, q.enunciado, q.explicacion, q.imagen_url, hash, areaId]
                    )
                    await sincronizarOpciones(client, bankId, q.opciones)
                    accion = 'actualizada'
                }
            } else {
                // Mismo contenido: solo metadatos (explicación/imagen/área) si cambiaron
                await client.query(
                    `UPDATE sim_preguntas SET explicacion = $2, imagen_url = $3, area_id = COALESCE($4, area_id), actualizada_en = now()
                     WHERE id = $1 AND (explicacion IS DISTINCT FROM $2 OR imagen_url IS DISTINCT FROM $3 OR ($4::int IS NOT NULL AND area_id IS DISTINCT FROM $4))`,
                    [bankId, q.explicacion, q.imagen_url, areaId]
                )
            }
        }

        if (!bankId) {
            // ¿Existe ya en el banco por contenido (duplicado de otro simulacro)? → solo añadir origen
            const existente = (await client.query('SELECT id FROM sim_preguntas WHERE carrera = $1 AND hash_contenido = $2', [q.carrera, hash])).rows[0]
            if (existente) {
                bankId = existente.id; accion = accion === 'separada' ? 'separada→existente' : 'vinculada'
                if (areaId) await client.query('UPDATE sim_preguntas SET area_id = $2 WHERE id = $1 AND area_id IS DISTINCT FROM $2', [bankId, areaId])
            } else {
                const ins = await client.query(
                    `INSERT INTO sim_preguntas (carrera, area_id, enunciado, explicacion, imagen_url, hash_contenido, creada_en)
                     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
                    [q.carrera, areaId || await areaGeneral(client, q.carrera), q.enunciado, q.explicacion, q.imagen_url, hash, q.fecha_creacion || new Date()]
                )
                bankId = ins.rows[0].id; accion = accion === 'separada' ? 'separada→nueva' : 'creada'
                await sincronizarOpciones(client, bankId, q.opciones)
            }
            await client.query(
                `INSERT INTO sim_pregunta_origenes (pregunta_id, pregunta_legacy_id, simulacro_id, simulacro_titulo, curso_id)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (pregunta_legacy_id) DO UPDATE SET pregunta_id = EXCLUDED.pregunta_id, simulacro_id = EXCLUDED.simulacro_id, simulacro_titulo = EXCLUDED.simulacro_titulo, curso_id = EXCLUDED.curso_id`,
                [bankId, legacyId, q.simulacro_id, q.simulacro_titulo, q.curso_id]
            )
        } else {
            // Mantener simulacro/curso de origen al día (si el simulacro cambió de curso o de título)
            await client.query(
                `UPDATE sim_pregunta_origenes SET simulacro_id = $2, simulacro_titulo = $3, curso_id = $4 WHERE pregunta_legacy_id = $1
                 AND (simulacro_id IS DISTINCT FROM $2 OR simulacro_titulo IS DISTINCT FROM $3 OR curso_id IS DISTINCT FROM $4)`,
                [legacyId, q.simulacro_id, q.simulacro_titulo, q.curso_id]
            )
        }

        // Etiquetas del simulacro (bloque): año, convocatoria… se heredan como 'auto'
        if (q.simulacro_id) {
            await client.query(
                `INSERT INTO sim_pregunta_etiquetas (pregunta_id, etiqueta_id, origen)
                 SELECT $1, etiqueta_id, 'auto' FROM sim_simulacro_etiquetas WHERE simulacro_id = $2 ON CONFLICT DO NOTHING`, [bankId, q.simulacro_id]
            )
        }
        // Etiquetas elegidas en el editor (reemplazan las manuales de esta pregunta)
        if (Array.isArray(etiquetaIds)) {
            await client.query(`DELETE FROM sim_pregunta_etiquetas WHERE pregunta_id = $1 AND origen = 'manual'`, [bankId])
            if (etiquetaIds.length) {
                await client.query(
                    `INSERT INTO sim_pregunta_etiquetas (pregunta_id, etiqueta_id, origen) SELECT $1, unnest($2::int[]), 'manual' ON CONFLICT DO NOTHING`,
                    [bankId, etiquetaIds.map(Number).filter(Number.isInteger)]
                )
            }
        }
        await client.query('COMMIT')
        return { accion, bankId }
    } catch (e) {
        try { await client.query('ROLLBACK') } catch { /* noop */ }
        throw e
    } finally {
        client.release()
    }
}

// Al borrar una pregunta legacy: se quita el origen; la pregunta del banco queda (con su historial) aunque sin curso que la sirva
const quitarOrigen = async (legacyId) => {
    await pool.query('DELETE FROM sim_pregunta_origenes WHERE pregunta_legacy_id = $1', [legacyId])
}

// Todas las preguntas de un simulacro (p. ej. tras importación masiva o cambio de curso)
const sincronizarSimulacro = async (simulacroId) => {
    const ids = (await pool.query('SELECT id FROM preguntas WHERE simulacro_id = $1', [simulacroId])).rows.map(r => r.id)
    const resumen = {}
    for (const id of ids) {
        try { const r = await sincronizarPregunta(id); resumen[r.accion] = (resumen[r.accion] || 0) + 1 } catch (e) { resumen.error = (resumen.error || 0) + 1; console.error('bancoSync', id, e.message) }
    }
    return { total: ids.length, ...resumen }
}

// Barrido: preguntas legacy sin origen en el banco (por si algo se creó fuera del admin). Lo llama el mantenimiento diario.
const sincronizarPendientes = async (limite = 2000) => {
    const ids = (await pool.query(
        `SELECT p.id FROM preguntas p JOIN simulacros s ON s.id = p.simulacro_id JOIN sim_cursos_carrera cc ON cc.curso_id = s.curso_id
         WHERE p.tipo_pregunta = 'multiple' AND NOT EXISTS (SELECT 1 FROM sim_pregunta_origenes o WHERE o.pregunta_legacy_id = p.id) LIMIT $1`, [limite]
    )).rows.map(r => r.id)
    const resumen = {}
    for (const id of ids) {
        try { const r = await sincronizarPregunta(id); resumen[r.accion] = (resumen[r.accion] || 0) + 1 } catch (e) { resumen.error = (resumen.error || 0) + 1 }
    }
    return { pendientes: ids.length, ...resumen }
}

// Versión "no bloqueante" para usar desde los controladores legacy
const enSegundoPlano = (fn, etiqueta) => fn().then(r => { if (r?.accion && r.accion !== 'sin cambios') console.log(`🔁 banco ${etiqueta}: ${r.accion}`) }).catch(e => console.error(`❌ bancoSync ${etiqueta}:`, e.message))

module.exports = { sincronizarPregunta, quitarOrigen, sincronizarSimulacro, sincronizarPendientes, enSegundoPlano, hashDe }
