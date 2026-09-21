// controllers/entrenadorController.js
// Entrenador CACES: mapa de dominio por especialidad, refuerzo con clases/manuales del curso,
// sesión de hoy (repasos vencidos + área foco), diagnóstico inicial y entrenamiento por área.
// Reutiliza el motor de sesiones de simuladorController/simuladorHelpers.
const {
    pool, CARRERAS, CARRERA_LABEL, TZ, XP,
    getCursosHabilitados, clampInt, shuffle, getPreguntasSesion, formatSesion, getStats, crearSesionConPreguntas, opcionesSesion
} = require('./simuladorHelpers')

const META_DIARIA_DEFECTO = 20
const METAS = [10, 20, 30, 40]
const SEG_POR_PREGUNTA_CACES = 96
// 'AAAA-MM-DD' de hoy en Ecuador, sin viaje a la BD
const fechaHoy = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())

// =============================================
// Mapa de dominio por área
// =============================================
const nivelArea = (a) => {
    if (a.vistas < 8 || a.acierto === null) return 'sin_explorar'
    if (a.acierto < 60) return 'debil'
    if (a.acierto >= 80 && a.cobertura >= 40 && a.vencidas === 0) return 'dominada'
    return 'progreso'
}
const puntuacionArea = (a) => (a.acierto === null ? 0 : a.acierto) * Math.min(1, a.cobertura / 40)

// Enfoque del alumno (p. ej. "solo 2025"): la pregunta debe tener TODAS las etiquetas indicadas.
// Se inyecta como literal (solo enteros validados) para no mover los parámetros posicionales de cada consulta.
const etiquetasValidas = (ids) => (Array.isArray(ids) ? ids : String(ids || '').split(',')).map(Number).filter(Number.isInteger)
const filtroEtiquetas = (ids) => {
    const a = etiquetasValidas(ids)
    return a.length ? ` AND (SELECT COUNT(DISTINCT pe.etiqueta_id) FROM sim_pregunta_etiquetas pe WHERE pe.pregunta_id = q.id AND pe.etiqueta_id IN (${a.join(',')})) = ${a.length}` : ''
}

const calcularMapa = async (userId, carrera, cursos, etiquetaIds = []) => {
    const r = await pool.query(
        `WITH pool AS (
            SELECT DISTINCT q.id, q.area_id FROM sim_preguntas q
            JOIN sim_pregunta_origenes o ON o.pregunta_id = q.id
            WHERE q.activa AND q.carrera = $1 AND o.curso_id = ANY($2)${filtroEtiquetas(etiquetaIds)}
         ),
         prog AS (
            SELECT p.*, pool.area_id FROM sim_progreso p JOIN pool ON pool.id = p.pregunta_id WHERE p.usuario_id = $3
         ),
         recientes AS (
            SELECT q.area_id, sp.es_correcta,
                   ROW_NUMBER() OVER (PARTITION BY q.area_id ORDER BY sp.respondida_en DESC) AS rn
            FROM sim_sesion_preguntas sp
            JOIN sim_sesiones s ON s.id = sp.sesion_id
            JOIN sim_preguntas q ON q.id = sp.pregunta_id
            WHERE s.usuario_id = $3 AND s.carrera = $1 AND sp.opcion_id IS NOT NULL AND s.estado <> 'abandonada'
         ),
         rec AS (SELECT area_id, COUNT(*) AS n, AVG(es_correcta::int) AS acierto FROM recientes WHERE rn <= 20 GROUP BY area_id),
         recursos AS (
            SELECT area_id, COUNT(*) FILTER (WHERE tipo = 'clase') AS clases, COUNT(*) FILTER (WHERE tipo = 'material') AS materiales
            FROM sim_area_recursos WHERE activo GROUP BY area_id
         )
         SELECT a.id, a.nombre, a.slug, a.color, a.orden,
                (SELECT COUNT(*) FROM pool WHERE pool.area_id = a.id) AS total,
                (SELECT COUNT(*) FROM prog WHERE prog.area_id = a.id) AS vistas,
                (SELECT COUNT(*) FROM prog WHERE prog.area_id = a.id AND prog.racha >= 3) AS dominadas,
                (SELECT COUNT(*) FROM prog WHERE prog.area_id = a.id AND prog.proxima_revision <= (now() AT TIME ZONE $4)::date) AS vencidas,
                (SELECT COUNT(*) FROM prog WHERE prog.area_id = a.id AND prog.ultima_correcta = false) AS falladas,
                (SELECT COALESCE(SUM(prog.errores_concepto), 0) FROM prog WHERE prog.area_id = a.id) AS errores_concepto,
                rec.n AS recientes, rec.acierto AS acierto_reciente,
                COALESCE(rc.clases, 0) AS clases, COALESCE(rc.materiales, 0) AS materiales
         FROM sim_areas a
         LEFT JOIN rec ON rec.area_id = a.id
         LEFT JOIN recursos rc ON rc.area_id = a.id
         WHERE a.carrera = $1 AND a.activa
         ORDER BY a.orden, a.nombre`,
        [carrera, cursos, userId, TZ]
    )
    const areas = r.rows.map(row => {
        const total = parseInt(row.total)
        const vistas = parseInt(row.vistas)
        const a = {
            id: row.id, nombre: row.nombre, slug: row.slug, color: row.color,
            total, vistas,
            nuevas: total - vistas,
            dominadas: parseInt(row.dominadas),
            vencidas: parseInt(row.vencidas),
            falladas: parseInt(row.falladas),
            erroresConcepto: parseInt(row.errores_concepto),
            recientes: parseInt(row.recientes) || 0,
            acierto: row.acierto_reciente !== null ? Math.round(parseFloat(row.acierto_reciente) * 1000) / 10 : null,
            cobertura: total > 0 ? Math.round((1000 * vistas) / total) / 10 : 0,
            recursos: { clases: parseInt(row.clases), materiales: parseInt(row.materiales) }
        }
        a.aprendiendo = Math.max(0, a.vistas - a.dominadas)
        a.nivel = nivelArea(a)
        a.puntuacion = Math.round(puntuacionArea(a))
        return a
    }).filter(a => a.total > 0)

    const pesoTotal = areas.reduce((s, a) => s + a.total, 0)
    const preparacion = pesoTotal ? Math.round(areas.reduce((s, a) => s + a.total * a.puntuacion, 0) / pesoTotal) : 0
    const resumen = {
        preparacion,
        areas: areas.length,
        dominadas: areas.filter(a => a.nivel === 'dominada').length,
        debiles: areas.filter(a => a.nivel === 'debil').length,
        sinExplorar: areas.filter(a => a.nivel === 'sin_explorar').length,
        vencidas: areas.reduce((s, a) => s + a.vencidas, 0),
        erroresConcepto: areas.reduce((s, a) => s + a.erroresConcepto, 0),
        totalPreguntas: pesoTotal,
        vistas: areas.reduce((s, a) => s + a.vistas, 0)
    }
    return { areas, resumen }
}

// Respuestas de hoy (para la meta diaria) y datos del usuario
const actividadHoy = async (userId, carrera, client = pool) => {
    const r = await client.query(
        `SELECT COUNT(*) AS respondidas, COUNT(*) FILTER (WHERE sp.es_correcta) AS correctas,
                COALESCE(SUM(sp.tiempo_seg), 0) AS segundos
         FROM sim_sesion_preguntas sp JOIN sim_sesiones s ON s.id = sp.sesion_id
         WHERE s.usuario_id = $1 AND s.carrera = $2 AND sp.respondida_en IS NOT NULL
           AND (sp.respondida_en AT TIME ZONE $3)::date = (now() AT TIME ZONE $3)::date`,
        [userId, carrera, TZ]
    )
    return { respondidas: parseInt(r.rows[0].respondidas), correctas: parseInt(r.rows[0].correctas), segundos: parseInt(r.rows[0].segundos) }
}

const datosUsuario = async (client, userId) => {
    const r = await client.query('SELECT datos FROM sim_usuario_stats WHERE usuario_id = $1', [userId])
    return r.rows[0]?.datos || {}
}

// Refuerzo: clases y materiales del curso vinculados al área (solo de cursos habilitados).
// Incluye si el área / cada recurso ya está como objetivo pendiente en el plan de estudio (enPlan = id del objetivo).
const recursosArea = async (areaId, userId, cursos, { clases = 6, materiales = 4 } = {}) => {
    const [c, m, ar, pl] = await Promise.all([
        pool.query(
            `SELECT cl.id, cl.titulo, cl.duracion_minutos, m.titulo AS modulo, m.orden AS modulo_orden, cl.orden, c.id AS curso_id, c.titulo AS curso,
                    COALESCE(pc.completada, false) AS completada, COALESCE(pc."porcentajeVisto", 0) AS porcentaje_visto
             FROM sim_area_recursos r
             JOIN clases cl ON cl.id = r.ref_id
             JOIN modulos m ON m.id = cl.modulo_id
             JOIN cursos c ON c.id = m.curso_id AND c.activo
             LEFT JOIN progreso_clases pc ON pc.clase_id = cl.id AND pc.usuario_id = $2
             WHERE r.area_id = $1 AND r.tipo = 'clase' AND r.activo AND c.id = ANY($3)
             ORDER BY c.es_gratuito, m.orden, cl.orden
             LIMIT $4`,
            [areaId, userId, cursos, clases]
        ),
        pool.query(
            `SELECT mt.id, mt.titulo, mt.tipo_archivo, c.id AS curso_id, c.titulo AS curso,
                    l.ultima_pagina, l.total_paginas, l.pagina_maxima, l.completado
             FROM sim_area_recursos r
             JOIN materiales mt ON mt.id = r.ref_id
             JOIN cursos c ON c.id = mt.curso_id AND c.activo
             LEFT JOIN biblioteca_lecturas l ON l.material_id = mt.id AND l.usuario_id = $2
             WHERE r.area_id = $1 AND r.tipo = 'material' AND r.activo AND c.id = ANY($3)
             ORDER BY (mt.titulo ILIKE 'MANUAL%') DESC, (mt.titulo ILIKE '%RESUMEN%') DESC, mt.titulo
             LIMIT $4`,
            [areaId, userId, cursos, materiales]
        ),
        pool.query('SELECT nombre FROM sim_areas WHERE id = $1', [areaId]),
        pool.query(
            `SELECT id, tipo, ref_id FROM plan_objetivos
             WHERE usuario_id = $1 AND hecho = false AND ((tipo = 'area' AND ref_id = $2) OR tipo IN ('clase', 'material'))`,
            [userId, String(areaId)]
        )
    ])
    const enPlan = (tipo, refId) => pl.rows.find(o => o.tipo === tipo && o.ref_id === String(refId))?.id || null
    return {
        areaId, areaNombre: ar.rows[0]?.nombre || null, enPlan: enPlan('area', areaId),
        clases: c.rows.map(x => ({
            id: x.id, titulo: x.titulo, modulo: x.modulo, cursoId: x.curso_id, curso: x.curso,
            duracionMin: x.duracion_minutos || null, completada: x.completada, porcentajeVisto: parseInt(x.porcentaje_visto) || 0,
            url: `/estudiar/${x.curso_id}?clase=${x.id}`, enPlan: enPlan('clase', x.id)
        })),
        materiales: m.rows.map(x => ({
            id: x.id, titulo: x.titulo, tipoArchivo: x.tipo_archivo, cursoId: x.curso_id, curso: x.curso,
            lectura: x.ultima_pagina ? { ultimaPagina: x.ultima_pagina, totalPaginas: x.total_paginas, porcentaje: x.total_paginas ? Math.min(100, Math.round((100 * x.pagina_maxima) / x.total_paginas)) : 0, completado: x.completado } : null,
            url: `/biblioteca/leer/${x.id}`, enPlan: enPlan('material', x.id)
        }))
    }
}

// =============================================
// GET /simulador/entrenador/mapa?carrera=
// =============================================
const getMapa = async (req, res) => {
    try {
        const { carrera } = req.query
        if (!CARRERAS.includes(carrera)) return res.status(400).json({ success: false, message: 'carrera inválida' })
        const userId = req.user.id
        const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)
        const [mapa, stats, hoy, datos, enCurso, ultimas] = await Promise.all([
            calcularMapa(userId, carrera, cursos, req.query.etiquetas),
            getStats(pool, userId),
            actividadHoy(userId, carrera),
            datosUsuario(pool, userId),
            pool.query(`SELECT * FROM sim_sesiones WHERE usuario_id = $1 AND carrera = $2 AND estado = 'en_curso' ORDER BY iniciada_en DESC LIMIT 1`, [userId, carrera]),
            pool.query(`SELECT id, origen, modo, puntaje, total_preguntas, finalizada_en, config FROM sim_sesiones WHERE usuario_id = $1 AND carrera = $2 AND estado = 'finalizada' ORDER BY finalizada_en DESC LIMIT 5`, [userId, carrera])
        ])
        const metaDiaria = datos.metaDiaria || META_DIARIA_DEFECTO
        const diagnostico = datos.diagnostico?.[carrera] || null

        // Área foco: la de menor puntuación con preguntas nuevas (las sin explorar grandes primero)
        const candidatas = mapa.areas.filter(a => a.nuevas >= 5 || a.vencidas > 0 || a.falladas > 0)
        const foco = candidatas.sort((a, b) => a.puntuacion - b.puntuacion || b.total - a.total)[0] || null

        res.json({
            success: true,
            data: {
                carrera, carreraLabel: CARRERA_LABEL[carrera],
                stats,
                hoy: { ...hoy, meta: metaDiaria, metas: METAS, cumplida: hoy.respondidas >= metaDiaria },
                diagnostico,
                resumen: mapa.resumen,
                areas: mapa.areas,
                foco: foco ? { id: foco.id, nombre: foco.nombre, nivel: foco.nivel, acierto: foco.acierto, nuevas: foco.nuevas, vencidas: foco.vencidas } : null,
                sesionEnCurso: enCurso.rows[0] ? formatSesion(enCurso.rows[0]) : null,
                ultimasSesiones: ultimas.rows.map(s => ({ id: s.id, origen: s.origen, modo: s.modo, puntaje: s.puntaje !== null ? parseFloat(s.puntaje) : null, totalPreguntas: s.total_preguntas, fecha: s.finalizada_en, config: s.config }))
            }
        })
    } catch (error) {
        console.error('❌ entrenador/mapa:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// GET /simulador/entrenador/areas/:id?carrera=
// =============================================
const getArea = async (req, res) => {
    try {
        const { carrera } = req.query
        const areaId = parseInt(req.params.id)
        if (!CARRERAS.includes(carrera) || !areaId) return res.status(400).json({ success: false, message: 'parámetros inválidos' })
        const userId = req.user.id
        const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)
        const mapa = await calcularMapa(userId, carrera, cursos)
        const area = mapa.areas.find(a => a.id === areaId)
        if (!area) return res.status(404).json({ success: false, message: 'Área no encontrada' })

        const [recursos, historial, conceptos] = await Promise.all([
            recursosArea(areaId, userId, cursos, { clases: 12, materiales: 8 }),
            pool.query(
                `SELECT s.id, s.origen, s.modo, s.finalizada_en, COUNT(*) AS n, COUNT(*) FILTER (WHERE sp.es_correcta) AS correctas
                 FROM sim_sesion_preguntas sp JOIN sim_sesiones s ON s.id = sp.sesion_id JOIN sim_preguntas q ON q.id = sp.pregunta_id
                 WHERE s.usuario_id = $1 AND s.estado = 'finalizada' AND q.area_id = $2 AND sp.opcion_id IS NOT NULL
                 GROUP BY s.id ORDER BY s.finalizada_en DESC LIMIT 8`,
                [userId, areaId]
            ),
            pool.query(
                `SELECT q.id, q.enunciado, p.errores_concepto, p.lapsos, p.proxima_revision, p.ultima_correcta
                 FROM sim_progreso p JOIN sim_preguntas q ON q.id = p.pregunta_id
                 WHERE p.usuario_id = $1 AND q.area_id = $2 AND (p.errores_concepto > 0 OR p.ultima_correcta = false)
                 ORDER BY p.errores_concepto DESC, p.lapsos DESC, p.ultima_vez DESC LIMIT 6`,
                [userId, areaId]
            )
        ])
        res.json({
            success: true,
            data: {
                area,
                recursos,
                historial: historial.rows.map(h => ({ sesionId: h.id, origen: h.origen, modo: h.modo, fecha: h.finalizada_en, n: parseInt(h.n), correctas: parseInt(h.correctas) })),
                porRepasar: conceptos.rows.map(c => ({ preguntaId: c.id, enunciado: c.enunciado.slice(0, 160), erroresConcepto: c.errores_concepto, lapsos: c.lapsos, proximaRevision: c.proxima_revision, ultimaCorrecta: c.ultima_correcta }))
            }
        })
    } catch (error) {
        console.error('❌ entrenador/area:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// Selección de preguntas
// =============================================
const poolSql = (etiquetaIds = []) => `
    WITH pool AS (
        SELECT DISTINCT q.id, q.area_id, COALESCE(q.dificultad, 2) AS dificultad FROM sim_preguntas q
        JOIN sim_pregunta_origenes o ON o.pregunta_id = q.id
        WHERE q.activa AND q.carrera = $1 AND o.curso_id = ANY($2)${filtroEtiquetas(etiquetaIds)}
    )`

const seleccionar = async (client, sql, params, etiquetaIds = []) => (await client.query(poolSql(etiquetaIds) + sql, params)).rows.map(r => r.id)

// N preguntas por área en UNA consulta (antes: una consulta por área, 15-25 viajes). cuotas = [{ id, n }]
// Prioriza las no vistas y luego el criterio dado (dificultad media para diagnóstico, azar para examen).
const seleccionarPorCuotas = async (carrera, cursos, userId, cuotas, criterio, etiquetaIds = []) => {
    const r = await pool.query(poolSql(etiquetaIds) + `,
        cuotas AS (SELECT * FROM unnest($4::int[], $5::int[]) AS c(area_id, n)),
        ranked AS (
            SELECT pool.id, pool.area_id,
                   ROW_NUMBER() OVER (PARTITION BY pool.area_id ORDER BY (p.pregunta_id IS NULL) DESC, ${criterio}) AS rn
            FROM pool
            JOIN cuotas c ON c.area_id = pool.area_id
            LEFT JOIN sim_progreso p ON p.pregunta_id = pool.id AND p.usuario_id = $3
        )
        SELECT r.id FROM ranked r JOIN cuotas c ON c.area_id = r.area_id WHERE r.rn <= c.n`,
        [carrera, cursos, userId, cuotas.map(c => c.id), cuotas.map(c => c.n)])
    return r.rows.map(x => x.id)
}

// =============================================
// POST /simulador/entrenador/hoy  { carrera, meta? }
// =============================================
const iniciarHoy = async (req, res) => {
    let client = null
    try {
        const { carrera } = req.body
        if (!CARRERAS.includes(carrera)) return res.status(400).json({ success: false, message: 'carrera inválida' })
        const userId = req.user.id
        const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)
        if (cursos.length === 0) return res.status(403).json({ success: false, message: 'No tienes cursos habilitados' })

        const datos = await datosUsuario(pool, userId)
        let meta = clampInt(req.body.meta, 5, 60, datos.metaDiaria || META_DIARIA_DEFECTO)
        if (req.body.meta && METAS.includes(meta) && meta !== datos.metaDiaria) {
            await pool.query(
                `INSERT INTO sim_usuario_stats (usuario_id, datos) VALUES ($1, $2)
                 ON CONFLICT (usuario_id) DO UPDATE SET datos = sim_usuario_stats.datos || $2`,
                [userId, JSON.stringify({ metaDiaria: meta })]
            )
        }
        const hoy = await actividadHoy(userId, carrera)
        const pendiente = Math.max(10, Math.min(40, meta - hoy.respondidas > 0 ? meta - hoy.respondidas : Math.round(meta / 2)))
        const enfoque = etiquetasValidas(req.body.etiquetaIds)

        const mapa = await calcularMapa(userId, carrera, cursos, enfoque)
        const candidatas = mapa.areas.filter(a => a.nuevas >= 5)
        const foco = candidatas.sort((a, b) => a.puntuacion - b.puntuacion || b.total - a.total)[0] || null

        const nRepasos = Math.ceil(pendiente * 0.4)
        const repasos = await seleccionar(pool,
            `SELECT p.pregunta_id AS id FROM sim_progreso p JOIN pool ON pool.id = p.pregunta_id
             WHERE p.usuario_id = $3 AND p.proxima_revision <= (now() AT TIME ZONE $4)::date
             ORDER BY p.errores_concepto DESC, p.proxima_revision ASC, random() LIMIT $5`,
            [carrera, cursos, userId, TZ, nRepasos], enfoque)

        const restante = pendiente - repasos.length
        const nFoco = foco ? Math.ceil(restante * 0.6) : 0
        const nuevasFoco = foco ? await seleccionar(pool,
            `SELECT pool.id FROM pool LEFT JOIN sim_progreso p ON p.pregunta_id = pool.id AND p.usuario_id = $3
             WHERE p.pregunta_id IS NULL AND pool.area_id = $4 ORDER BY pool.dificultad, random() LIMIT $5`,
            [carrera, cursos, userId, foco.id, nFoco], enfoque) : []

        const usadas = [...repasos, ...nuevasFoco]
        const nOtras = pendiente - usadas.length
        const otras = nOtras > 0 ? await seleccionar(pool,
            `SELECT pool.id FROM pool LEFT JOIN sim_progreso p ON p.pregunta_id = pool.id AND p.usuario_id = $3
             WHERE NOT (pool.id = ANY($4))
             ORDER BY -ln(random()) / (1 + CASE WHEN p.pregunta_id IS NULL THEN 2 ELSE 0 END + CASE WHEN p.ultima_correcta = false THEN 2 ELSE 0 END)
             LIMIT $5`,
            [carrera, cursos, userId, usadas, nOtras], enfoque) : []

        const preguntaIds = [...repasos, ...shuffle([...nuevasFoco, ...otras])]
        if (preguntaIds.length === 0) return res.status(404).json({ success: false, message: 'No hay preguntas disponibles para hoy' })
        const opciones = opcionesSesion(req.body, preguntaIds.length)

        client = await pool.connect()   // se toma la conexión solo para la transacción (las lecturas van por el pool)
        await client.query('BEGIN')
        const sesion = await crearSesionConPreguntas(client, {
            userId, carrera, modo: req.body.modo === 'examen' ? 'examen' : 'practica', origen: 'hoy', preguntaIds, tiempoLimiteSeg: opciones.tiempoLimiteSeg,
            config: {
                ...opciones.config, meta, composicion: { repasos: repasos.length, nuevasFoco: nuevasFoco.length, otras: otras.length },
                areaFocoId: foco?.id || null, areaFocoNombre: foco?.nombre || null, titulo: 'Tu sesión de hoy', etiquetaIds: enfoque
            }
        })
        await client.query('COMMIT')
        const preguntas = await getPreguntasSesion(pool, sesion, false)
        console.log(`🎯 Sesión de hoy ${sesion.id}: ${repasos.length} repasos + ${nuevasFoco.length} ${foco?.nombre || ''} + ${otras.length} otras`)
        res.status(201).json({ success: true, data: { sesion: formatSesion(sesion), preguntas } })
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {})
        console.error('❌ entrenador/hoy:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    } finally {
        if (client) client.release()
    }
}

// =============================================
// POST /simulador/entrenador/diagnostico  { carrera }  → examen corto que cubre todas las áreas
// =============================================
const iniciarDiagnostico = async (req, res) => {
    let client = null
    try {
        const { carrera } = req.body
        if (!CARRERAS.includes(carrera)) return res.status(400).json({ success: false, message: 'carrera inválida' })
        const userId = req.user.id
        const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)
        if (cursos.length === 0) return res.status(403).json({ success: false, message: 'No tienes cursos habilitados' })

        const mapa = await calcularMapa(userId, carrera, cursos)
        const areas = mapa.areas.filter(a => a.slug !== 'otro')
        // 2 preguntas por área, 3 en las grandes; máx. 40
        let presupuesto = 40
        const cuotas = areas.map(a => ({ id: a.id, n: a.total >= 100 ? 3 : 2 }))
        while (cuotas.reduce((s, c) => s + c.n, 0) > presupuesto) {
            const mayor = cuotas.filter(c => c.n > 1).sort((x, y) => y.n - x.n)[0]
            if (!mayor) break
            mayor.n--
        }
        const ids = await seleccionarPorCuotas(carrera, cursos, userId, cuotas, 'ABS(pool.dificultad - 2), random()')
        if (ids.length === 0) return res.status(404).json({ success: false, message: 'No hay preguntas disponibles' })
        const preguntaIds = shuffle(ids)

        client = await pool.connect()   // se toma la conexión solo para la transacción (las lecturas van por el pool)
        await client.query('BEGIN')
        const sesion = await crearSesionConPreguntas(client, {
            userId, carrera, modo: 'examen', origen: 'diagnostico', preguntaIds,
            tiempoLimiteSeg: preguntaIds.length * SEG_POR_PREGUNTA_CACES,
            config: { titulo: 'Diagnóstico inicial', areas: cuotas.length }
        })
        await client.query('COMMIT')
        const preguntas = await getPreguntasSesion(pool, sesion, false)
        res.status(201).json({ success: true, data: { sesion: formatSesion(sesion), preguntas } })
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {})
        console.error('❌ entrenador/diagnostico:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    } finally {
        if (client) client.release()
    }
}

// =============================================
// POST /simulador/entrenador/areas/:id/entrenar  { carrera, numPreguntas? }
// =============================================
const entrenarArea = async (req, res) => {
    let client = null
    try {
        const { carrera } = req.body
        const areaId = parseInt(req.params.id)
        const n = clampInt(req.body.numPreguntas, 5, 50, 15)
        const modo = req.body.modo === 'examen' ? 'examen' : 'practica'
        if (!CARRERAS.includes(carrera) || !areaId) return res.status(400).json({ success: false, message: 'parámetros inválidos' })
        const userId = req.user.id
        const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)
        const area = (await pool.query('SELECT id, nombre FROM sim_areas WHERE id = $1 AND carrera = $2 AND activa', [areaId, carrera])).rows[0]
        if (!area) return res.status(404).json({ success: false, message: 'Área no encontrada' })
        const opciones = opcionesSesion(req.body, n)
        const enfoque = etiquetasValidas(req.body.etiquetaIds)

        // Prioridad: vencidas y falladas → nuevas (fáciles primero) → resto
        const ids = await seleccionar(pool,
            `SELECT pool.id FROM pool LEFT JOIN sim_progreso p ON p.pregunta_id = pool.id AND p.usuario_id = $3
             WHERE pool.area_id = $4 AND ($7::int IS NULL OR pool.dificultad = $7::int) AND (NOT $8::boolean OR p.pregunta_id IS NULL)
             ORDER BY CASE WHEN p.proxima_revision <= (now() AT TIME ZONE $6)::date OR p.ultima_correcta = false THEN 0
                           WHEN p.pregunta_id IS NULL THEN 1 ELSE 2 END,
                      p.errores_concepto DESC NULLS LAST, pool.dificultad, random()
             LIMIT $5`,
            [carrera, cursos, userId, areaId, n, TZ, opciones.dificultad, !!req.body.soloNoVistas], enfoque)
        if (ids.length === 0) return res.status(404).json({ success: false, message: enfoque.length ? 'Esta área no tiene preguntas con el enfoque elegido (prueba con "Todo el banco")' : 'Esta área no tiene preguntas disponibles' })

        client = await pool.connect()   // se toma la conexión solo para la transacción (las lecturas van por el pool)
        await client.query('BEGIN')
        const sesion = await crearSesionConPreguntas(client, {
            userId, carrera, modo, origen: 'entrenar_area', preguntaIds: ids, tiempoLimiteSeg: opciones.tiempoLimiteSeg,
            config: { ...opciones.config, areaId: area.id, areaNombre: area.nombre, titulo: `Entrenar ${area.nombre}`, etiquetaIds: enfoque }
        })
        await client.query('COMMIT')
        const preguntas = await getPreguntasSesion(pool, sesion, false)
        res.status(201).json({ success: true, data: { sesion: formatSesion(sesion), preguntas } })
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {})
        console.error('❌ entrenador/entrenarArea:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    } finally {
        if (client) client.release()
    }
}

// =============================================
// POST /simulador/entrenador/examen-real  { carrera, numPreguntas?, tiempoPorPreguntaSeg? }
// Examen completo con la distribución por especialidades del banco (proxy del peso real del CACES)
// =============================================
const iniciarExamenReal = async (req, res) => {
    let client = null
    try {
        const { carrera } = req.body
        if (!CARRERAS.includes(carrera)) return res.status(400).json({ success: false, message: 'carrera inválida' })
        const userId = req.user.id
        const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)
        if (cursos.length === 0) return res.status(403).json({ success: false, message: 'No tienes cursos habilitados' })
        const n = clampInt(req.body.numPreguntas, 20, 150, 100)
        const tPreg = clampInt(req.body.tiempoPorPreguntaSeg, 30, 300, SEG_POR_PREGUNTA_CACES)
        const enfoque = etiquetasValidas(req.body.etiquetaIds)

        const mapa = await calcularMapa(userId, carrera, cursos, enfoque)
        const areas = mapa.areas.filter(a => a.slug !== 'otro' && a.total > 0)
        const pesoTotal = areas.reduce((s, a) => s + a.total, 0)
        // Reparto proporcional (mínimo 1 por área) ajustado al total pedido
        const cuotas = areas.map(a => ({ id: a.id, n: Math.max(1, Math.round((n * a.total) / pesoTotal)), total: a.total }))
        let suma = cuotas.reduce((s, c) => s + c.n, 0)
        while (suma !== n) {
            const dir = suma > n ? -1 : 1
            const c = cuotas.filter(x => dir > 0 ? x.n < x.total : x.n > 1).sort((x, y) => dir > 0 ? (y.total / y.n) - (x.total / x.n) : (x.total / x.n) - (y.total / y.n))[0]
            if (!c) break
            c.n += dir; suma += dir
        }
        const ids = await seleccionarPorCuotas(carrera, cursos, userId, cuotas, 'random()', enfoque)
        if (ids.length === 0) return res.status(404).json({ success: false, message: 'No hay preguntas disponibles' })
        const preguntaIds = shuffle(ids)

        client = await pool.connect()   // se toma la conexión solo para la transacción (las lecturas van por el pool)
        await client.query('BEGIN')
        const sesion = await crearSesionConPreguntas(client, {
            userId, carrera, modo: 'examen', origen: 'examen_real', preguntaIds,
            tiempoLimiteSeg: preguntaIds.length * tPreg,
            config: { reto: 'examen_real', tiempoPorPreguntaSeg: null, tiempoLimiteMin: Math.round((preguntaIds.length * tPreg) / 60), muerteSubita: false, dificultad: 'mixta', mostrarEstadisticas: false, titulo: 'Examen CACES completo', areas: cuotas.length, etiquetaIds: enfoque }
        })
        await client.query('COMMIT')
        const preguntas = await getPreguntasSesion(pool, sesion, false)
        res.status(201).json({ success: true, data: { sesion: formatSesion(sesion), preguntas } })
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {})
        console.error('❌ entrenador/examenReal:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    } finally {
        if (client) client.release()
    }
}

// =============================================
// Hook al finalizar una sesión del entrenador (llamado desde simuladorController.finalizar)
// =============================================
const aplicarResultadoEntrenador = async (client, userId, sesion, { correctas, total, puntaje }) => {
    const bonus = []
    const hoyStr = fechaHoy()
    const datos = await datosUsuario(client, userId)
    const patch = {}

    if (sesion.origen === 'hoy') {
        bonus.push({ motivo: 'Sesión del día completada', xp: XP.sesionDia })
        const hoy = await actividadHoy(userId, sesion.carrera, client)
        const meta = datos.metaDiaria || META_DIARIA_DEFECTO
        if (hoy.respondidas >= meta && datos.metaCumplidaDia !== hoyStr) {
            bonus.push({ motivo: 'Meta diaria cumplida', xp: XP.metaDiaria })
            patch.metaCumplidaDia = hoyStr
        }
    }
    if (sesion.origen === 'diagnostico') {
        bonus.push({ motivo: 'Diagnóstico completado', xp: XP.diagnostico })
        patch.diagnostico = { ...(datos.diagnostico || {}), [sesion.carrera]: { fecha: new Date().toISOString(), puntaje, sesionId: sesion.id } }
    }
    if (sesion.origen === 'examen_real') {
        bonus.push({ motivo: 'Examen completo terminado', xp: XP.examenReal })
        patch.ultimoExamenReal = { ...(datos.ultimoExamenReal || {}), [sesion.carrera]: { fecha: new Date().toISOString(), puntaje, sesionId: sesion.id } }
    }
    if (sesion.origen === 'entrenar_area') {
        bonus.push({ motivo: 'Entrenamiento de área', xp: XP.entrenamientoArea })
        if (correctas === total) bonus.push({ motivo: 'Entrenamiento perfecto', xp: XP.leccionPerfecta })
    }
    if (Object.keys(patch).length) {
        await client.query(
            `INSERT INTO sim_usuario_stats (usuario_id, datos) VALUES ($1, $2)
             ON CONFLICT (usuario_id) DO UPDATE SET datos = sim_usuario_stats.datos || $2`,
            [userId, JSON.stringify(patch)]
        )
    }
    return { tipo: sesion.origen, bonus }
}

// =============================================
// PATCH /simulador/entrenador/meta  { meta }
// =============================================
const actualizarMeta = async (req, res) => {
    try {
        const meta = parseInt(req.body.meta)
        if (!METAS.includes(meta)) return res.status(400).json({ success: false, message: `meta debe ser una de ${METAS.join(', ')}` })
        await pool.query(
            `INSERT INTO sim_usuario_stats (usuario_id, datos) VALUES ($1, $2)
             ON CONFLICT (usuario_id) DO UPDATE SET datos = sim_usuario_stats.datos || $2`,
            [req.user.id, JSON.stringify({ metaDiaria: meta })]
        )
        res.json({ success: true, data: { meta } })
    } catch (error) {
        console.error('❌ entrenador/meta:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// ADMIN: vínculos área ↔ recursos
// =============================================
const adminRecursos = async (req, res) => {
    try {
        const areaId = parseInt(req.params.id)
        const r = await pool.query(
            `SELECT r.tipo, r.ref_id, r.origen, r.activo,
                    COALESCE(cl.titulo, mt.titulo) AS titulo, m.titulo AS modulo, c.titulo AS curso
             FROM sim_area_recursos r
             LEFT JOIN clases cl ON cl.id = r.ref_id AND r.tipo = 'clase'
             LEFT JOIN modulos m ON m.id = cl.modulo_id
             LEFT JOIN materiales mt ON mt.id = r.ref_id AND r.tipo = 'material'
             LEFT JOIN cursos c ON c.id = COALESCE(m.curso_id, mt.curso_id)
             WHERE r.area_id = $1 ORDER BY r.tipo, c.titulo, m.orden, cl.orden, mt.titulo`,
            [areaId]
        )
        res.json({ success: true, data: { recursos: r.rows } })
    } catch (error) {
        console.error('❌ entrenador/adminRecursos:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// POST /simulador/entrenador/admin/areas/:id/recursos { tipo, refId, activo }
const adminGuardarRecurso = async (req, res) => {
    try {
        const areaId = parseInt(req.params.id)
        const { tipo, refId, activo = true } = req.body
        if (!['clase', 'material'].includes(tipo) || !refId) return res.status(400).json({ success: false, message: 'tipo y refId son requeridos' })
        const r = await pool.query(
            `INSERT INTO sim_area_recursos (area_id, tipo, ref_id, origen, activo) VALUES ($1, $2, $3, 'manual', $4)
             ON CONFLICT (area_id, tipo, ref_id) DO UPDATE SET activo = EXCLUDED.activo, origen = CASE WHEN EXCLUDED.activo THEN 'manual' ELSE sim_area_recursos.origen END
             RETURNING *`,
            [areaId, tipo, refId, !!activo]
        )
        res.json({ success: true, data: { recurso: r.rows[0] } })
    } catch (error) {
        console.error('❌ entrenador/adminGuardarRecurso:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

module.exports = {
    getMapa, getArea, iniciarHoy, iniciarDiagnostico, entrenarArea, iniciarExamenReal, actualizarMeta,
    aplicarResultadoEntrenador, recursosArea, calcularMapa, adminRecursos, adminGuardarRecurso
}
