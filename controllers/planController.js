// controllers/planController.js
// Plan de estudio: metas (fecha del examen, ritmo semanal), objetivos con progreso automático
// (dominar área, leer manual, ver clase, responder N preguntas, tarea libre) y la lista "para hoy".
const { pool, CARRERAS, TZ, getCursosHabilitados, clampInt } = require('./simuladorHelpers')
const entrenador = require('./entrenadorController')

const TIPOS = ['tarea', 'area', 'material', 'clase', 'preguntas']
const fechaHoy = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
const diasEntre = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000)
const aFecha = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null)

const metasDe = (datos, carrera) => ({
    fechaExamen: null, preguntasSemana: 100, minutosLecturaSemana: 120, ...((datos?.plan || {})[carrera] || {})
})

const formatObjetivo = (o) => ({
    id: o.id, carrera: o.carrera, tipo: o.tipo, refId: o.ref_id, titulo: o.titulo, descripcion: o.descripcion,
    metaValor: o.meta_valor, fechaLimite: aFecha(o.fecha_limite), orden: o.orden, hecho: o.hecho, hechoEn: o.hecho_en,
    origen: o.origen, creadoEn: o.creado_en
})

// Progreso automático de cada objetivo (0-100) y si debe darse por cumplido
const calcularProgreso = async (userId, carrera, objetivos, mapa) => {
    const out = []
    const porArea = new Map(mapa.areas.map(a => [String(a.id), a]))
    const mats = objetivos.filter(o => o.tipo === 'material' && o.ref_id).map(o => o.ref_id)
    const clases = objetivos.filter(o => o.tipo === 'clase' && o.ref_id).map(o => o.ref_id)
    const [lect, prog] = await Promise.all([
        mats.length ? pool.query('SELECT material_id, pagina_maxima, total_paginas, completado FROM biblioteca_lecturas WHERE usuario_id = $1 AND material_id = ANY($2::uuid[])', [userId, mats]) : { rows: [] },
        clases.length ? pool.query('SELECT clase_id, "porcentajeVisto" AS pct, completada FROM progreso_clases WHERE usuario_id = $1 AND clase_id = ANY($2::uuid[])', [userId, clases]) : { rows: [] }
    ])
    const lectMap = new Map(lect.rows.map(r => [r.material_id, r]))
    const progMap = new Map(prog.rows.map(r => [r.clase_id, r]))
    const preguntasDesde = objetivos.filter(o => o.tipo === 'preguntas')
    let contadores = new Map()
    if (preguntasDesde.length) {
        const r = await pool.query(
            `SELECT o.id, COUNT(sp.*) AS n FROM unnest($2::uuid[], $3::timestamptz[]) AS o(id, desde)
             LEFT JOIN sim_sesiones s ON s.usuario_id = $1 AND s.carrera = $4
             LEFT JOIN sim_sesion_preguntas sp ON sp.sesion_id = s.id AND sp.respondida_en >= o.desde
             GROUP BY o.id`,
            [userId, preguntasDesde.map(o => o.id), preguntasDesde.map(o => o.creado_en), carrera]
        )
        contadores = new Map(r.rows.map(x => [x.id, parseInt(x.n)]))
    }
    for (const o of objetivos) {
        let progreso = o.hecho ? 100 : 0
        let detalle = null
        let autoHecho = false
        if (o.tipo === 'area') {
            const a = porArea.get(String(o.ref_id))
            if (a) { progreso = a.nivel === 'dominada' ? 100 : Math.min(99, a.puntuacion); detalle = { nivel: a.nivel, acierto: a.acierto, vencidas: a.vencidas }; autoHecho = a.nivel === 'dominada' }
        } else if (o.tipo === 'material') {
            const l = lectMap.get(o.ref_id)
            if (l) { progreso = l.completado ? 100 : (l.total_paginas ? Math.min(99, Math.round((100 * l.pagina_maxima) / l.total_paginas)) : 0); detalle = { pagina: l.pagina_maxima, total: l.total_paginas }; autoHecho = l.completado }
        } else if (o.tipo === 'clase') {
            const p = progMap.get(o.ref_id)
            if (p) { progreso = p.completada ? 100 : Math.min(99, parseInt(p.pct) || 0); autoHecho = p.completada }
        } else if (o.tipo === 'preguntas') {
            const n = contadores.get(o.id) || 0
            progreso = o.meta_valor ? Math.min(100, Math.round((100 * n) / o.meta_valor)) : 0
            detalle = { respondidas: n, meta: o.meta_valor }
            autoHecho = o.meta_valor ? n >= o.meta_valor : false
        }
        out.push({ ...formatObjetivo(o), progreso: o.hecho ? 100 : progreso, detalle, autoHecho })
    }
    // Marcar como hechos los que se cumplieron solos (una escritura solo si hay cambios)
    const nuevos = out.filter(o => o.autoHecho && !o.hecho).map(o => o.id)
    if (nuevos.length) {
        await pool.query('UPDATE plan_objetivos SET hecho = true, hecho_en = now(), actualizado_en = now() WHERE id = ANY($1::uuid[])', [nuevos])
        out.forEach(o => { if (nuevos.includes(o.id)) { o.hecho = true; o.progreso = 100 } })
    }
    return out
}

// Sugerencias del entrenador a partir del mapa (áreas débiles/sin explorar con más peso) y sus manuales
const sugerir = async (userId, carrera, cursos, mapa, existentes) => {
    const ya = new Set(existentes.map(o => `${o.tipo}:${o.ref_id}`))
    const candidatas = mapa.areas
        .filter(a => a.nivel !== 'dominada' && !ya.has(`area:${a.id}`))
        .sort((x, y) => (x.nivel === 'debil' ? 0 : x.nivel === 'sin_explorar' ? 1 : 2) - (y.nivel === 'debil' ? 0 : y.nivel === 'sin_explorar' ? 1 : 2) || y.total - x.total)
        .slice(0, 3)
    const sugerencias = []
    for (const a of candidatas) {
        sugerencias.push({ tipo: 'area', refId: String(a.id), titulo: `Dominar ${a.nombre}`, descripcion: a.nivel === 'debil' ? `Acierto reciente ${a.acierto}%. Entrena hasta superar el 80%.` : `${a.total} preguntas sin explorar todavía.` })
        const rec = await entrenador.recursosArea(a.id, userId, cursos, { clases: 1, materiales: 1 })
        const m = rec.materiales[0]
        if (m && !ya.has(`material:${m.id}`) && !m.lectura?.completado) sugerencias.push({ tipo: 'material', refId: m.id, titulo: `Leer ${m.titulo}`, descripcion: `Manual de apoyo de ${a.nombre}.` })
    }
    if (!existentes.some(o => o.tipo === 'preguntas' && !o.hecho)) sugerencias.push({ tipo: 'preguntas', metaValor: 200, titulo: 'Responder 200 preguntas esta quincena', descripcion: 'Unas 15 preguntas al día mantienen la racha y el mapa al día.' })
    return sugerencias
}

// =============================================
// GET /simulador/entrenador/plan?carrera=
// =============================================
const getPlan = async (req, res) => {
    try {
        const { carrera } = req.query
        if (!CARRERAS.includes(carrera)) return res.status(400).json({ success: false, message: 'carrera inválida' })
        const userId = req.user.id
        const hoy = fechaHoy()
        const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)
        const [mapa, datosR, objR, semanaR, hoyR, cronR, lectR] = await Promise.all([
            entrenador.calcularMapa(userId, carrera, cursos),
            pool.query('SELECT datos FROM sim_usuario_stats WHERE usuario_id = $1', [userId]),
            pool.query('SELECT * FROM plan_objetivos WHERE usuario_id = $1 AND carrera = $2 ORDER BY hecho, fecha_limite NULLS LAST, orden, creado_en', [userId, carrera]),
            // ritmo de la semana (lunes a hoy): preguntas respondidas, días activos, segundos de lectura
            pool.query(
                `SELECT COUNT(sp.*) AS preguntas, COUNT(DISTINCT (sp.respondida_en AT TIME ZONE $3)::date) AS dias
                 FROM sim_sesion_preguntas sp JOIN sim_sesiones s ON s.id = sp.sesion_id
                 WHERE s.usuario_id = $1 AND s.carrera = $2 AND sp.respondida_en >= date_trunc('week', now() AT TIME ZONE $3)`,
                [userId, carrera, TZ]
            ),
            pool.query(
                `SELECT COUNT(*) AS vencidas, COUNT(*) FILTER (WHERE p.errores_concepto > 0) AS conceptos
                 FROM sim_progreso p JOIN sim_preguntas q ON q.id = p.pregunta_id
                 WHERE p.usuario_id = $1 AND q.carrera = $2 AND p.proxima_revision <= $3::date`,
                [userId, carrera, hoy]
            ),
            // clases atrasadas y de hoy del cronograma de los cursos habilitados
            pool.query(
                `SELECT i.id, i.titulo, i.fecha, i.clase_id, c.curso_id, i.modalidad,
                        COALESCE(pc.completada, false) OR (mk.item_id IS NOT NULL) AS hecho
                 FROM cronograma_items i JOIN cronogramas c ON c.id = i.cronograma_id AND c.activo AND c.publicado
                 LEFT JOIN progreso_clases pc ON pc.clase_id = i.clase_id AND pc.usuario_id = $1
                 LEFT JOIN cronograma_marcas mk ON mk.item_id = i.id AND mk.usuario_id = $1
                 WHERE c.curso_id = ANY($2) AND i.tipo IN ('clase', 'repaso', 'evaluacion') AND i.fecha <= $3::date
                 ORDER BY i.fecha DESC, i.orden LIMIT 60`,
                [userId, cursos, hoy]
            ),
            pool.query(
                `SELECT l.material_id, m.titulo, l.ultima_pagina, l.total_paginas, l.pagina_maxima, l.segundos_lectura, l.ultima_vez
                 FROM biblioteca_lecturas l JOIN materiales m ON m.id = l.material_id
                 WHERE l.usuario_id = $1 AND l.completado = false ORDER BY l.ultima_vez DESC LIMIT 3`,
                [userId]
            )
        ])
        const datos = datosR.rows[0]?.datos || {}
        const metas = metasDe(datos, carrera)
        const objetivos = await calcularProgreso(userId, carrera, objR.rows, mapa)
        const sugerencias = await sugerir(userId, carrera, cursos, mapa, objR.rows)

        const cron = cronR.rows.map(r => ({ id: r.id, titulo: r.titulo, fecha: aFecha(r.fecha), claseId: r.clase_id, cursoId: r.curso_id, modalidad: r.modalidad, hecho: r.hecho }))
        const clasesHoy = cron.filter(i => i.fecha === hoy)
        const clasesAtrasadas = cron.filter(i => i.fecha < hoy && !i.hecho)
        const lecturaSemana = await pool.query(
            `SELECT COALESCE(SUM(segundos_lectura), 0) AS seg FROM biblioteca_lecturas WHERE usuario_id = $1 AND ultima_vez >= date_trunc('week', now() AT TIME ZONE $2)`,
            [userId, TZ]
        )
        res.json({
            success: true,
            data: {
                carrera, hoy, metas,
                examen: metas.fechaExamen ? { fecha: metas.fechaExamen, dias: diasEntre(hoy, metas.fechaExamen) } : null,
                semana: {
                    preguntas: parseInt(semanaR.rows[0].preguntas), metaPreguntas: metas.preguntasSemana,
                    minutosLectura: Math.round(parseInt(lecturaSemana.rows[0].seg) / 60), metaMinutos: metas.minutosLecturaSemana,
                    diasActivos: parseInt(semanaR.rows[0].dias)
                },
                paraHoy: {
                    repasosVencidos: parseInt(hoyR.rows[0].vencidas), erroresConcepto: parseInt(hoyR.rows[0].conceptos),
                    clasesHoy, clasesAtrasadas: clasesAtrasadas.slice(0, 5), totalAtrasadas: clasesAtrasadas.length,
                    lecturasEnCurso: lectR.rows.map(l => ({ materialId: l.material_id, titulo: l.titulo, pagina: l.ultima_pagina, total: l.total_paginas, porcentaje: l.total_paginas ? Math.min(100, Math.round((100 * l.pagina_maxima) / l.total_paginas)) : 0 })),
                    tareasHoy: objetivos.filter(o => !o.hecho && o.fechaLimite && o.fechaLimite <= hoy),
                    preparacion: mapa.resumen.preparacion
                },
                objetivos, sugerencias,
                opciones: { areas: mapa.areas.map(a => ({ id: a.id, nombre: a.nombre, nivel: a.nivel })) }
            }
        })
    } catch (error) {
        console.error('❌ plan/get:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// PATCH /simulador/entrenador/plan/metas  { carrera, fechaExamen?, preguntasSemana?, minutosLecturaSemana? }
const actualizarMetas = async (req, res) => {
    try {
        const { carrera } = req.body
        if (!CARRERAS.includes(carrera)) return res.status(400).json({ success: false, message: 'carrera inválida' })
        const datos = (await pool.query('SELECT datos FROM sim_usuario_stats WHERE usuario_id = $1', [req.user.id])).rows[0]?.datos || {}
        const actual = metasDe(datos, carrera)
        const nuevas = {
            fechaExamen: req.body.fechaExamen === undefined ? actual.fechaExamen : (/^\d{4}-\d{2}-\d{2}$/.test(req.body.fechaExamen || '') ? req.body.fechaExamen : null),
            preguntasSemana: req.body.preguntasSemana === undefined ? actual.preguntasSemana : clampInt(req.body.preguntasSemana, 10, 2000, 100),
            minutosLecturaSemana: req.body.minutosLecturaSemana === undefined ? actual.minutosLecturaSemana : clampInt(req.body.minutosLecturaSemana, 0, 3000, 120)
        }
        const plan = { ...(datos.plan || {}), [carrera]: nuevas }
        await pool.query(
            `INSERT INTO sim_usuario_stats (usuario_id, datos) VALUES ($1, $2)
             ON CONFLICT (usuario_id) DO UPDATE SET datos = sim_usuario_stats.datos || $2`,
            [req.user.id, JSON.stringify({ plan })]
        )
        res.json({ success: true, data: { metas: nuevas } })
    } catch (error) {
        console.error('❌ plan/metas:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

const validarObjetivo = (b) => {
    if (!TIPOS.includes(b.tipo)) return 'tipo inválido'
    if (!b.titulo?.trim()) return 'titulo es requerido'
    if (['area', 'material', 'clase'].includes(b.tipo) && !b.refId) return 'refId es requerido para este tipo'
    if (b.tipo === 'preguntas' && !clampInt(b.metaValor, 1, 5000, null)) return 'metaValor es requerido para el tipo preguntas'
    if (b.fechaLimite && !/^\d{4}-\d{2}-\d{2}$/.test(b.fechaLimite)) return 'fechaLimite inválida'
    return null
}

// POST /simulador/entrenador/plan/objetivos  { carrera, tipo, refId?, titulo, descripcion?, metaValor?, fechaLimite?, origen? }
const crearObjetivo = async (req, res) => {
    try {
        const b = req.body
        if (!CARRERAS.includes(b.carrera)) return res.status(400).json({ success: false, message: 'carrera inválida' })
        const err = validarObjetivo(b)
        if (err) return res.status(400).json({ success: false, message: err })
        // Si ya hay un objetivo pendiente sobre la misma área/clase/material, no se duplica: se devuelve el existente
        if (['area', 'clase', 'material'].includes(b.tipo)) {
            const ya = await pool.query(
                'SELECT * FROM plan_objetivos WHERE usuario_id = $1 AND carrera = $2 AND tipo = $3 AND ref_id = $4 AND hecho = false LIMIT 1',
                [req.user.id, b.carrera, b.tipo, String(b.refId)]
            )
            if (ya.rows[0]) return res.json({ success: true, data: { objetivo: { ...formatObjetivo(ya.rows[0]), progreso: 0 }, yaExistia: true } })
        }
        const r = await pool.query(
            `INSERT INTO plan_objetivos (usuario_id, carrera, tipo, ref_id, titulo, descripcion, meta_valor, fecha_limite, origen)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
            [req.user.id, b.carrera, b.tipo, b.refId ? String(b.refId) : null, b.titulo.trim().slice(0, 200), b.descripcion?.trim().slice(0, 1000) || null,
             b.tipo === 'preguntas' ? clampInt(b.metaValor, 1, 5000, null) : null, b.fechaLimite || null, b.origen === 'sugerido' ? 'sugerido' : 'manual']
        )
        res.status(201).json({ success: true, data: { objetivo: { ...formatObjetivo(r.rows[0]), progreso: 0 } } })
    } catch (error) {
        console.error('❌ plan/crearObjetivo:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// POST /simulador/entrenador/plan/generar  { carrera }  → crea las sugerencias actuales como objetivos
const generarPlan = async (req, res) => {
    try {
        const { carrera } = req.body
        if (!CARRERAS.includes(carrera)) return res.status(400).json({ success: false, message: 'carrera inválida' })
        const userId = req.user.id
        const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)
        const [mapa, objR] = await Promise.all([
            entrenador.calcularMapa(userId, carrera, cursos),
            pool.query('SELECT * FROM plan_objetivos WHERE usuario_id = $1 AND carrera = $2', [userId, carrera])
        ])
        const sugerencias = await sugerir(userId, carrera, cursos, mapa, objR.rows)
        if (!sugerencias.length) return res.json({ success: true, data: { creados: 0 } })
        const limite = new Date(); limite.setDate(limite.getDate() + 14)
        const fechaLimite = limite.toISOString().slice(0, 10)
        const r = await pool.query(
            `INSERT INTO plan_objetivos (usuario_id, carrera, tipo, ref_id, titulo, descripcion, meta_valor, fecha_limite, origen, orden)
             SELECT $1, $2, t.tipo, t.ref_id, t.titulo, t.descripcion, t.meta_valor, $3::date, 'sugerido', t.orden
             FROM unnest($4::text[], $5::text[], $6::text[], $7::text[], $8::int[], $9::int[]) AS t(tipo, ref_id, titulo, descripcion, meta_valor, orden)
             RETURNING id`,
            [userId, carrera, fechaLimite, sugerencias.map(s => s.tipo), sugerencias.map(s => s.refId || null), sugerencias.map(s => s.titulo),
             sugerencias.map(s => s.descripcion || null), sugerencias.map(s => s.metaValor || null), sugerencias.map((_, i) => i)]
        )
        res.status(201).json({ success: true, data: { creados: r.rows.length } })
    } catch (error) {
        console.error('❌ plan/generar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// PATCH /simulador/entrenador/plan/objetivos/:id  { hecho?, titulo?, descripcion?, fechaLimite?, metaValor?, orden? }
const actualizarObjetivo = async (req, res) => {
    try {
        const b = req.body
        const sets = []
        const vals = []
        const add = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`) }
        if (b.hecho !== undefined) { add('hecho', !!b.hecho); add('hecho_en', b.hecho ? new Date() : null) }
        if (b.titulo !== undefined) { if (!b.titulo.trim()) return res.status(400).json({ success: false, message: 'titulo vacío' }); add('titulo', b.titulo.trim().slice(0, 200)) }
        if (b.descripcion !== undefined) add('descripcion', b.descripcion?.trim().slice(0, 1000) || null)
        if (b.fechaLimite !== undefined) { if (b.fechaLimite && !/^\d{4}-\d{2}-\d{2}$/.test(b.fechaLimite)) return res.status(400).json({ success: false, message: 'fechaLimite inválida' }); add('fecha_limite', b.fechaLimite || null) }
        if (b.metaValor !== undefined) add('meta_valor', clampInt(b.metaValor, 1, 5000, null))
        if (b.orden !== undefined) add('orden', parseInt(b.orden) || 0)
        if (!sets.length) return res.status(400).json({ success: false, message: 'Nada que actualizar' })
        add('actualizado_en', new Date())
        vals.push(req.params.id, req.user.id)
        const r = await pool.query(`UPDATE plan_objetivos SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND usuario_id = $${vals.length} RETURNING *`, vals)
        if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'Objetivo no encontrado' })
        res.json({ success: true, data: { objetivo: formatObjetivo(r.rows[0]) } })
    } catch (error) {
        console.error('❌ plan/actualizarObjetivo:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// DELETE /simulador/entrenador/plan/objetivos/:id
const eliminarObjetivo = async (req, res) => {
    try {
        const r = await pool.query('DELETE FROM plan_objetivos WHERE id = $1 AND usuario_id = $2 RETURNING id', [req.params.id, req.user.id])
        if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'Objetivo no encontrado' })
        res.json({ success: true, data: { id: r.rows[0].id } })
    } catch (error) {
        console.error('❌ plan/eliminarObjetivo:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

module.exports = { getPlan, actualizarMetas, crearObjetivo, generarPlan, actualizarObjetivo, eliminarObjetivo }
