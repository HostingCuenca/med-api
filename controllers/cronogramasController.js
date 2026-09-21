// controllers/cronogramasController.js
// Cronogramas de curso: guía día a día para el alumno (qué clase ver cada día) y editor para el admin.
// Items con clase vinculada se dan por hechos cuando la clase está completada (progreso_clases);
// los demás se marcan a mano (cronograma_marcas).
const pool = require('../config/database')

const TZ = 'America/Guayaquil'
const TIPOS = ['clase', 'repaso', 'evaluacion', 'evento', 'descanso']
const MODALIDADES = ['asincronica', 'en_vivo']
const esStaff = (u) => u.tipo_usuario === 'admin' || u.tipo_usuario === 'instructor'

// 'AAAA-MM-DD' de hoy en Ecuador calculado en Node (antes: un viaje a la BD solo para la fecha)
const hoyEcuador = async () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
const aFecha = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null)
const diasEntre = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000)

// ¿El usuario puede ver el curso? (inscripción habilitada, curso gratuito o staff)
const puedeVerCurso = async (user, cursoId) => {
    if (esStaff(user)) return true
    const r = await pool.query(
        `SELECT 1 FROM cursos c
         LEFT JOIN inscripciones i ON i.curso_id = c.id AND i.usuario_id = $1
         WHERE c.id = $2 AND c.activo
           AND (c.es_gratuito = true OR (i.estado_pago IN ('habilitado', 'pagado') AND COALESCE(i.acceso_activo, true) = true))
         LIMIT 1`,
        [user.id, cursoId]
    )
    return r.rows.length > 0
}

const formatCronograma = (c) => ({
    id: c.id, cursoId: c.curso_id, cursoTitulo: c.curso_titulo, titulo: c.titulo, descripcion: c.descripcion, cohorte: c.cohorte,
    fechaInicio: aFecha(c.fecha_inicio), fechaFin: aFecha(c.fecha_fin), fechaExamen: aFecha(c.fecha_examen), examenEtiqueta: c.examen_etiqueta,
    publicado: c.publicado, activo: c.activo, origen: c.origen, creadoEn: c.creado_en, actualizadoEn: c.actualizado_en,
    totalItems: c.total_items !== undefined ? parseInt(c.total_items) : undefined
})

const formatItem = (i) => ({
    id: i.id, fecha: aFecha(i.fecha), orden: i.orden, bloque: i.bloque, seccion: i.seccion, titulo: i.titulo, tipo: i.tipo,
    modalidad: i.modalidad, hora: i.hora, link: i.link, notas: i.notas,
    claseId: i.clase_id, claseTitulo: i.clase_titulo || null, moduloTitulo: i.modulo_titulo || null,
    hecho: i.hecho === undefined ? undefined : !!i.hecho, porcentajeVisto: i.porcentaje_visto !== undefined ? parseInt(i.porcentaje_visto) || 0 : undefined
})

// Items de uno o varios cronogramas con el estado del alumno (una sola consulta; agrupa por cronograma)
const itemsConEstadoVarios = async (cronogramaIds, userId) => {
    const r = await pool.query(
        `SELECT i.*, cl.titulo AS clase_titulo, m.titulo AS modulo_titulo,
                COALESCE(pc.completada, false) OR (mk.item_id IS NOT NULL) AS hecho,
                COALESCE(pc."porcentajeVisto", 0) AS porcentaje_visto
         FROM cronograma_items i
         LEFT JOIN clases cl ON cl.id = i.clase_id
         LEFT JOIN modulos m ON m.id = cl.modulo_id
         LEFT JOIN progreso_clases pc ON pc.clase_id = i.clase_id AND pc.usuario_id = $2
         LEFT JOIN cronograma_marcas mk ON mk.item_id = i.id AND mk.usuario_id = $2
         WHERE i.cronograma_id = ANY($1::uuid[])
         ORDER BY i.fecha, i.orden, i.creado_en`,
        [cronogramaIds, userId]
    )
    const porCron = new Map(cronogramaIds.map(id => [id, []]))
    r.rows.forEach(row => porCron.get(row.cronograma_id)?.push(formatItem(row)))
    return porCron
}

// Items de un cronograma con el estado del alumno
const itemsConEstado = async (cronogramaId, userId) => {
    const r = await pool.query(
        `SELECT i.*, cl.titulo AS clase_titulo, m.titulo AS modulo_titulo,
                COALESCE(pc.completada, false) OR (mk.item_id IS NOT NULL) AS hecho,
                COALESCE(pc."porcentajeVisto", 0) AS porcentaje_visto
         FROM cronograma_items i
         LEFT JOIN clases cl ON cl.id = i.clase_id
         LEFT JOIN modulos m ON m.id = cl.modulo_id
         LEFT JOIN progreso_clases pc ON pc.clase_id = i.clase_id AND pc.usuario_id = $2
         LEFT JOIN cronograma_marcas mk ON mk.item_id = i.id AND mk.usuario_id = $2
         WHERE i.cronograma_id = $1
         ORDER BY i.fecha, i.orden, i.creado_en`,
        [cronogramaId, userId]
    )
    return r.rows.map(formatItem)
}

const resumenDe = (items, hoy, cron) => {
    const programables = items.filter(i => ['clase', 'repaso', 'evaluacion'].includes(i.tipo))
    const hechos = programables.filter(i => i.hecho).length
    const hastaHoy = programables.filter(i => i.fecha <= hoy)
    const atrasados = hastaHoy.filter(i => !i.hecho)
    const deHoy = items.filter(i => i.fecha === hoy)
    const proximos = items.filter(i => i.fecha > hoy).slice(0, 5)
    const inicio = cron.fechaInicio || items[0]?.fecha || hoy
    const fin = cron.fechaFin || items[items.length - 1]?.fecha || hoy
    const semanasTotal = Math.max(1, Math.ceil((diasEntre(inicio, fin) + 1) / 7))
    const semanaActual = hoy < inicio ? 0 : Math.min(semanasTotal, Math.floor(diasEntre(inicio, hoy) / 7) + 1)
    return {
        total: programables.length, hechos,
        porcentaje: programables.length ? Math.round((100 * hechos) / programables.length) : 0,
        programadosHastaHoy: hastaHoy.length,
        alDia: hastaHoy.length ? Math.round((100 * (hastaHoy.length - atrasados.length)) / hastaHoy.length) : 100,
        atrasados: atrasados.length,
        hoy: deHoy.length, hoyHechos: deHoy.filter(i => i.hecho).length,
        proximos: proximos.length,
        semanaActual, semanasTotal,
        diasParaExamen: cron.fechaExamen ? diasEntre(hoy, cron.fechaExamen) : null,
        estado: hoy < inicio ? 'por_iniciar' : hoy > fin ? 'finalizado' : 'en_curso'
    }
}

// =============================================
// GET /cronogramas/curso/:cursoId  (alumno)
// =============================================
const getPorCurso = async (req, res) => {
    try {
        const { cursoId } = req.params
        if (!(await puedeVerCurso(req.user, cursoId))) return res.status(403).json({ success: false, message: 'No tienes acceso a este curso' })
        const c = await pool.query(
            `SELECT c.*, cu.titulo AS curso_titulo FROM cronogramas c JOIN cursos cu ON cu.id = c.curso_id
             WHERE c.curso_id = $1 AND c.activo AND (c.publicado OR $2) ORDER BY c.fecha_inicio DESC NULLS LAST, c.creado_en DESC LIMIT 1`,
            [cursoId, esStaff(req.user)]
        )
        if (c.rows.length === 0) return res.json({ success: true, data: { cronograma: null } })
        const cron = formatCronograma(c.rows[0])
        const [items, hoy] = await Promise.all([itemsConEstado(cron.id, req.user.id), hoyEcuador()])
        res.json({ success: true, data: { cronograma: cron, items, hoy, resumen: resumenDe(items, hoy, cron) } })
    } catch (error) {
        console.error('❌ cronogramas/porCurso:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// GET /cronogramas/mis  (alumno: resumen por curso inscrito)
// =============================================
const getMis = async (req, res) => {
    try {
        const staff = esStaff(req.user)
        const c = await pool.query(
            `SELECT DISTINCT ON (c.curso_id) c.*, cu.titulo AS curso_titulo
             FROM cronogramas c
             JOIN cursos cu ON cu.id = c.curso_id AND cu.activo
             LEFT JOIN inscripciones i ON i.curso_id = cu.id AND i.usuario_id = $1
             WHERE c.activo AND (c.publicado OR $2)
               AND ($2 OR cu.es_gratuito = true OR (i.estado_pago IN ('habilitado', 'pagado') AND COALESCE(i.acceso_activo, true) = true))
             ORDER BY c.curso_id, c.fecha_inicio DESC NULLS LAST, c.creado_en DESC`,
            [req.user.id, staff]
        )
        const hoy = await hoyEcuador()
        const cronogramas = []
        const itemsPorCron = c.rows.length ? await itemsConEstadoVarios(c.rows.map(r => r.id), req.user.id) : new Map()
        for (const row of c.rows) {
            const cron = formatCronograma(row)
            const items = itemsPorCron.get(cron.id) || []
            const resumen = resumenDe(items, hoy, cron)
            cronogramas.push({
                cronograma: cron, resumen,
                deHoy: items.filter(i => i.fecha === hoy),
                atrasados: items.filter(i => i.fecha < hoy && !i.hecho && ['clase', 'repaso', 'evaluacion'].includes(i.tipo)).slice(-6).reverse(),
                proximos: items.filter(i => i.fecha > hoy).slice(0, 4)
            })
        }
        res.json({ success: true, data: { hoy, cronogramas } })
    } catch (error) {
        console.error('❌ cronogramas/mis:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// POST /cronogramas/items/:itemId/marcar  { hecho }
// =============================================
const marcarItem = async (req, res) => {
    try {
        const hecho = req.body.hecho !== false
        const staff = esStaff(req.user)
        // Un solo viaje: la escritura solo ocurre si el item existe y el alumno tiene acceso al curso
        const acceso = `SELECT i.id FROM cronograma_items i
                        JOIN cronogramas c ON c.id = i.cronograma_id
                        JOIN cursos cu ON cu.id = c.curso_id AND cu.activo
                        LEFT JOIN inscripciones ins ON ins.curso_id = cu.id AND ins.usuario_id = $1
                        WHERE i.id = $2 AND ($3::boolean OR cu.es_gratuito = true OR (ins.estado_pago IN ('habilitado', 'pagado') AND COALESCE(ins.acceso_activo, true) = true))`
        const r = hecho
            ? await pool.query(`INSERT INTO cronograma_marcas (usuario_id, item_id) SELECT $1, id FROM (${acceso}) a ON CONFLICT DO NOTHING RETURNING item_id`, [req.user.id, req.params.itemId, staff])
            : await pool.query(`DELETE FROM cronograma_marcas WHERE usuario_id = $1 AND item_id IN (${acceso}) RETURNING item_id`, [req.user.id, req.params.itemId, staff])
        if (r.rows.length === 0 && hecho) {
            // Sin fila: o ya estaba marcado (conflicto) o no hay acceso/no existe
            const existe = await pool.query(`${acceso}`, [req.user.id, req.params.itemId, staff])
            if (existe.rows.length === 0) return res.status(404).json({ success: false, message: 'Item no encontrado o sin acceso' })
        }
        res.json({ success: true, data: { itemId: req.params.itemId, hecho } })
    } catch (error) {
        console.error('❌ cronogramas/marcar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// ADMIN
// =============================================
const adminListar = async (req, res) => {
    try {
        const r = await pool.query(
            `SELECT c.*, cu.titulo AS curso_titulo, (SELECT COUNT(*) FROM cronograma_items i WHERE i.cronograma_id = c.id) AS total_items
             FROM cronogramas c JOIN cursos cu ON cu.id = c.curso_id
             WHERE c.activo ORDER BY c.fecha_inicio DESC NULLS LAST, c.creado_en DESC`
        )
        res.json({ success: true, data: { cronogramas: r.rows.map(formatCronograma) } })
    } catch (error) {
        console.error('❌ cronogramas/adminListar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

const adminObtener = async (req, res) => {
    try {
        const c = await pool.query('SELECT c.*, cu.titulo AS curso_titulo FROM cronogramas c JOIN cursos cu ON cu.id = c.curso_id WHERE c.id = $1', [req.params.id])
        if (c.rows.length === 0) return res.status(404).json({ success: false, message: 'Cronograma no encontrado' })
        const cron = formatCronograma(c.rows[0])
        const [items, clases, hoy] = await Promise.all([
            pool.query(
                `SELECT i.*, cl.titulo AS clase_titulo, m.titulo AS modulo_titulo FROM cronograma_items i
                 LEFT JOIN clases cl ON cl.id = i.clase_id LEFT JOIN modulos m ON m.id = cl.modulo_id
                 WHERE i.cronograma_id = $1 ORDER BY i.fecha, i.orden, i.creado_en`, [cron.id]),
            pool.query(
                `SELECT cl.id, cl.titulo, m.titulo AS modulo, m.orden AS modulo_orden, cl.orden
                 FROM clases cl JOIN modulos m ON m.id = cl.modulo_id WHERE m.curso_id = $1 ORDER BY m.orden, cl.orden`, [cron.cursoId]),
            hoyEcuador()
        ])
        res.json({ success: true, data: { cronograma: cron, items: items.rows.map(formatItem), clasesCurso: clases.rows, hoy } })
    } catch (error) {
        console.error('❌ cronogramas/adminObtener:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

const camposCronograma = (b) => ({
    titulo: b.titulo?.trim(), descripcion: b.descripcion ?? null, cohorte: b.cohorte ?? null,
    fecha_inicio: b.fechaInicio || null, fecha_fin: b.fechaFin || null, fecha_examen: b.fechaExamen || null,
    examen_etiqueta: b.examenEtiqueta ?? null, publicado: b.publicado, origen: b.origen ?? null
})

const adminCrear = async (req, res) => {
    try {
        const { cursoId } = req.body
        const f = camposCronograma(req.body)
        if (!cursoId || !f.titulo) return res.status(400).json({ success: false, message: 'cursoId y titulo son requeridos' })
        const r = await pool.query(
            `INSERT INTO cronogramas (curso_id, titulo, descripcion, cohorte, fecha_inicio, fecha_fin, fecha_examen, examen_etiqueta, publicado, origen, creado_por)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, true), $10, $11) RETURNING *`,
            [cursoId, f.titulo, f.descripcion, f.cohorte, f.fecha_inicio, f.fecha_fin, f.fecha_examen, f.examen_etiqueta, f.publicado ?? null, f.origen, req.user.id]
        )
        res.status(201).json({ success: true, data: { cronograma: formatCronograma(r.rows[0]) } })
    } catch (error) {
        console.error('❌ cronogramas/adminCrear:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

const adminActualizar = async (req, res) => {
    try {
        const sets = []
        const vals = []
        const add = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`) }
        const b = req.body
        if (b.titulo !== undefined) add('titulo', b.titulo.trim())
        if (b.descripcion !== undefined) add('descripcion', b.descripcion || null)
        if (b.cohorte !== undefined) add('cohorte', b.cohorte || null)
        if (b.fechaInicio !== undefined) add('fecha_inicio', b.fechaInicio || null)
        if (b.fechaFin !== undefined) add('fecha_fin', b.fechaFin || null)
        if (b.fechaExamen !== undefined) add('fecha_examen', b.fechaExamen || null)
        if (b.examenEtiqueta !== undefined) add('examen_etiqueta', b.examenEtiqueta || null)
        if (b.publicado !== undefined) add('publicado', !!b.publicado)
        if (b.activo !== undefined) add('activo', !!b.activo)
        if (b.cursoId !== undefined) add('curso_id', b.cursoId)
        if (!sets.length) return res.status(400).json({ success: false, message: 'Nada que actualizar' })
        add('actualizado_en', new Date())
        vals.push(req.params.id)
        const r = await pool.query(`UPDATE cronogramas SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals)
        if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'Cronograma no encontrado' })
        res.json({ success: true, data: { cronograma: formatCronograma(r.rows[0]) } })
    } catch (error) {
        console.error('❌ cronogramas/adminActualizar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

const adminEliminar = async (req, res) => {
    try {
        const r = await pool.query('UPDATE cronogramas SET activo = false, actualizado_en = now() WHERE id = $1 RETURNING id', [req.params.id])
        if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'Cronograma no encontrado' })
        res.json({ success: true, data: { id: r.rows[0].id } })
    } catch (error) {
        console.error('❌ cronogramas/adminEliminar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// ---- items ----
const validarItem = (b) => {
    if (!b.fecha || !/^\d{4}-\d{2}-\d{2}$/.test(b.fecha)) return 'fecha inválida (AAAA-MM-DD)'
    if (!b.titulo?.trim()) return 'titulo es requerido'
    if (b.tipo && !TIPOS.includes(b.tipo)) return 'tipo inválido'
    if (b.modalidad && !MODALIDADES.includes(b.modalidad)) return 'modalidad inválida'
    return null
}

const adminCrearItem = async (req, res) => {
    try {
        const b = req.body
        const err = validarItem(b)
        if (err) return res.status(400).json({ success: false, message: err })
        const r = await pool.query(
            `INSERT INTO cronograma_items (cronograma_id, fecha, orden, bloque, seccion, titulo, tipo, modalidad, hora, link, notas, clase_id)
             VALUES ($1, $2, COALESCE($3, (SELECT COALESCE(MAX(orden), 0) + 1 FROM cronograma_items WHERE cronograma_id = $1 AND fecha = $2)), $4, $5, $6, COALESCE($7, 'clase'), $8, $9, $10, $11, $12)
             RETURNING *`,
            [req.params.id, b.fecha, b.orden ?? null, b.bloque || null, b.seccion || null, b.titulo.trim(), b.tipo || null, b.modalidad || null, b.hora || null, b.link || null, b.notas || null, b.claseId || null]
        )
        await pool.query('UPDATE cronogramas SET actualizado_en = now() WHERE id = $1', [req.params.id])
        res.status(201).json({ success: true, data: { item: formatItem(r.rows[0]) } })
    } catch (error) {
        console.error('❌ cronogramas/adminCrearItem:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

const adminActualizarItem = async (req, res) => {
    try {
        const b = req.body
        const sets = []
        const vals = []
        const add = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`) }
        if (b.fecha !== undefined) { if (!/^\d{4}-\d{2}-\d{2}$/.test(b.fecha)) return res.status(400).json({ success: false, message: 'fecha inválida' }); add('fecha', b.fecha) }
        if (b.orden !== undefined) add('orden', parseInt(b.orden) || 0)
        if (b.bloque !== undefined) add('bloque', b.bloque || null)
        if (b.seccion !== undefined) add('seccion', b.seccion || null)
        if (b.titulo !== undefined) { if (!b.titulo.trim()) return res.status(400).json({ success: false, message: 'titulo es requerido' }); add('titulo', b.titulo.trim()) }
        if (b.tipo !== undefined) { if (!TIPOS.includes(b.tipo)) return res.status(400).json({ success: false, message: 'tipo inválido' }); add('tipo', b.tipo) }
        if (b.modalidad !== undefined) { if (b.modalidad && !MODALIDADES.includes(b.modalidad)) return res.status(400).json({ success: false, message: 'modalidad inválida' }); add('modalidad', b.modalidad || null) }
        if (b.hora !== undefined) add('hora', b.hora || null)
        if (b.link !== undefined) add('link', b.link || null)
        if (b.notas !== undefined) add('notas', b.notas || null)
        if (b.claseId !== undefined) add('clase_id', b.claseId || null)
        if (!sets.length) return res.status(400).json({ success: false, message: 'Nada que actualizar' })
        vals.push(req.params.itemId)
        const r = await pool.query(`UPDATE cronograma_items SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals)
        if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'Item no encontrado' })
        const full = await pool.query(`SELECT i.*, cl.titulo AS clase_titulo, m.titulo AS modulo_titulo FROM cronograma_items i LEFT JOIN clases cl ON cl.id = i.clase_id LEFT JOIN modulos m ON m.id = cl.modulo_id WHERE i.id = $1`, [r.rows[0].id])
        res.json({ success: true, data: { item: formatItem(full.rows[0]) } })
    } catch (error) {
        console.error('❌ cronogramas/adminActualizarItem:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

const adminEliminarItem = async (req, res) => {
    try {
        const r = await pool.query('DELETE FROM cronograma_items WHERE id = $1 RETURNING id', [req.params.itemId])
        if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'Item no encontrado' })
        res.json({ success: true, data: { id: r.rows[0].id } })
    } catch (error) {
        console.error('❌ cronogramas/adminEliminarItem:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// ---- utilidades de edición masiva ----

// Normaliza títulos para emparejar item ↔ clase grabada ("CLASE 3: HIPERTENSIÓN ARTERIAL 💉" ~ "HIPERTENSIÓN ARTERIAL")
const normalizar = (s) => (s || '')
    .toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, ' ')
    .replace(/^\s*clase\s*\d*\s*[:.-]?\s*/i, '').replace(/^\s*refuerzo\s+/i, 'refuerzo ')
    .replace(/[^a-z0-9ñ ]+/g, ' ').replace(/\s+/g, ' ').trim()
const STOP = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'en', 'a', 'vs', 'con', 'por', 'para', 'o', 'u', 'al'])
const tokens = (s) => new Set(normalizar(s).split(' ').filter(t => t && !STOP.has(t) && t.length > 1))
const similitud = (a, b) => {
    const ta = tokens(a), tb = tokens(b)
    if (!ta.size || !tb.size) return 0
    let inter = 0
    ta.forEach(t => { if (tb.has(t)) inter++ })
    const contiene = normalizar(a).includes(normalizar(b)) || normalizar(b).includes(normalizar(a))
    return Math.max(inter / Math.min(ta.size, tb.size), contiene ? 0.9 : 0)
}

const autoVincular = async (cronogramaId, { soloSinVinculo = true, umbral = 0.6 } = {}) => {
    const c = (await pool.query('SELECT curso_id FROM cronogramas WHERE id = $1', [cronogramaId])).rows[0]
    if (!c) return { vinculados: 0 }
    const clases = (await pool.query('SELECT cl.id, cl.titulo FROM clases cl JOIN modulos m ON m.id = cl.modulo_id WHERE m.curso_id = $1', [c.curso_id])).rows
    const items = (await pool.query(`SELECT id, titulo, clase_id FROM cronograma_items WHERE cronograma_id = $1 AND tipo IN ('clase', 'repaso') ${soloSinVinculo ? 'AND clase_id IS NULL' : ''}`, [cronogramaId])).rows
    let vinculados = 0
    const detalle = []
    for (const it of items) {
        let mejor = null
        for (const cl of clases) {
            const s = similitud(it.titulo, cl.titulo)
            if (s >= umbral && (!mejor || s > mejor.s)) mejor = { cl, s }
        }
        if (mejor) {
            await pool.query('UPDATE cronograma_items SET clase_id = $1 WHERE id = $2', [mejor.cl.id, it.id])
            vinculados++
            detalle.push({ itemId: it.id, titulo: it.titulo, claseTitulo: mejor.cl.titulo, similitud: Math.round(mejor.s * 100) })
        }
    }
    return { vinculados, total: items.length, detalle }
}

const adminAutoVincular = async (req, res) => {
    try {
        const r = await autoVincular(req.params.id, { soloSinVinculo: req.body.soloSinVinculo !== false, umbral: parseFloat(req.body.umbral) || 0.6 })
        res.json({ success: true, data: r })
    } catch (error) {
        console.error('❌ cronogramas/autoVincular:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// POST /:id/desplazar { dias }  → mueve todas las fechas (items, inicio, fin, examen)
const adminDesplazar = async (req, res) => {
    try {
        const dias = parseInt(req.body.dias)
        if (!dias) return res.status(400).json({ success: false, message: 'dias debe ser un entero distinto de 0' })
        await pool.query('UPDATE cronograma_items SET fecha = fecha + $2::int WHERE cronograma_id = $1', [req.params.id, dias])
        const r = await pool.query(
            `UPDATE cronogramas SET fecha_inicio = fecha_inicio + $2::int, fecha_fin = fecha_fin + $2::int, fecha_examen = fecha_examen + $2::int, actualizado_en = now()
             WHERE id = $1 RETURNING *`, [req.params.id, dias])
        if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'Cronograma no encontrado' })
        res.json({ success: true, data: { cronograma: formatCronograma(r.rows[0]), dias } })
    } catch (error) {
        console.error('❌ cronogramas/desplazar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// POST /:id/importar { texto, reemplazar }  — una línea por clase:
//   dd/mm/aaaa | Bloque | Sección | Título | asincronica|en_vivo
// (bloque y sección pueden dejarse vacíos para heredar los de la línea anterior)
const parsearTexto = (texto) => {
    const items = []
    const errores = []
    let bloque = null, seccion = null
    texto.split(/\r?\n/).forEach((linea, n) => {
        const l = linea.trim()
        if (!l || l.startsWith('#')) return
        const partes = l.split('|').map(s => s.trim())
        const m = partes[0].match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/) || partes[0].match(/^(\d{4})-(\d{2})-(\d{2})$/)
        if (!m) { errores.push(`Línea ${n + 1}: fecha no reconocida "${partes[0]}"`); return }
        const fecha = partes[0].includes('/') ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : partes[0]
        if (partes.length < 4) { errores.push(`Línea ${n + 1}: faltan columnas (fecha | bloque | sección | título | modalidad)`); return }
        if (partes[1]) bloque = partes[1]
        if (partes[2]) seccion = partes[2]
        const titulo = partes[3]
        if (!titulo) { errores.push(`Línea ${n + 1}: título vacío`); return }
        const mod = (partes[4] || '').toLowerCase()
        const modalidad = /vivo/.test(mod) ? 'en_vivo' : 'asincronica'
        const tipo = /^(repaso|evaluaci|examen|simulacro)/i.test(titulo) ? (/^repaso/i.test(titulo) ? 'repaso' : 'evaluacion') : 'clase'
        items.push({ fecha, bloque, seccion, titulo, modalidad, tipo })
    })
    return { items, errores }
}

const insertarItems = async (client, cronogramaId, items) => {
    let orden = 0, ultimaFecha = null
    for (const it of items) {
        if (it.fecha !== ultimaFecha) { orden = 0; ultimaFecha = it.fecha }
        orden++
        await client.query(
            `INSERT INTO cronograma_items (cronograma_id, fecha, orden, bloque, seccion, titulo, tipo, modalidad, hora, link, notas, clase_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [cronogramaId, it.fecha, it.orden ?? orden, it.bloque || null, it.seccion || null, it.titulo, it.tipo || 'clase', it.modalidad || null, it.hora || null, it.link || null, it.notas || null, it.claseId || null]
        )
    }
}

const adminImportar = async (req, res) => {
    const client = await pool.connect()
    try {
        const { texto, reemplazar = false, vincular = true } = req.body
        if (!texto?.trim()) return res.status(400).json({ success: false, message: 'texto es requerido' })
        const { items, errores } = parsearTexto(texto)
        if (items.length === 0) return res.status(400).json({ success: false, message: 'No se reconoció ninguna línea', errores })
        await client.query('BEGIN')
        if (reemplazar) await client.query('DELETE FROM cronograma_items WHERE cronograma_id = $1', [req.params.id])
        await insertarItems(client, req.params.id, items)
        await client.query(
            `UPDATE cronogramas SET fecha_inicio = COALESCE(fecha_inicio, (SELECT MIN(fecha) FROM cronograma_items WHERE cronograma_id = $1)),
                                    fecha_fin = (SELECT MAX(fecha) FROM cronograma_items WHERE cronograma_id = $1), actualizado_en = now() WHERE id = $1`, [req.params.id])
        await client.query('COMMIT')
        const v = vincular ? await autoVincular(req.params.id) : null
        res.json({ success: true, data: { importados: items.length, errores, vinculados: v?.vinculados ?? 0 } })
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        console.error('❌ cronogramas/importar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    } finally {
        client.release()
    }
}

// POST /:id/duplicar { cursoId, fechaInicio, titulo? } → copia a otro curso desplazando las fechas
const adminDuplicar = async (req, res) => {
    const client = await pool.connect()
    try {
        const { cursoId, fechaInicio, titulo } = req.body
        if (!cursoId) return res.status(400).json({ success: false, message: 'cursoId es requerido' })
        const c = (await pool.query('SELECT * FROM cronogramas WHERE id = $1', [req.params.id])).rows[0]
        if (!c) return res.status(404).json({ success: false, message: 'Cronograma no encontrado' })
        const items = (await pool.query('SELECT * FROM cronograma_items WHERE cronograma_id = $1 ORDER BY fecha, orden', [c.id])).rows
        const base = aFecha(c.fecha_inicio) || aFecha(items[0]?.fecha)
        const dias = fechaInicio && base ? diasEntre(base, fechaInicio) : 0
        const mover = (d) => d ? new Date(new Date(aFecha(d) + 'T00:00:00Z').getTime() + dias * 86400000).toISOString().slice(0, 10) : null
        await client.query('BEGIN')
        const nuevo = (await client.query(
            `INSERT INTO cronogramas (curso_id, titulo, descripcion, cohorte, fecha_inicio, fecha_fin, fecha_examen, examen_etiqueta, publicado, origen, creado_por)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, $9, $10) RETURNING *`,
            [cursoId, titulo || `${c.titulo} (copia)`, c.descripcion, c.cohorte, mover(c.fecha_inicio), mover(c.fecha_fin), mover(c.fecha_examen), dias ? null : c.examen_etiqueta, `copia de ${c.id}`, req.user.id]
        )).rows[0]
        // Las clases vinculadas solo se conservan si el curso destino es el mismo
        await insertarItems(client, nuevo.id, items.map(i => ({ ...formatItem(i), fecha: mover(i.fecha), claseId: cursoId === c.curso_id ? i.clase_id : null })))
        await client.query('COMMIT')
        if (cursoId !== c.curso_id) await autoVincular(nuevo.id)
        res.status(201).json({ success: true, data: { cronograma: formatCronograma(nuevo) } })
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        console.error('❌ cronogramas/duplicar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    } finally {
        client.release()
    }
}

module.exports = {
    getPorCurso, getMis, marcarItem,
    adminListar, adminObtener, adminCrear, adminActualizar, adminEliminar,
    adminCrearItem, adminActualizarItem, adminEliminarItem,
    adminAutoVincular, adminDesplazar, adminImportar, adminDuplicar,
    // para el seed
    autoVincular, insertarItems
}
