// controllers/simuladorController.js
// Módulo "Simulador Interactivo": banco de preguntas, sesiones con estado en servidor
// y progreso por estudiante. Independiente del módulo legacy de simulacros.
const {
    pool, CARRERAS, CARRERA_LABEL, GRACIA_TIEMPO_SEG, XP, CONFIANZAS, TZ,
    getCursosHabilitados, clampInt, estadoArea, opcionesSesion, loadSesion, tiempoAgotado,
    getPreguntasSesion, formatSesion, registrarProgreso, registrarActividad, getStats, construirResultado,
    crearSesionConPreguntas, calcularSRS, paramsProgreso
} = require('./simuladorHelpers')
const ruta = require('./simuladorRutaController')
const entrenador = require('./entrenadorController')
const ORIGENES_ENTRENADOR = ['hoy', 'diagnostico', 'entrenar_area', 'examen_real']

const MODOS = ['practica', 'examen']
const ORIGENES = ['area', 'aleatorio', 'errores', 'adaptativo', 'simulacro']
const MAX_PREGUNTAS = 100

// =============================================
// GET /simulador/carreras — carreras disponibles para el usuario
// =============================================
const getCarreras = async (req, res) => {
    try {
        const cursos = await getCursosHabilitados(req.user.id, req.user.tipo_usuario)
        if (cursos.length === 0) {
            return res.json({ success: true, data: { carreras: [] } })
        }

        const r = await pool.query(
            `SELECT cc.carrera,
                    COUNT(DISTINCT o.pregunta_id) AS total_preguntas,
                    COUNT(DISTINCT cc.curso_id) AS cursos,
                    json_agg(DISTINCT jsonb_build_object('id', c.id, 'titulo', c.titulo, 'es_gratuito', c.es_gratuito)) AS cursos_detalle
             FROM sim_cursos_carrera cc
             JOIN cursos c ON c.id = cc.curso_id
             LEFT JOIN sim_pregunta_origenes o ON o.curso_id = cc.curso_id
             WHERE cc.curso_id = ANY($1)
             GROUP BY cc.carrera
             ORDER BY total_preguntas DESC`,
            [cursos]
        )

        // Progreso resumido por carrera
        const prog = await pool.query(
            `SELECT q.carrera,
                    COUNT(*) AS vistas,
                    COUNT(*) FILTER (WHERE p.ultima_correcta = false) AS errores_pendientes,
                    ROUND(100.0 * SUM(p.veces_correcta) / NULLIF(SUM(p.veces_vista), 0), 1) AS acierto
             FROM sim_progreso p JOIN sim_preguntas q ON q.id = p.pregunta_id
             WHERE p.usuario_id = $1 GROUP BY q.carrera`,
            [req.user.id]
        )
        const progMap = new Map(prog.rows.map(x => [x.carrera, x]))

        const carreras = r.rows
            .filter(row => parseInt(row.total_preguntas) > 0)
            .map(row => {
                const p = progMap.get(row.carrera)
                return {
                    carrera: row.carrera,
                    label: CARRERA_LABEL[row.carrera],
                    totalPreguntas: parseInt(row.total_preguntas),
                    cursos: row.cursos_detalle,
                    progreso: {
                        vistas: p ? parseInt(p.vistas) : 0,
                        erroresPendientes: p ? parseInt(p.errores_pendientes) : 0,
                        acierto: p && p.acierto !== null ? parseFloat(p.acierto) : null
                    }
                }
            })

        res.json({ success: true, data: { carreras } })
    } catch (error) {
        console.error('❌ simulador/carreras:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// GET /simulador/areas?carrera=  — áreas con stats del usuario
// =============================================
const calcularAreas = async (userId, carrera, cursos) => {
        const r = await pool.query(
            `WITH pool AS (
                SELECT DISTINCT q.id, q.area_id
                FROM sim_preguntas q
                JOIN sim_pregunta_origenes o ON o.pregunta_id = q.id
                WHERE q.activa AND q.carrera = $1 AND o.curso_id = ANY($2)
             )
             SELECT a.id, a.nombre, a.slug, a.color, a.orden,
                    COUNT(pool.id) AS total_preguntas,
                    COUNT(p.pregunta_id) AS vistas,
                    COALESCE(SUM(p.veces_vista), 0) AS respuestas,
                    COALESCE(SUM(p.veces_correcta), 0) AS correctas,
                    COUNT(p.pregunta_id) FILTER (WHERE p.ultima_correcta = false) AS errores_pendientes,
                    COUNT(p.pregunta_id) FILTER (WHERE p.racha >= 2) AS dominadas
             FROM sim_areas a
             LEFT JOIN pool ON pool.area_id = a.id
             LEFT JOIN sim_progreso p ON p.pregunta_id = pool.id AND p.usuario_id = $3
             WHERE a.carrera = $1 AND a.activa
             GROUP BY a.id
             ORDER BY a.orden, a.nombre`,
            [carrera, cursos, userId]
        )

        return r.rows.map(row => {
            const total = parseInt(row.total_preguntas)
            const vistas = parseInt(row.vistas)
            const respuestas = parseInt(row.respuestas)
            const correctas = parseInt(row.correctas)
            const acierto = respuestas > 0 ? Math.round((1000 * correctas) / respuestas) / 10 : null
            const cobertura = total > 0 ? Math.round((1000 * vistas) / total) / 10 : 0
            return {
                id: row.id,
                nombre: row.nombre,
                slug: row.slug,
                color: row.color,
                totalPreguntas: total,
                vistas,
                respuestas,
                correctas,
                acierto,
                cobertura,
                erroresPendientes: parseInt(row.errores_pendientes),
                dominadas: parseInt(row.dominadas),
                estado: estadoArea(acierto, vistas)
            }
        })
}

const getAreas = async (req, res) => {
    try {
        const { carrera } = req.query
        if (!CARRERAS.includes(carrera)) {
            return res.status(400).json({ success: false, message: 'carrera inválida' })
        }
        const cursos = await getCursosHabilitados(req.user.id, req.user.tipo_usuario)
        const areas = await calcularAreas(req.user.id, carrera, cursos)
        res.json({ success: true, data: { carrera, areas } })
    } catch (error) {
        console.error('❌ simulador/areas:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// GET /simulador/progreso?carrera=  — panel de progreso y debilidades
// =============================================
const getProgreso = async (req, res) => {
    try {
        const { carrera } = req.query
        if (!CARRERAS.includes(carrera)) {
            return res.status(400).json({ success: false, message: 'carrera inválida' })
        }
        const userId = req.user.id
        const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)

        const [global, sesiones, tendencia, porFuente, actividad, enCurso] = await Promise.all([
            // Cobertura y acierto global sobre el pool del usuario
            pool.query(
                `WITH pool AS (
                    SELECT DISTINCT q.id FROM sim_preguntas q
                    JOIN sim_pregunta_origenes o ON o.pregunta_id = q.id
                    WHERE q.activa AND q.carrera = $1 AND o.curso_id = ANY($2)
                 )
                 SELECT COUNT(pool.id) AS total_preguntas,
                        COUNT(p.pregunta_id) AS vistas,
                        COUNT(p.pregunta_id) FILTER (WHERE p.racha >= 2) AS dominadas,
                        COUNT(p.pregunta_id) FILTER (WHERE p.ultima_correcta = false) AS errores_pendientes,
                        COALESCE(SUM(p.veces_vista), 0) AS respuestas,
                        COALESCE(SUM(p.veces_correcta), 0) AS correctas
                 FROM pool LEFT JOIN sim_progreso p ON p.pregunta_id = pool.id AND p.usuario_id = $3`,
                [carrera, cursos, userId]
            ),
            pool.query(
                `SELECT COUNT(*) AS sesiones,
                        ROUND(AVG(puntaje), 1) AS promedio,
                        MAX(puntaje) AS mejor,
                        COALESCE(SUM(tiempo_empleado_seg), 0) AS tiempo_total_seg,
                        COALESCE(SUM(respondidas), 0) AS preguntas_respondidas
                 FROM sim_sesiones WHERE usuario_id = $1 AND carrera = $2 AND estado = 'finalizada'`,
                [userId, carrera]
            ),
            pool.query(
                `SELECT id, puntaje, modo, origen, total_preguntas, finalizada_en
                 FROM sim_sesiones WHERE usuario_id = $1 AND carrera = $2 AND estado = 'finalizada'
                 ORDER BY finalizada_en DESC LIMIT 12`,
                [userId, carrera]
            ),
            // Acierto por simulacro de origen (proxy de tema mientras no hay áreas finas)
            pool.query(
                `SELECT o.simulacro_titulo AS fuente,
                        COUNT(DISTINCT o.pregunta_id) AS total_preguntas,
                        COUNT(DISTINCT p.pregunta_id) AS vistas,
                        COALESCE(SUM(p.veces_vista), 0) AS respuestas,
                        COALESCE(SUM(p.veces_correcta), 0) AS correctas,
                        COUNT(DISTINCT p.pregunta_id) FILTER (WHERE p.ultima_correcta = false) AS errores_pendientes
                 FROM sim_pregunta_origenes o
                 JOIN sim_preguntas q ON q.id = o.pregunta_id AND q.activa AND q.carrera = $1
                 LEFT JOIN sim_progreso p ON p.pregunta_id = o.pregunta_id AND p.usuario_id = $3
                 WHERE o.curso_id = ANY($2)
                 GROUP BY o.simulacro_titulo
                 HAVING COUNT(DISTINCT p.pregunta_id) > 0
                 ORDER BY (COALESCE(SUM(p.veces_correcta), 0)::float / NULLIF(SUM(p.veces_vista), 0)) ASC NULLS LAST`,
                [carrera, cursos, userId]
            ),
            pool.query(
                `SELECT DATE(ultima_vez) AS dia, COUNT(*) AS respuestas
                 FROM sim_progreso p JOIN sim_preguntas q ON q.id = p.pregunta_id
                 WHERE p.usuario_id = $1 AND q.carrera = $2 AND ultima_vez >= now() - interval '30 days'
                 GROUP BY 1 ORDER BY 1`,
                [userId, carrera]
            ),
            pool.query(
                `SELECT * FROM sim_sesiones WHERE usuario_id = $1 AND carrera = $2 AND estado = 'en_curso'
                 ORDER BY iniciada_en DESC LIMIT 1`,
                [userId, carrera]
            )
        ])

        const g = global.rows[0]
        const s = sesiones.rows[0]
        const total = parseInt(g.total_preguntas)
        const vistas = parseInt(g.vistas)
        const respuestas = parseInt(g.respuestas)
        const correctas = parseInt(g.correctas)

        const areas = await calcularAreas(userId, carrera, cursos)

        const debiles = areas.filter(a => a.estado === 'debil')
        const recomendaciones = []
        if (parseInt(g.errores_pendientes) > 0) {
            recomendaciones.push({
                tipo: 'errores',
                titulo: `Repasa tus ${g.errores_pendientes} preguntas falladas`,
                descripcion: 'Volver a responder lo que fallaste es la forma más rápida de subir tu puntaje.',
                accion: { origen: 'errores', modo: 'practica' }
            })
        }
        debiles.forEach(a => recomendaciones.push({
            tipo: 'area_debil',
            titulo: `Refuerza ${a.nombre} (${a.acierto}% de acierto)`,
            descripcion: `Tienes ${a.erroresPendientes} errores pendientes en esta área.`,
            accion: { origen: 'area', modo: 'practica', areaIds: [a.id] }
        }))
        if (total > 0 && vistas / total < 0.5) {
            recomendaciones.push({
                tipo: 'cobertura',
                titulo: `Aún no has visto ${total - vistas} preguntas`,
                descripcion: 'Una sesión adaptativa prioriza preguntas nuevas y tus áreas más débiles.',
                accion: { origen: 'adaptativo', modo: 'practica' }
            })
        }

        res.json({
            success: true,
            data: {
                carrera,
                carreraLabel: CARRERA_LABEL[carrera],
                resumen: {
                    totalPreguntas: total,
                    vistas,
                    noVistas: total - vistas,
                    dominadas: parseInt(g.dominadas),
                    erroresPendientes: parseInt(g.errores_pendientes),
                    respuestas,
                    correctas,
                    acierto: respuestas > 0 ? Math.round((1000 * correctas) / respuestas) / 10 : null,
                    cobertura: total > 0 ? Math.round((1000 * vistas) / total) / 10 : 0,
                    sesiones: parseInt(s.sesiones),
                    promedioSesiones: s.promedio !== null ? parseFloat(s.promedio) : null,
                    mejorPuntaje: s.mejor !== null ? parseFloat(s.mejor) : null,
                    tiempoTotalMin: Math.round(parseInt(s.tiempo_total_seg) / 60),
                    diasActivos30: actividad.rows.length
                },
                areas,
                tendencia: tendencia.rows.reverse().map(t => ({
                    sesionId: t.id,
                    puntaje: parseFloat(t.puntaje),
                    modo: t.modo,
                    origen: t.origen,
                    totalPreguntas: t.total_preguntas,
                    fecha: t.finalizada_en
                })),
                porTemaOrigen: porFuente.rows.map(f => ({
                    fuente: f.fuente,
                    totalPreguntas: parseInt(f.total_preguntas),
                    vistas: parseInt(f.vistas),
                    respuestas: parseInt(f.respuestas),
                    correctas: parseInt(f.correctas),
                    acierto: parseInt(f.respuestas) > 0 ? Math.round((1000 * parseInt(f.correctas)) / parseInt(f.respuestas)) / 10 : null,
                    erroresPendientes: parseInt(f.errores_pendientes)
                })),
                actividad30dias: actividad.rows.map(a => ({ dia: a.dia, respuestas: parseInt(a.respuestas) })),
                sesionEnCurso: enCurso.rows[0] ? formatSesion(enCurso.rows[0]) : null,
                stats: await getStats(pool, userId),
                recomendaciones
            }
        })
    } catch (error) {
        console.error('❌ simulador/progreso:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// GET /simulador/simulacros-origen?carrera=  — simulacros legacy replicables
// =============================================
const getSimulacrosOrigen = async (req, res) => {
    try {
        const { carrera } = req.query
        if (!CARRERAS.includes(carrera)) {
            return res.status(400).json({ success: false, message: 'carrera inválida' })
        }
        const cursos = await getCursosHabilitados(req.user.id, req.user.tipo_usuario)
        const r = await pool.query(
            `SELECT o.simulacro_id, o.simulacro_titulo, COUNT(DISTINCT o.pregunta_id) AS preguntas,
                    MIN(s.fecha_creacion) AS creado,
                    COUNT(DISTINCT p.pregunta_id) AS vistas
             FROM sim_pregunta_origenes o
             JOIN sim_preguntas q ON q.id = o.pregunta_id AND q.activa AND q.carrera = $1
             LEFT JOIN simulacros s ON s.id = o.simulacro_id
             LEFT JOIN sim_progreso p ON p.pregunta_id = o.pregunta_id AND p.usuario_id = $3
             WHERE o.curso_id = ANY($2) AND o.simulacro_id IS NOT NULL
             GROUP BY o.simulacro_id, o.simulacro_titulo
             ORDER BY creado`,
            [carrera, cursos, req.user.id]
        )
        res.json({
            success: true,
            data: {
                simulacros: r.rows.map(x => ({
                    simulacroId: x.simulacro_id,
                    titulo: x.simulacro_titulo,
                    preguntas: parseInt(x.preguntas),
                    vistas: parseInt(x.vistas),
                    creado: x.creado
                }))
            }
        })
    } catch (error) {
        console.error('❌ simulador/simulacros-origen:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// POST /simulador/sesiones — crear sesión y seleccionar preguntas
// body: { carrera, modo, origen, numPreguntas, areaIds?, simulacroId?, tiempoLimiteMin?, soloNoVistas? }
// =============================================
const crearSesion = async (req, res) => {
    let client = null
    try {
        const userId = req.user.id
        const {
            carrera, modo = 'practica', origen = 'aleatorio',
            areaIds, simulacroId, tiempoLimiteMin, soloNoVistas = false
        } = req.body
        const numPreguntas = clampInt(req.body.numPreguntas, 1, MAX_PREGUNTAS, 20)

        if (!CARRERAS.includes(carrera)) return res.status(400).json({ success: false, message: 'carrera inválida' })
        if (!MODOS.includes(modo)) return res.status(400).json({ success: false, message: 'modo inválido (practica|examen)' })
        if (!ORIGENES.includes(origen)) return res.status(400).json({ success: false, message: 'origen inválido' })
        if (origen === 'area' && (!Array.isArray(areaIds) || areaIds.length === 0)) {
            return res.status(400).json({ success: false, message: 'areaIds es requerido para origen=area' })
        }
        if (origen === 'simulacro' && !simulacroId) {
            return res.status(400).json({ success: false, message: 'simulacroId es requerido para origen=simulacro' })
        }

        const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)
        const deCarrera = cursos.length
            ? (await pool.query('SELECT 1 FROM sim_cursos_carrera WHERE curso_id = ANY($1) AND carrera = $2 LIMIT 1', [cursos, carrera])).rows.length > 0
            : false
        if (!deCarrera) {
            return res.status(403).json({ success: false, message: `No tienes un curso de ${CARRERA_LABEL[carrera] || carrera} habilitado` })
        }
        const opciones = opcionesSesion(req.body, numPreguntas)

        client = await pool.connect()   // se toma la conexión solo para la transacción (las lecturas van por el pool)
        await client.query('BEGIN')

        // ---- Selección de preguntas ----
        const params = [carrera, cursos, userId]
        let filtroExtra = ''
        if (opciones.dificultad) {
            params.push(opciones.dificultad)
            filtroExtra += ` AND COALESCE(q.dificultad, 2) = $${params.length}`
        }
        if (origen === 'area') {
            params.push(areaIds.map(Number).filter(n => !isNaN(n)))
            filtroExtra += ` AND q.area_id = ANY($${params.length})`
        }
        // Etiquetas elegidas por el alumno (p. ej. "U. de Cuenca" + "2025"): la pregunta debe tener todas
        const etiquetaIds = Array.isArray(req.body.etiquetaIds) ? req.body.etiquetaIds.map(Number).filter(Number.isInteger) : []
        if (etiquetaIds.length) {
            params.push(etiquetaIds)
            filtroExtra += ` AND (SELECT COUNT(DISTINCT pe.etiqueta_id) FROM sim_pregunta_etiquetas pe WHERE pe.pregunta_id = q.id AND pe.etiqueta_id = ANY($${params.length}::int[])) = ${etiquetaIds.length}`
        }
        if (origen === 'simulacro') {
            params.push(simulacroId)
            filtroExtra += ` AND o.simulacro_id = $${params.length}`
        }

        // Acierto por área del usuario (para ponderar debilidades en adaptativo)
        const areaStats = await client.query(
            `SELECT area_id, acierto_pct FROM sim_v_progreso_area WHERE usuario_id = $1 AND carrera = $2`,
            [userId, carrera]
        )
        const areaDebil = new Set(areaStats.rows.filter(a => a.acierto_pct !== null && parseFloat(a.acierto_pct) < 70).map(a => a.area_id))

        let orderBy
        let whereProgreso = ''
        switch (origen) {
            case 'errores':
                whereProgreso = ' AND p.ultima_correcta = false'
                orderBy = 'ORDER BY p.ultima_vez ASC, random()'
                break
            case 'aleatorio':
            case 'simulacro':
                orderBy = soloNoVistas ? 'ORDER BY (p.pregunta_id IS NULL) DESC, random()' : 'ORDER BY random()'
                break
            case 'area':
                // Prioriza no vistas y falladas, sin excluir el resto
                orderBy = `ORDER BY -ln(random()) / (1 + CASE WHEN p.pregunta_id IS NULL THEN 2 ELSE 0 END
                                                        + CASE WHEN p.ultima_correcta = false THEN 3 ELSE 0 END)`
                break
            case 'adaptativo':
            default:
                params.push(Array.from(areaDebil))
                orderBy = `ORDER BY -ln(random()) / (1 + CASE WHEN p.pregunta_id IS NULL THEN 2 ELSE 0 END
                                                        + CASE WHEN p.ultima_correcta = false THEN 3 ELSE 0 END
                                                        + CASE WHEN q.area_id = ANY($${params.length}) THEN 2 ELSE 0 END)`
                break
        }
        if (soloNoVistas && origen !== 'errores') whereProgreso += ' AND p.pregunta_id IS NULL'

        params.push(numPreguntas)
        const seleccion = await client.query(
            `WITH pool AS (
                SELECT DISTINCT q.id, q.area_id
                FROM sim_preguntas q
                JOIN sim_pregunta_origenes o ON o.pregunta_id = q.id
                WHERE q.activa AND q.carrera = $1 AND o.curso_id = ANY($2) ${filtroExtra}
             )
             SELECT q.id
             FROM pool q
             LEFT JOIN sim_progreso p ON p.pregunta_id = q.id AND p.usuario_id = $3
             WHERE true ${whereProgreso}
             ${orderBy}
             LIMIT $${params.length}`,
            params
        )

        if (seleccion.rows.length === 0) {
            await client.query('ROLLBACK')
            const msg = origen === 'errores'
                ? 'No tienes preguntas falladas pendientes. ¡Buen trabajo!'
                : 'No hay preguntas disponibles con esos criterios'
            return res.status(404).json({ success: false, message: msg })
        }

        const preguntaIds = seleccion.rows.map(r => r.id)
        const tiempoLimiteSeg = tiempoLimiteMin ? clampInt(tiempoLimiteMin, 1, 300, null) * 60 : opciones.tiempoLimiteSeg

        const sesion = await crearSesionConPreguntas(client, {
            userId, carrera, modo, origen, preguntaIds, tiempoLimiteSeg,
            config: { ...opciones.config, areaIds: areaIds || null, simulacroId: simulacroId || null, numPreguntasSolicitadas: numPreguntas, soloNoVistas }
        })

        await client.query('COMMIT')

        const preguntas = await getPreguntasSesion(pool, sesion, false)
        console.log(`🧪 Sesión creada ${sesion.id} (${carrera}/${modo}/${origen}) con ${preguntaIds.length} preguntas`)

        res.status(201).json({
            success: true,
            data: { sesion: formatSesion(sesion), preguntas }
        })
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {})
        console.error('❌ simulador/crearSesion:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    } finally {
        if (client) client.release()
    }
}

// =============================================
// GET /simulador/sesiones/en-curso
// =============================================
const getSesionEnCurso = async (req, res) => {
    try {
        const r = await pool.query(
            `SELECT * FROM sim_sesiones WHERE usuario_id = $1 AND estado = 'en_curso' ORDER BY iniciada_en DESC LIMIT 1`,
            [req.user.id]
        )
        if (r.rows.length === 0) return res.json({ success: true, data: { sesion: null } })
        const sesion = r.rows[0]
        const preguntas = await getPreguntasSesion(pool, sesion, false)
        res.json({ success: true, data: { sesion: formatSesion(sesion), preguntas } })
    } catch (error) {
        console.error('❌ simulador/enCurso:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// GET /simulador/sesiones/:id
// =============================================
const getSesion = async (req, res) => {
    try {
        const sesion = await loadSesion(pool, req.params.id, req.user.id)
        if (!sesion) return res.status(404).json({ success: false, message: 'Sesión no encontrada' })
        const finalizada = sesion.estado !== 'en_curso'
        const preguntas = await getPreguntasSesion(pool, sesion, finalizada)
        const data = { sesion: formatSesion(sesion), preguntas }
        if (finalizada) {
            data.resultado = await construirResultado(sesion, preguntas)
            // Áreas que ya están como objetivo pendiente en el plan de estudio (para el hint "añadir al plan / repasar más")
            const ids = data.resultado.porArea.filter(a => a.areaId).map(a => String(a.areaId))
            if (ids.length) {
                const pl = await pool.query(
                    `SELECT id, ref_id FROM plan_objetivos WHERE usuario_id = $1 AND carrera = $2 AND tipo = 'area' AND hecho = false AND ref_id = ANY($3)`,
                    [req.user.id, sesion.carrera, ids]
                )
                const m = new Map(pl.rows.map(o => [o.ref_id, o.id]))
                data.resultado.porArea.forEach(a => { a.enPlan = a.areaId ? m.get(String(a.areaId)) || null : null })
            }
        }
        res.json({ success: true, data })
    } catch (error) {
        console.error('❌ simulador/getSesion:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// POST /simulador/sesiones/:id/respuestas  { preguntaId, opcionId, tiempoSeg }
// =============================================
const responder = async (req, res) => {
    try {
        const { preguntaId, opcionId } = req.body
        const confianza = CONFIANZAS.includes(req.body.confianza) ? req.body.confianza : null
        const tiempoSeg = clampInt(req.body.tiempoSeg, 0, 3600, null)
        if (!preguntaId || !opcionId) {
            return res.status(400).json({ success: false, message: 'preguntaId y opcionId son requeridos' })
        }
        const userId = req.user.id

        // 1) Una sola lectura: sesión + fila + opción elegida + correcta + progreso previo + datos de feedback + contadores
        const lect = await pool.query(
            `SELECT s.id AS sesion_id, s.modo, s.estado, s.config, s.total_preguntas, s.tiempo_limite_seg, s.iniciada_en,
                    sp.opcion_id AS opcion_previa, sp.es_correcta AS correcta_previa, sp.orden_opciones, sp.datos AS sp_datos,
                    o.es_correcta AS es_correcta,
                    (SELECT id FROM sim_opciones WHERE pregunta_id = $2 AND es_correcta LIMIT 1) AS correcta_id,
                    q.explicacion, q.area_id, q.distractor_id, q.distractor_pct, q.acierto_hist,
                    pr.facilidad, pr.intervalo_dias, pr.racha AS pr_racha,
                    (SELECT COUNT(*) FROM sim_sesion_preguntas x WHERE x.sesion_id = s.id AND x.opcion_id IS NOT NULL) AS respondidas,
                    (SELECT COUNT(*) FROM sim_sesion_preguntas x WHERE x.sesion_id = s.id AND x.es_correcta = true) AS correctas
             FROM sim_sesiones s
             JOIN sim_sesion_preguntas sp ON sp.sesion_id = s.id AND sp.pregunta_id = $2
             JOIN sim_preguntas q ON q.id = sp.pregunta_id
             LEFT JOIN sim_opciones o ON o.id = $3 AND o.pregunta_id = $2
             LEFT JOIN sim_progreso pr ON pr.usuario_id = $4 AND pr.pregunta_id = $2
             WHERE s.id = $1 AND s.usuario_id = $4`,
            [req.params.id, preguntaId, opcionId, userId]
        )
        const f = lect.rows[0]
        if (!f) {
            const existe = await pool.query('SELECT 1 FROM sim_sesiones WHERE id = $1 AND usuario_id = $2', [req.params.id, userId])
            return res.status(existe.rows.length ? 400 : 404).json({ success: false, message: existe.rows.length ? 'La pregunta no pertenece a esta sesión' : 'Sesión no encontrada' })
        }
        if (f.estado !== 'en_curso') return res.status(409).json({ success: false, message: 'La sesión ya fue finalizada' })
        if (tiempoAgotado(f)) return res.status(409).json({ success: false, message: 'Tiempo agotado. Finaliza la sesión.', tiempoAgotado: true })
        if (!f.orden_opciones.includes(opcionId) || f.es_correcta === null) return res.status(400).json({ success: false, message: 'Opción inválida' })
        if ((f.modo === 'practica' && f.opcion_previa) || f.sp_datos?.tiempoAgotado) return res.status(409).json({ success: false, message: 'Esta pregunta ya fue respondida' })

        const esCorrecta = f.es_correcta === true
        const esPractica = f.modo === 'practica'
        // Contadores nuevos (en examen se puede cambiar la respuesta: se descuenta la anterior)
        const respondidas = parseInt(f.respondidas) + (f.opcion_previa ? 0 : 1)
        const correctas = parseInt(f.correctas) - (f.correcta_previa === true ? 1 : 0) + (esCorrecta ? 1 : 0)
        const srs = esPractica ? calcularSRS(f.facilidad !== null ? { facilidad: f.facilidad, intervalo_dias: f.intervalo_dias, racha: f.pr_racha } : null, esCorrecta, confianza) : null

        // 2) Una sola escritura: respuesta + contadores + progreso (práctica) + racha diaria
        const params = [req.params.id, preguntaId, opcionId, esCorrecta, tiempoSeg, confianza, respondidas, correctas, userId, TZ]
        let cteProgreso = ''
        if (srs) {
            const pp = paramsProgreso(userId, preguntaId, esCorrecta, srs)   // [userId, preguntaId, correcta, esCorrecta, facilidad, intervalo, lapso, errorConcepto, TZ, conf, calidad]
            params.push(pp[4], pp[5], pp[6], pp[7], pp[9], pp[10])          // $11..$16
            cteProgreso = `, prog AS (
                INSERT INTO sim_progreso (usuario_id, pregunta_id, veces_vista, veces_correcta, racha, ultima_correcta, ultima_vez,
                                          facilidad, intervalo_dias, proxima_revision, lapsos, errores_concepto, ultima_confianza)
                SELECT $9::uuid, $2::uuid, 1, CASE WHEN $4::boolean THEN 1 ELSE 0 END, CASE WHEN $4::boolean THEN 1 ELSE 0 END, $4::boolean, now(),
                       $11::numeric, $12::int, (now() AT TIME ZONE $10)::date + $12::int, $13::int, $14::int, $15::text
                WHERE EXISTS (SELECT 1 FROM resp)
                ON CONFLICT (usuario_id, pregunta_id) DO UPDATE SET
                    veces_vista = sim_progreso.veces_vista + 1,
                    veces_correcta = sim_progreso.veces_correcta + CASE WHEN $4::boolean THEN 1 ELSE 0 END,
                    racha = CASE WHEN $4::boolean AND $16::int >= 4 THEN sim_progreso.racha + 1 WHEN $4::boolean THEN sim_progreso.racha ELSE 0 END,
                    ultima_correcta = $4::boolean, ultima_vez = now(), facilidad = $11::numeric, intervalo_dias = $12::int,
                    proxima_revision = (now() AT TIME ZONE $10)::date + $12::int,
                    lapsos = sim_progreso.lapsos + $13::int, errores_concepto = sim_progreso.errores_concepto + $14::int, ultima_confianza = $15::text
             )`
        }
        const esc = await pool.query(
            `WITH resp AS (
                UPDATE sim_sesion_preguntas SET opcion_id = $3::uuid, es_correcta = $4::boolean, tiempo_seg = COALESCE($5::int, tiempo_seg), respondida_en = now(), confianza = $6::text
                WHERE sesion_id = $1 AND pregunta_id = $2 AND (opcion_id IS NULL OR ${esPractica ? 'false' : 'true'}) AND COALESCE((datos->>'tiempoAgotado')::boolean, false) = false
                RETURNING pregunta_id
             ), ses AS (
                UPDATE sim_sesiones SET respondidas = $7::int, correctas = $8::int, ultima_actividad = now()
                WHERE id = $1 AND EXISTS (SELECT 1 FROM resp)
             ), act AS (
                INSERT INTO sim_usuario_stats (usuario_id, xp, racha_dias, mejor_racha, ultimo_dia_activo, actualizado_en)
                SELECT $9::uuid, 0, 1, 1, (now() AT TIME ZONE $10)::date, now() WHERE EXISTS (SELECT 1 FROM resp)
                ON CONFLICT (usuario_id) DO UPDATE SET
                    racha_dias = CASE WHEN sim_usuario_stats.ultimo_dia_activo = (now() AT TIME ZONE $10)::date THEN sim_usuario_stats.racha_dias
                                      WHEN sim_usuario_stats.ultimo_dia_activo = (now() AT TIME ZONE $10)::date - 1 THEN sim_usuario_stats.racha_dias + 1 ELSE 1 END,
                    mejor_racha = GREATEST(sim_usuario_stats.mejor_racha, CASE WHEN sim_usuario_stats.ultimo_dia_activo = (now() AT TIME ZONE $10)::date THEN sim_usuario_stats.racha_dias
                                      WHEN sim_usuario_stats.ultimo_dia_activo = (now() AT TIME ZONE $10)::date - 1 THEN sim_usuario_stats.racha_dias + 1 ELSE 1 END),
                    ultimo_dia_activo = (now() AT TIME ZONE $10)::date, actualizado_en = now()
                WHERE sim_usuario_stats.ultimo_dia_activo IS DISTINCT FROM (now() AT TIME ZONE $10)::date
             )${srs ? cteProgreso : ''}
             SELECT COUNT(*) AS n FROM resp`,
            params
        )
        if (parseInt(esc.rows[0].n) === 0) return res.status(409).json({ success: false, message: 'Esta pregunta ya fue respondida' })

        const data = { preguntaId, opcionId, respondidas, correctas: esPractica ? correctas : undefined, totalPreguntas: f.total_preguntas }
        if (esPractica) {
            Object.assign(data, {
                esCorrecta, opcionCorrectaId: f.correcta_id, explicacion: f.explicacion, confianza,
                errorConcepto: !!srs?.errorConcepto, proximaRevisionDias: srs?.intervalo ?? null,
                aciertoGlobal: f.acierto_hist !== null ? parseFloat(f.acierto_hist) : null,
                distractor: f.distractor_id ? { opcionId: f.distractor_id, pct: parseFloat(f.distractor_pct), esLaElegida: f.distractor_id === opcionId } : null
            })
            // 3) Refuerzo (solo al fallar): clases y materiales del área, dos consultas en paralelo
            if (!esCorrecta && f.area_id) {
                const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)
                data.refuerzo = { areaId: f.area_id, ...(await entrenador.recursosArea(f.area_id, userId, cursos, { clases: 2, materiales: 1 })) }
            }
        }
        res.json({ success: true, data })
    } catch (error) {
        console.error('❌ simulador/responder:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// POST /simulador/sesiones/:id/saltar  { preguntaId, tiempoSeg }  — se agotó el tiempo por pregunta
// La pregunta queda sin responder (cuenta como incorrecta). En práctica se registra el progreso como fallo
// y se revela la respuesta para que el alumno aprenda igual.
// =============================================
const saltar = async (req, res) => {
    try {
        const { preguntaId } = req.body
        const tiempoSeg = clampInt(req.body.tiempoSeg, 0, 3600, null)
        if (!preguntaId) return res.status(400).json({ success: false, message: 'preguntaId es requerido' })
        const userId = req.user.id

        // 1) Lectura única
        const lect = await pool.query(
            `SELECT s.modo, s.estado, s.tiempo_limite_seg, s.iniciada_en, sp.opcion_id, sp.datos AS sp_datos,
                    q.explicacion, q.area_id, q.distractor_id, q.distractor_pct, q.acierto_hist,
                    (SELECT id FROM sim_opciones WHERE pregunta_id = $2 AND es_correcta LIMIT 1) AS correcta_id,
                    pr.facilidad, pr.intervalo_dias, pr.racha AS pr_racha
             FROM sim_sesiones s
             JOIN sim_sesion_preguntas sp ON sp.sesion_id = s.id AND sp.pregunta_id = $2
             JOIN sim_preguntas q ON q.id = sp.pregunta_id
             LEFT JOIN sim_progreso pr ON pr.usuario_id = $3 AND pr.pregunta_id = $2
             WHERE s.id = $1 AND s.usuario_id = $3`,
            [req.params.id, preguntaId, userId]
        )
        const f = lect.rows[0]
        if (!f) return res.status(404).json({ success: false, message: 'Sesión o pregunta no encontrada' })
        if (f.estado !== 'en_curso') return res.status(409).json({ success: false, message: 'La sesión ya fue finalizada' })
        if (f.opcion_id || f.sp_datos?.tiempoAgotado) return res.status(409).json({ success: false, message: 'Esta pregunta ya fue respondida' })
        const esPractica = f.modo === 'practica'
        const srs = esPractica ? calcularSRS(f.facilidad !== null ? { facilidad: f.facilidad, intervalo_dias: f.intervalo_dias, racha: f.pr_racha } : null, false, null) : null

        // 2) Escritura única: marca tiempo agotado + actividad + progreso (práctica)
        const params = [req.params.id, preguntaId, tiempoSeg, userId, TZ]
        let cteProgreso = ''
        if (srs) {
            params.push(srs.facilidad, srs.intervalo, srs.lapso, srs.errorConcepto ? 1 : 0)   // $6..$9
            cteProgreso = `, prog AS (
                INSERT INTO sim_progreso (usuario_id, pregunta_id, veces_vista, veces_correcta, racha, ultima_correcta, ultima_vez, facilidad, intervalo_dias, proxima_revision, lapsos, errores_concepto, ultima_confianza)
                SELECT $4::uuid, $2::uuid, 1, 0, 0, false, now(), $6::numeric, $7::int, (now() AT TIME ZONE $5)::date + $7::int, $8::int, $9::int, NULL
                WHERE EXISTS (SELECT 1 FROM resp)
                ON CONFLICT (usuario_id, pregunta_id) DO UPDATE SET
                    veces_vista = sim_progreso.veces_vista + 1, racha = 0, ultima_correcta = false, ultima_vez = now(),
                    facilidad = $6::numeric, intervalo_dias = $7::int, proxima_revision = (now() AT TIME ZONE $5)::date + $7::int,
                    lapsos = sim_progreso.lapsos + $8::int, errores_concepto = sim_progreso.errores_concepto + $9::int, ultima_confianza = NULL)`
        }
        const esc = await pool.query(
            `WITH resp AS (
                UPDATE sim_sesion_preguntas SET tiempo_seg = COALESCE($3::int, tiempo_seg), respondida_en = now(), datos = datos || '{"tiempoAgotado": true}'::jsonb
                WHERE sesion_id = $1 AND pregunta_id = $2 AND opcion_id IS NULL AND COALESCE((datos->>'tiempoAgotado')::boolean, false) = false
                RETURNING pregunta_id
             ), ses AS (
                UPDATE sim_sesiones SET ultima_actividad = now() WHERE id = $1 AND EXISTS (SELECT 1 FROM resp)
             ), act AS (
                INSERT INTO sim_usuario_stats (usuario_id, xp, racha_dias, mejor_racha, ultimo_dia_activo, actualizado_en)
                SELECT $4::uuid, 0, 1, 1, (now() AT TIME ZONE $5)::date, now() WHERE EXISTS (SELECT 1 FROM resp)
                ON CONFLICT (usuario_id) DO UPDATE SET
                    racha_dias = CASE WHEN sim_usuario_stats.ultimo_dia_activo = (now() AT TIME ZONE $5)::date - 1 THEN sim_usuario_stats.racha_dias + 1 ELSE 1 END,
                    mejor_racha = GREATEST(sim_usuario_stats.mejor_racha, CASE WHEN sim_usuario_stats.ultimo_dia_activo = (now() AT TIME ZONE $5)::date - 1 THEN sim_usuario_stats.racha_dias + 1 ELSE 1 END),
                    ultimo_dia_activo = (now() AT TIME ZONE $5)::date, actualizado_en = now()
                WHERE sim_usuario_stats.ultimo_dia_activo IS DISTINCT FROM (now() AT TIME ZONE $5)::date
             )${cteProgreso}
             SELECT COUNT(*) AS n FROM resp`, params)
        if (parseInt(esc.rows[0].n) === 0) return res.status(409).json({ success: false, message: 'Esta pregunta ya fue respondida' })

        const data = { preguntaId, tiempoAgotado: true }
        if (esPractica) {
            Object.assign(data, {
                esCorrecta: false, opcionCorrectaId: f.correcta_id, explicacion: f.explicacion, confianza: null, errorConcepto: false,
                proximaRevisionDias: srs?.intervalo ?? null, aciertoGlobal: f.acierto_hist !== null ? parseFloat(f.acierto_hist) : null,
                distractor: f.distractor_id ? { opcionId: f.distractor_id, pct: parseFloat(f.distractor_pct), esLaElegida: false } : null
            })
            if (f.area_id) {
                const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)
                data.refuerzo = { areaId: f.area_id, ...(await entrenador.recursosArea(f.area_id, userId, cursos, { clases: 2, materiales: 1 })) }
            }
        }
        res.json({ success: true, data })
    } catch (error) {
        console.error('❌ simulador/saltar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// POST /simulador/sesiones/:id/marcar  { preguntaId, marcada }
// =============================================
const marcar = async (req, res) => {
    try {
        const { preguntaId, marcada = true } = req.body
        const r = await pool.query(
            `UPDATE sim_sesion_preguntas sp SET marcada = $3
             FROM sim_sesiones s
             WHERE sp.sesion_id = s.id AND s.id = $1 AND s.usuario_id = $4 AND sp.pregunta_id = $2 AND s.estado = 'en_curso'
             RETURNING sp.marcada`,
            [req.params.id, preguntaId, !!marcada, req.user.id]
        )
        if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'Pregunta o sesión no encontrada' })
        res.json({ success: true, data: { preguntaId, marcada: r.rows[0].marcada } })
    } catch (error) {
        console.error('❌ simulador/marcar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// POST /simulador/sesiones/:id/finalizar
// =============================================
const finalizar = async (req, res) => {
    const client = await pool.connect()
    try {
        await client.query('BEGIN')
        // FOR UPDATE: un segundo "finalizar" simultáneo espera aquí y luego ve estado = finalizada (409), sin duplicar XP ni progreso
        const sesion = (await client.query('SELECT * FROM sim_sesiones WHERE id = $1 AND usuario_id = $2 FOR UPDATE', [req.params.id, req.user.id])).rows[0] || null
        if (!sesion) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Sesión no encontrada' }) }
        if (sesion.estado !== 'en_curso') { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'La sesión ya fue finalizada' }) }

        const respuestas = await client.query(
            'SELECT pregunta_id, opcion_id, es_correcta, confianza, orden, tiempo_seg, datos FROM sim_sesion_preguntas WHERE sesion_id = $1 ORDER BY orden',
            [sesion.id]
        )
        const respondidas = respuestas.rows.filter(r => r.opcion_id).length
        const correctas = respuestas.rows.filter(r => r.es_correcta === true).length
        const cfgSesion = sesion.config || {}
        // Racha máxima de aciertos seguidos (muerte súbita y estadística general)
        let rachaMax = 0, rachaAct = 0
        respuestas.rows.forEach(r => { if (r.es_correcta === true) { rachaAct++; rachaMax = Math.max(rachaMax, rachaAct) } else if (r.opcion_id || r.datos?.tiempoAgotado) rachaAct = 0 })
        // Puntaje sobre el total de preguntas (las no respondidas cuentan como incorrectas),
        // salvo en muerte súbita, donde la sesión termina al primer fallo y se puntúa sobre lo jugado
        const puntaje = cfgSesion.muerteSubita && respondidas > 0
            ? Math.round((10000 * correctas) / respondidas) / 100
            : Math.round((10000 * correctas) / sesion.total_preguntas) / 100
        const tiempoEmpleado = Math.min(
            Math.floor((Date.now() - new Date(sesion.iniciada_en).getTime()) / 1000),
            sesion.tiempo_limite_seg ? sesion.tiempo_limite_seg + GRACIA_TIEMPO_SEG : Number.MAX_SAFE_INTEGER
        )

        if (sesion.modo === 'examen') {
            // Progreso (SM-2) de todas las respuestas en dos consultas: lectura del estado previo + upsert por lote
            const contestadas = respuestas.rows.filter(r => r.opcion_id)
            if (contestadas.length) {
                const ids = contestadas.map(r => r.pregunta_id)
                const prev = await client.query('SELECT pregunta_id, facilidad, intervalo_dias, racha FROM sim_progreso WHERE usuario_id = $1 AND pregunta_id = ANY($2)', [req.user.id, ids])
                const prevMap = new Map(prev.rows.map(x => [x.pregunta_id, x]))
                const filas = contestadas.map(r => ({ r, srs: calcularSRS(prevMap.get(r.pregunta_id) || null, r.es_correcta === true, r.confianza) }))
                await client.query(
                    `INSERT INTO sim_progreso (usuario_id, pregunta_id, veces_vista, veces_correcta, racha, ultima_correcta, ultima_vez,
                                               facilidad, intervalo_dias, proxima_revision, lapsos, errores_concepto, ultima_confianza)
                     SELECT $1::uuid, t.pregunta_id, 1, t.correcta, t.correcta, t.es_correcta, now(), t.facilidad, t.intervalo,
                            (now() AT TIME ZONE $2)::date + t.intervalo, t.lapso, t.error_concepto, t.confianza
                     FROM unnest($3::uuid[], $4::int[], $5::boolean[], $6::numeric[], $7::int[], $8::int[], $9::int[], $10::text[], $11::int[])
                          AS t(pregunta_id, correcta, es_correcta, facilidad, intervalo, lapso, error_concepto, confianza, calidad)
                     ON CONFLICT (usuario_id, pregunta_id) DO UPDATE SET
                         veces_vista      = sim_progreso.veces_vista + 1,
                         veces_correcta   = sim_progreso.veces_correcta + EXCLUDED.veces_correcta,
                         racha            = CASE WHEN EXCLUDED.ultima_correcta AND EXCLUDED.intervalo_dias > 2 THEN sim_progreso.racha + 1 WHEN EXCLUDED.ultima_correcta THEN sim_progreso.racha ELSE 0 END,
                         ultima_correcta  = EXCLUDED.ultima_correcta,
                         ultima_vez       = now(),
                         facilidad        = EXCLUDED.facilidad,
                         intervalo_dias   = EXCLUDED.intervalo_dias,
                         proxima_revision = EXCLUDED.proxima_revision,
                         lapsos           = sim_progreso.lapsos + EXCLUDED.lapsos,
                         errores_concepto = sim_progreso.errores_concepto + EXCLUDED.errores_concepto,
                         ultima_confianza = EXCLUDED.ultima_confianza`,
                    [req.user.id, TZ, ids,
                     filas.map(f => (f.r.es_correcta === true ? 1 : 0)), filas.map(f => f.r.es_correcta === true), filas.map(f => f.srs.facilidad),
                     filas.map(f => f.srs.intervalo), filas.map(f => f.srs.lapso), filas.map(f => (f.srs.errorConcepto ? 1 : 0)), filas.map(f => f.srs.conf), filas.map(f => f.srs.calidad)]
                )
            }
        }

        // ---- XP y ruta de aprendizaje ----
        const incorrectas = respondidas - correctas
        const xp = {
            porCorrectas: correctas * XP.correcta,
            porIntentos: incorrectas * XP.incorrecta,
            bonus: [],
            total: 0
        }
        let datosRuta = null
        if (sesion.origen === 'leccion' || sesion.origen === 'prueba_unidad') {
            datosRuta = await ruta.aplicarResultadoRuta(client, req.user.id, sesion, { correctas, total: sesion.total_preguntas, puntaje })
            xp.bonus.push(...(datosRuta.bonus || []))
        } else if (ORIGENES_ENTRENADOR.includes(sesion.origen)) {
            datosRuta = await entrenador.aplicarResultadoEntrenador(client, req.user.id, sesion, { correctas, total: sesion.total_preguntas, puntaje })
            xp.bonus.push(...(datosRuta.bonus || []))
        } else {
            xp.bonus.push({ motivo: 'Sesión finalizada', xp: XP.sesionLibreFinalizada })
        }
        if (cfgSesion.muerteSubita && rachaMax >= 3) xp.bonus.push({ motivo: `Muerte súbita: ${rachaMax} seguidas`, xp: rachaMax * XP.rachaMuerteSubita })
        if (cfgSesion.tiempoPorPreguntaSeg) {
            const agotadas = respuestas.rows.filter(r => r.datos?.tiempoAgotado).length
            if (agotadas === 0 && respondidas === sesion.total_preguntas) xp.bonus.push({ motivo: 'Contrarreloj sin agotar tiempo', xp: XP.contrarreloj })
        }
        xp.total = xp.porCorrectas + xp.porIntentos + xp.bonus.reduce((s, b) => s + b.xp, 0)
        const statsPrevias = await getStats(client, req.user.id)
        await registrarActividad(client, req.user.id, xp.total)
        const statsNuevas = await getStats(client, req.user.id)
        const datos = { ...(sesion.datos || {}), xp, ruta: datosRuta, rachaMax, stats: { antes: statsPrevias, despues: statsNuevas } }

        const upd = await client.query(
            `UPDATE sim_sesiones SET estado = 'finalizada', respondidas = $2, correctas = $3, puntaje = $4,
                    tiempo_empleado_seg = $5, finalizada_en = now(), ultima_actividad = now(), datos = $6
             WHERE id = $1 RETURNING *`,
            [sesion.id, respondidas, correctas, puntaje, tiempoEmpleado, JSON.stringify(datos)]
        )
        await client.query('COMMIT')

        const final = upd.rows[0]
        const preguntas = await getPreguntasSesion(pool, final, true)
        const resultado = construirResultado(final, preguntas)
        resultado.stats = datos.stats
        console.log(`🏁 Sesión finalizada ${final.id}: ${puntaje}% (${correctas}/${final.total_preguntas}) +${xp.total} XP`)

        res.json({ success: true, data: { sesion: formatSesion(final), resultado, preguntas } })
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        console.error('❌ simulador/finalizar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    } finally {
        client.release()
    }
}

// =============================================
// POST /simulador/sesiones/:id/abandonar
// =============================================
const abandonar = async (req, res) => {
    try {
        const r = await pool.query(
            `UPDATE sim_sesiones SET estado = 'abandonada', ultima_actividad = now()
             WHERE id = $1 AND usuario_id = $2 AND estado = 'en_curso' RETURNING id`,
            [req.params.id, req.user.id]
        )
        if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'Sesión no encontrada o ya cerrada' })
        res.json({ success: true, message: 'Sesión abandonada' })
    } catch (error) {
        console.error('❌ simulador/abandonar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// GET /simulador/historial?carrera=&page=&limit=
// =============================================
const getHistorial = async (req, res) => {
    try {
        const { carrera } = req.query
        const page = clampInt(req.query.page, 1, 100000, 1)
        const limit = clampInt(req.query.limit, 1, 50, 10)
        const params = [req.user.id]
        let where = `WHERE usuario_id = $1 AND estado = 'finalizada'`
        if (carrera && CARRERAS.includes(carrera)) { params.push(carrera); where += ` AND carrera = $${params.length}` }

        const total = await pool.query(`SELECT COUNT(*) FROM sim_sesiones ${where}`, params)
        params.push(limit, (page - 1) * limit)
        const r = await pool.query(
            `SELECT * FROM sim_sesiones ${where} ORDER BY finalizada_en DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
            params
        )
        const totalRegistros = parseInt(total.rows[0].count)
        res.json({
            success: true,
            data: {
                sesiones: r.rows.map(formatSesion),
                paginacion: { page, limit, total: totalRegistros, totalPages: Math.ceil(totalRegistros / limit) }
            }
        })
    } catch (error) {
        console.error('❌ simulador/historial:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// ADMIN
// =============================================

// GET /simulador/admin/resumen
const adminResumen = async (req, res) => {
    try {
        const [banco, areas, uso] = await Promise.all([
            pool.query(
                `SELECT carrera, COUNT(*) AS preguntas, COUNT(*) FILTER (WHERE activa) AS activas,
                        COUNT(*) FILTER (WHERE area_id IS NULL) AS sin_area,
                        COUNT(*) FILTER (WHERE tema IS NOT NULL) AS con_tema,
                        COUNT(*) FILTER (WHERE dificultad IS NOT NULL) AS con_dificultad
                 FROM sim_preguntas GROUP BY carrera ORDER BY carrera`
            ),
            pool.query(
                `SELECT a.*, COUNT(q.id) AS preguntas FROM sim_areas a
                 LEFT JOIN sim_preguntas q ON q.area_id = a.id AND q.activa
                 GROUP BY a.id ORDER BY a.carrera, a.orden, a.nombre`
            ),
            pool.query(
                `SELECT COUNT(*) AS sesiones, COUNT(*) FILTER (WHERE estado = 'finalizada') AS finalizadas,
                        COUNT(DISTINCT usuario_id) AS usuarios,
                        (SELECT COUNT(*) FROM sim_progreso) AS respuestas_progreso,
                        ROUND(AVG(puntaje) FILTER (WHERE estado = 'finalizada'), 1) AS promedio
                 FROM sim_sesiones`
            )
        ])
        res.json({ success: true, data: { banco: banco.rows, areas: areas.rows, uso: uso.rows[0] } })
    } catch (error) {
        console.error('❌ simulador/admin/resumen:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// GET /simulador/admin/preguntas?carrera=&areaId=&sinArea=1&q=&page=&limit=
const adminListarPreguntas = async (req, res) => {
    try {
        const { carrera, areaId, sinArea, q, simulacroId, etiquetas } = req.query
        const page = clampInt(req.query.page, 1, 100000, 1)
        const limit = clampInt(req.query.limit, 1, 100, 25)
        const params = []
        const cond = ['true']
        if (carrera && CARRERAS.includes(carrera)) { params.push(carrera); cond.push(`p.carrera = $${params.length}`) }
        if (areaId) { params.push(parseInt(areaId)); cond.push(`p.area_id = $${params.length}`) }
        // "Sin área" = sin asignar o en el área General (donde caen las importadas sin categorizar)
        if (sinArea === '1' || sinArea === 'true') cond.push(`(p.area_id IS NULL OR p.area_id IN (SELECT id FROM sim_areas WHERE slug = 'general'))`)
        if (q) { params.push(`%${q}%`); cond.push(`(p.enunciado ILIKE $${params.length} OR p.explicacion ILIKE $${params.length})`) }
        if (simulacroId) { params.push(simulacroId); cond.push(`EXISTS (SELECT 1 FROM sim_pregunta_origenes o WHERE o.pregunta_id = p.id AND o.simulacro_id = $${params.length})`) }
        // Etiquetas: la pregunta debe tener TODAS las indicadas (ids separados por coma); 'ninguna' = sin etiquetas
        if (etiquetas === 'ninguna') cond.push('NOT EXISTS (SELECT 1 FROM sim_pregunta_etiquetas pe WHERE pe.pregunta_id = p.id)')
        else if (etiquetas) {
            const ids = String(etiquetas).split(',').map(Number).filter(Number.isInteger)
            if (ids.length) { params.push(ids); cond.push(`(SELECT COUNT(DISTINCT pe.etiqueta_id) FROM sim_pregunta_etiquetas pe WHERE pe.pregunta_id = p.id AND pe.etiqueta_id = ANY($${params.length}::int[])) = ${ids.length}`) }
        }
        const where = 'WHERE ' + cond.join(' AND ')

        const total = await pool.query(`SELECT COUNT(*) FROM sim_preguntas p ${where}`, params)
        params.push(limit, (page - 1) * limit)
        const r = await pool.query(
            `SELECT p.id, p.carrera, p.area_id, a.nombre AS area_nombre, p.tema, p.dificultad, p.activa,
                    p.enunciado, p.explicacion, p.imagen_url, p.creada_en,
                    (SELECT json_agg(json_build_object('id', o.id, 'texto', o.texto, 'es_correcta', o.es_correcta, 'orden', o.orden) ORDER BY o.orden)
                     FROM sim_opciones o WHERE o.pregunta_id = p.id) AS opciones,
                    (SELECT json_agg(DISTINCT o.simulacro_titulo) FROM sim_pregunta_origenes o WHERE o.pregunta_id = p.id) AS fuentes,
                    COALESCE((SELECT json_agg(json_build_object('id', e.id, 'nombre', e.nombre, 'grupo', g.nombre, 'color', g.color, 'origen', pe.origen) ORDER BY g.orden, e.nombre)
                              FROM sim_pregunta_etiquetas pe JOIN sim_etiquetas e ON e.id = pe.etiqueta_id JOIN sim_etiqueta_grupos g ON g.id = e.grupo_id
                              WHERE pe.pregunta_id = p.id), '[]') AS etiquetas,
                    (SELECT COUNT(*) FROM sim_progreso pr WHERE pr.pregunta_id = p.id) AS veces_respondida,
                    (SELECT ROUND(100.0 * SUM(pr.veces_correcta) / NULLIF(SUM(pr.veces_vista), 0), 1) FROM sim_progreso pr WHERE pr.pregunta_id = p.id) AS acierto_pct
             FROM sim_preguntas p LEFT JOIN sim_areas a ON a.id = p.area_id
             ${where}
             ORDER BY p.creada_en DESC, p.id
             LIMIT $${params.length - 1} OFFSET $${params.length}`,
            params
        )
        const totalRegistros = parseInt(total.rows[0].count)
        res.json({
            success: true,
            data: { preguntas: r.rows, paginacion: { page, limit, total: totalRegistros, totalPages: Math.ceil(totalRegistros / limit) } }
        })
    } catch (error) {
        console.error('❌ simulador/admin/preguntas:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// PATCH /simulador/admin/preguntas/:id  { areaId, tema, dificultad, activa, enunciado, explicacion, imagenUrl, opciones:[{id?, texto, esCorrecta}] }
// Las opciones se actualizan por id (no se borran/recrean) para no romper el historial.
const adminActualizarPregunta = async (req, res) => {
    const client = await pool.connect()
    try {
        const { id } = req.params
        const { areaId, tema, dificultad, activa, enunciado, explicacion, imagenUrl, opciones } = req.body
        await client.query('BEGIN')

        const sets = []
        const vals = []
        const add = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`) }
        if (areaId !== undefined) add('area_id', areaId === null ? null : parseInt(areaId))
        if (tema !== undefined) add('tema', tema || null)
        if (dificultad !== undefined) add('dificultad', dificultad === null ? null : clampInt(dificultad, 1, 3, null))
        if (activa !== undefined) add('activa', !!activa)
        if (enunciado !== undefined && enunciado.trim()) add('enunciado', enunciado.trim())
        if (explicacion !== undefined) add('explicacion', explicacion || null)
        if (imagenUrl !== undefined) add('imagen_url', imagenUrl || null)
        if (sets.length) {
            add('actualizada_en', new Date())
            vals.push(id)
            const r = await client.query(`UPDATE sim_preguntas SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING id`, vals)
            if (r.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Pregunta no encontrada' }) }
        }

        if (Array.isArray(opciones)) {
            const correctas = opciones.filter(o => o.esCorrecta).length
            if (correctas !== 1) { await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: 'Debe haber exactamente una opción correcta' }) }
            for (let i = 0; i < opciones.length; i++) {
                const o = opciones[i]
                if (o.id) {
                    await client.query('UPDATE sim_opciones SET texto = $1, es_correcta = $2, orden = $3 WHERE id = $4 AND pregunta_id = $5',
                        [o.texto.trim(), !!o.esCorrecta, i + 1, o.id, id])
                } else {
                    await client.query('INSERT INTO sim_opciones (pregunta_id, texto, es_correcta, orden) VALUES ($1, $2, $3, $4)',
                        [id, o.texto.trim(), !!o.esCorrecta, i + 1])
                }
            }
        }
        await client.query('COMMIT')

        const r = await pool.query(
            `SELECT p.*, (SELECT json_agg(json_build_object('id', o.id, 'texto', o.texto, 'es_correcta', o.es_correcta, 'orden', o.orden) ORDER BY o.orden)
                          FROM sim_opciones o WHERE o.pregunta_id = p.id) AS opciones
             FROM sim_preguntas p WHERE p.id = $1`, [id])
        res.json({ success: true, data: { pregunta: r.rows[0] } })
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        console.error('❌ simulador/admin/actualizarPregunta:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    } finally {
        client.release()
    }
}

// POST /simulador/admin/preguntas/reasignar-area  { preguntaIds: [], areaId }
const adminReasignarArea = async (req, res) => {
    try {
        const { preguntaIds, areaId } = req.body
        if (!Array.isArray(preguntaIds) || preguntaIds.length === 0 || !areaId) {
            return res.status(400).json({ success: false, message: 'preguntaIds y areaId son requeridos' })
        }
        const r = await pool.query(
            `UPDATE sim_preguntas p SET area_id = a.id, actualizada_en = now()
             FROM sim_areas a WHERE a.id = $2 AND a.carrera = p.carrera AND p.id = ANY($1) RETURNING p.id`,
            [preguntaIds, parseInt(areaId)]
        )
        res.json({ success: true, data: { actualizadas: r.rows.length } })
    } catch (error) {
        console.error('❌ simulador/admin/reasignarArea:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// GET /simulador/admin/areas   |  POST /simulador/admin/areas  { carrera, nombre, slug?, color?, orden? }
// PATCH /simulador/admin/areas/:id
const adminListarAreas = async (req, res) => {
    try {
        const r = await pool.query(
            `SELECT a.*, COUNT(q.id) AS preguntas FROM sim_areas a
             LEFT JOIN sim_preguntas q ON q.area_id = a.id AND q.activa
             GROUP BY a.id ORDER BY a.carrera, a.orden, a.nombre`
        )
        res.json({ success: true, data: { areas: r.rows } })
    } catch (error) {
        console.error('❌ simulador/admin/areas:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

const slugify = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

const adminCrearArea = async (req, res) => {
    try {
        const { carrera, nombre, slug, color, orden = 0 } = req.body
        if (!CARRERAS.includes(carrera) || !nombre?.trim()) {
            return res.status(400).json({ success: false, message: 'carrera y nombre son requeridos' })
        }
        const r = await pool.query(
            `INSERT INTO sim_areas (carrera, nombre, slug, color, orden) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (carrera, slug) DO UPDATE SET nombre = EXCLUDED.nombre, color = EXCLUDED.color, orden = EXCLUDED.orden, activa = true
             RETURNING *`,
            [carrera, nombre.trim(), slug || slugify(nombre), color || null, parseInt(orden) || 0]
        )
        res.status(201).json({ success: true, data: { area: r.rows[0] } })
    } catch (error) {
        console.error('❌ simulador/admin/crearArea:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

const adminActualizarArea = async (req, res) => {
    try {
        const { nombre, color, orden, activa } = req.body
        const sets = []
        const vals = []
        const add = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`) }
        if (nombre !== undefined) add('nombre', nombre.trim())
        if (color !== undefined) add('color', color || null)
        if (orden !== undefined) add('orden', parseInt(orden) || 0)
        if (activa !== undefined) add('activa', !!activa)
        if (!sets.length) return res.status(400).json({ success: false, message: 'Nada que actualizar' })
        vals.push(parseInt(req.params.id))
        const r = await pool.query(`UPDATE sim_areas SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals)
        if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'Área no encontrada' })
        res.json({ success: true, data: { area: r.rows[0] } })
    } catch (error) {
        console.error('❌ simulador/admin/actualizarArea:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// GET /simulador/admin/estudiantes/:usuarioId/progreso?carrera=  — vista admin del progreso de un alumno
const adminProgresoEstudiante = async (req, res) => {
    try {
        const u = await pool.query('SELECT id, email, nombre_completo, nombre_usuario, tipo_usuario FROM perfiles_usuario WHERE id = $1', [req.params.usuarioId])
        if (u.rows.length === 0) return res.status(404).json({ success: false, message: 'Usuario no encontrado' })
        const fakeReq = { query: { carrera: req.query.carrera }, user: u.rows[0] }
        getProgreso(fakeReq, res)
    } catch (error) {
        console.error('❌ simulador/admin/progresoEstudiante:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

module.exports = {
    CARRERAS,
    getCarreras,
    getAreas,
    getProgreso,
    getSimulacrosOrigen,
    crearSesion,
    getSesionEnCurso,
    getSesion,
    responder,
    saltar,
    marcar,
    finalizar,
    abandonar,
    getHistorial,
    adminResumen,
    adminListarPreguntas,
    adminActualizarPregunta,
    adminReasignarArea,
    adminListarAreas,
    adminCrearArea,
    adminActualizarArea,
    adminProgresoEstudiante
}
