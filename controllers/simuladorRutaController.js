// controllers/simuladorRutaController.js
// Ruta de aprendizaje: unidades → lecciones (bloques de ~10 preguntas), progreso por lección,
// prueba de unidad, XP y racha. Las sesiones de lección/prueba reutilizan el motor de sesiones.
const {
    pool, CARRERAS, CARRERA_LABEL, XP,
    getCursosHabilitados, shuffle, clampInt,
    getPreguntasSesion, formatSesion, getStats, crearSesionConPreguntas
} = require('./simuladorHelpers')

const UMBRAL_COMPLETADA = 70   // % para completar una lección / aprobar prueba
const PREGUNTAS_PRUEBA = 25
const MINUTOS_PRUEBA = 40

const limpiarTitulo = (t) => (t || '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()

// =============================================
// GET /simulador/ruta?carrera=
// =============================================
const getRuta = async (req, res) => {
    try {
        const { carrera } = req.query
        if (!CARRERAS.includes(carrera)) return res.status(400).json({ success: false, message: 'carrera inválida' })
        const userId = req.user.id
        const cursos = await getCursosHabilitados(userId, req.user.tipo_usuario)

        const [unidadesR, leccionesR, stats, enCurso] = await Promise.all([
            pool.query(
                `SELECT u.*, up.prueba_aprobada, up.mejor_prueba, up.intentos_prueba, up.dominada_en
                 FROM sim_ruta_unidades u
                 LEFT JOIN sim_ruta_unidad_progreso up ON up.unidad_id = u.id AND up.usuario_id = $3
                 WHERE u.carrera = $1 AND u.activa AND u.curso_id = ANY($2)
                 ORDER BY u.orden`,
                [carrera, cursos, userId]
            ),
            pool.query(
                `SELECT l.id, l.unidad_id, l.orden, l.titulo, array_length(l.pregunta_ids, 1) AS n_preguntas, l.config,
                        p.estado, p.mejor_acierto, p.intentos, p.completada_en,
                        (SELECT COUNT(*) FROM sim_progreso pr WHERE pr.usuario_id = $2 AND pr.pregunta_id = ANY(l.pregunta_ids) AND pr.ultima_correcta = false) AS errores
                 FROM sim_ruta_lecciones l
                 JOIN sim_ruta_unidades u ON u.id = l.unidad_id
                 LEFT JOIN sim_ruta_progreso p ON p.leccion_id = l.id AND p.usuario_id = $2
                 WHERE u.carrera = $1 AND u.activa AND l.activa
                 ORDER BY u.orden, l.orden`,
                [carrera, userId]
            ),
            getStats(pool, userId),
            pool.query(
                `SELECT * FROM sim_sesiones WHERE usuario_id = $1 AND carrera = $2 AND estado = 'en_curso' ORDER BY iniciada_en DESC LIMIT 1`,
                [userId, carrera]
            )
        ])

        const leccionesPorUnidad = new Map()
        leccionesR.rows.forEach(l => {
            if (!leccionesPorUnidad.has(l.unidad_id)) leccionesPorUnidad.set(l.unidad_id, [])
            leccionesPorUnidad.get(l.unidad_id).push(l)
        })

        let siguiente = null
        let totalLecciones = 0
        let leccionesCompletadas = 0

        const unidades = unidadesR.rows.map(u => {
            const lecciones = (leccionesPorUnidad.get(u.id) || []).map((l, i, arr) => {
                const estado = l.estado || 'pendiente'
                const anterior = arr[i - 1]
                const anteriorOk = !anterior || ['completada', 'dominada'].includes(anterior.estado)
                const disponible = i === 0 || anteriorOk || !!u.prueba_aprobada
                return {
                    id: l.id,
                    orden: l.orden,
                    titulo: l.titulo,
                    nPreguntas: parseInt(l.n_preguntas) || 0,
                    estado: disponible ? estado : 'bloqueada',
                    mejorAcierto: l.mejor_acierto !== null ? parseFloat(l.mejor_acierto) : null,
                    intentos: parseInt(l.intentos) || 0,
                    errores: parseInt(l.errores) || 0,
                    completadaEn: l.completada_en
                }
            })
            const completadas = lecciones.filter(l => ['completada', 'dominada'].includes(l.estado)).length
            const dominadas = lecciones.filter(l => l.estado === 'dominada').length
            totalLecciones += lecciones.length
            leccionesCompletadas += completadas
            const pendiente = lecciones.find(l => l.estado === 'en_curso') || lecciones.find(l => l.estado === 'pendiente')
            if (!siguiente && pendiente) siguiente = { unidadId: u.id, unidadTitulo: limpiarTitulo(u.titulo), leccionId: pendiente.id, leccionTitulo: pendiente.titulo }

            const nPreguntas = lecciones.reduce((s, l) => s + l.nPreguntas, 0)
            return {
                id: u.id,
                orden: u.orden,
                titulo: limpiarTitulo(u.titulo),
                tituloOriginal: u.titulo,
                subtitulo: limpiarTitulo(u.subtitulo),
                tipo: u.tipo,
                color: u.color,
                config: u.config,
                nPreguntas,
                lecciones,
                completadas,
                dominadas,
                progreso: lecciones.length ? Math.round((100 * completadas) / lecciones.length) : 0,
                pruebaAprobada: !!u.prueba_aprobada,
                mejorPrueba: u.mejor_prueba !== null && u.mejor_prueba !== undefined ? parseFloat(u.mejor_prueba) : null,
                intentosPrueba: parseInt(u.intentos_prueba) || 0,
                estado: u.prueba_aprobada ? 'dominada' : completadas === lecciones.length && lecciones.length > 0 ? 'completada' : completadas > 0 ? 'en_curso' : 'pendiente'
            }
        })

        res.json({
            success: true,
            data: {
                carrera,
                carreraLabel: CARRERA_LABEL[carrera],
                stats,
                resumen: {
                    unidades: unidades.length,
                    unidadesDominadas: unidades.filter(u => u.estado === 'dominada').length,
                    lecciones: totalLecciones,
                    leccionesCompletadas,
                    progreso: totalLecciones ? Math.round((100 * leccionesCompletadas) / totalLecciones) : 0,
                    umbral: UMBRAL_COMPLETADA
                },
                siguiente,
                sesionEnCurso: enCurso.rows[0] ? formatSesion(enCurso.rows[0]) : null,
                unidades
            }
        })
    } catch (error) {
        console.error('❌ simulador/ruta:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// Verifica que la lección/unidad pertenece a un curso habilitado del usuario
const cargarLeccion = async (leccionId, userId, rol) => {
    const cursos = await getCursosHabilitados(userId, rol)
    const r = await pool.query(
        `SELECT l.*, u.carrera, u.titulo AS unidad_titulo, u.curso_id
         FROM sim_ruta_lecciones l JOIN sim_ruta_unidades u ON u.id = l.unidad_id
         WHERE l.id = $1 AND l.activa AND u.activa AND u.curso_id = ANY($2)`,
        [leccionId, cursos]
    )
    return r.rows[0] || null
}

// =============================================
// POST /simulador/ruta/lecciones/:id/iniciar   { modo? }  → sesión origen 'leccion'
// =============================================
const iniciarLeccion = async (req, res) => {
    let client = null
    try {
        const leccion = await cargarLeccion(parseInt(req.params.id), req.user.id, req.user.tipo_usuario)
        if (!leccion) return res.status(404).json({ success: false, message: 'Lección no encontrada' })

        // Solo se puede iniciar si está disponible (primera, anterior completada o unidad aprobada)
        const prev = await pool.query(
            `SELECT p.estado, up.prueba_aprobada
             FROM sim_ruta_lecciones l
             LEFT JOIN sim_ruta_progreso p ON p.leccion_id = l.id AND p.usuario_id = $3
             LEFT JOIN sim_ruta_unidad_progreso up ON up.unidad_id = l.unidad_id AND up.usuario_id = $3
             WHERE l.unidad_id = $1 AND l.orden = $2 - 1`,
            [leccion.unidad_id, leccion.orden, req.user.id]
        )
        if (leccion.orden > 1 && prev.rows.length && !['completada', 'dominada'].includes(prev.rows[0].estado) && !prev.rows[0].prueba_aprobada) {
            return res.status(403).json({ success: false, message: 'Completa la lección anterior para desbloquear esta' })
        }

        const modo = req.body?.modo === 'examen' ? 'examen' : 'practica'
        // Preguntas activas de la lección en su orden; las que el usuario falló van primero
        const q = await pool.query(
            `SELECT q.id FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id, ord)
             JOIN sim_preguntas q ON q.id = t.id AND q.activa
             ORDER BY t.ord`,
            [leccion.pregunta_ids]
        )
        if (q.rows.length === 0) return res.status(404).json({ success: false, message: 'La lección no tiene preguntas activas' })

        client = await pool.connect()   // se toma la conexión solo para la transacción (las lecturas van por el pool)
        await client.query('BEGIN')
        const sesion = await crearSesionConPreguntas(client, {
            userId: req.user.id, carrera: leccion.carrera, modo, origen: 'leccion',
            preguntaIds: q.rows.map(r => r.id),
            config: { leccionId: leccion.id, unidadId: leccion.unidad_id, leccionTitulo: leccion.titulo, unidadTitulo: limpiarTitulo(leccion.unidad_titulo), leccionOrden: leccion.orden }
        })
        await client.query(
            `INSERT INTO sim_ruta_progreso (usuario_id, leccion_id, estado) VALUES ($1, $2, 'en_curso')
             ON CONFLICT (usuario_id, leccion_id) DO UPDATE SET actualizado_en = now()`,
            [req.user.id, leccion.id]
        )
        await client.query('COMMIT')

        const preguntas = await getPreguntasSesion(pool, sesion, false)
        res.status(201).json({ success: true, data: { sesion: formatSesion(sesion), preguntas } })
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {})
        console.error('❌ simulador/ruta/iniciarLeccion:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    } finally {
        if (client) client.release()
    }
}

// =============================================
// POST /simulador/ruta/unidades/:id/prueba  → examen de 25 preguntas de la unidad, 40 min
// =============================================
const iniciarPruebaUnidad = async (req, res) => {
    let client = null
    try {
        const cursos = await getCursosHabilitados(req.user.id, req.user.tipo_usuario)
        const u = await pool.query(
            `SELECT * FROM sim_ruta_unidades WHERE id = $1 AND activa AND curso_id = ANY($2)`,
            [parseInt(req.params.id), cursos]
        )
        if (u.rows.length === 0) return res.status(404).json({ success: false, message: 'Unidad no encontrada' })
        const unidad = u.rows[0]

        const q = await pool.query(
            `SELECT DISTINCT q.id FROM sim_ruta_lecciones l
             JOIN sim_preguntas q ON q.id = ANY(l.pregunta_ids) AND q.activa
             WHERE l.unidad_id = $1 AND l.activa`,
            [unidad.id]
        )
        if (q.rows.length === 0) return res.status(404).json({ success: false, message: 'La unidad no tiene preguntas' })
        const n = Math.min(PREGUNTAS_PRUEBA, q.rows.length)
        const preguntaIds = shuffle(q.rows.map(r => r.id)).slice(0, n)

        client = await pool.connect()   // se toma la conexión solo para la transacción (las lecturas van por el pool)
        await client.query('BEGIN')
        const sesion = await crearSesionConPreguntas(client, {
            userId: req.user.id, carrera: unidad.carrera, modo: 'examen', origen: 'prueba_unidad',
            preguntaIds, tiempoLimiteSeg: MINUTOS_PRUEBA * 60,
            config: { unidadId: unidad.id, unidadTitulo: limpiarTitulo(unidad.titulo) }
        })
        await client.query('COMMIT')
        const preguntas = await getPreguntasSesion(pool, sesion, false)
        res.status(201).json({ success: true, data: { sesion: formatSesion(sesion), preguntas } })
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {})
        console.error('❌ simulador/ruta/prueba:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    } finally {
        if (client) client.release()
    }
}

// =============================================
// Hook llamado por finalizar(): actualiza progreso de lección/unidad y devuelve bonus de XP
// =============================================
const aplicarResultadoRuta = async (client, userId, sesion, { correctas, total, puntaje }) => {
    const bonus = []
    const cfg = sesion.config || {}
    const aprobado = puntaje >= UMBRAL_COMPLETADA
    const perfecto = correctas === total

    if (sesion.origen === 'leccion' && cfg.leccionId) {
        const prev = await client.query('SELECT estado, mejor_acierto FROM sim_ruta_progreso WHERE usuario_id = $1 AND leccion_id = $2', [userId, cfg.leccionId])
        const estadoPrevio = prev.rows[0]?.estado || 'en_curso'
        const yaCompletada = ['completada', 'dominada'].includes(estadoPrevio)
        const nuevoEstado = perfecto ? 'dominada' : aprobado ? 'completada' : (yaCompletada ? estadoPrevio : 'en_curso')
        await client.query(
            `INSERT INTO sim_ruta_progreso (usuario_id, leccion_id, estado, mejor_acierto, intentos, completada_en, actualizado_en, datos)
             VALUES ($1, $2, $3, $4, 1, CASE WHEN $5 THEN now() END, now(), $6)
             ON CONFLICT (usuario_id, leccion_id) DO UPDATE SET
                estado = CASE WHEN EXCLUDED.estado = 'dominada' OR sim_ruta_progreso.estado = 'dominada' THEN 'dominada'
                              WHEN EXCLUDED.estado = 'completada' OR sim_ruta_progreso.estado = 'completada' THEN 'completada'
                              ELSE 'en_curso' END,
                mejor_acierto = GREATEST(COALESCE(sim_ruta_progreso.mejor_acierto, 0), EXCLUDED.mejor_acierto),
                intentos = sim_ruta_progreso.intentos + 1,
                completada_en = COALESCE(sim_ruta_progreso.completada_en, EXCLUDED.completada_en),
                actualizado_en = now(),
                datos = sim_ruta_progreso.datos || EXCLUDED.datos`,
            [userId, cfg.leccionId, nuevoEstado, puntaje, aprobado, JSON.stringify({ ultimaSesionId: sesion.id, ultimoPuntaje: puntaje })]
        )
        if (aprobado && !yaCompletada) bonus.push({ motivo: 'Lección completada', xp: XP.leccionCompletada })
        if (perfecto) bonus.push({ motivo: 'Lección perfecta', xp: XP.leccionPerfecta })

        // ¿Se completó toda la unidad?
        const u = await client.query(
            `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE p.estado IN ('completada','dominada')) AS ok
             FROM sim_ruta_lecciones l LEFT JOIN sim_ruta_progreso p ON p.leccion_id = l.id AND p.usuario_id = $1
             WHERE l.unidad_id = $2 AND l.activa`,
            [userId, cfg.unidadId]
        )
        const unidadCompleta = parseInt(u.rows[0].total) > 0 && parseInt(u.rows[0].ok) === parseInt(u.rows[0].total)
        return {
            tipo: 'leccion', leccionId: cfg.leccionId, unidadId: cfg.unidadId,
            estadoLeccion: nuevoEstado, aprobado, perfecto, umbral: UMBRAL_COMPLETADA, unidadCompleta, bonus
        }
    }

    if (sesion.origen === 'prueba_unidad' && cfg.unidadId) {
        const prev = await client.query('SELECT prueba_aprobada FROM sim_ruta_unidad_progreso WHERE usuario_id = $1 AND unidad_id = $2', [userId, cfg.unidadId])
        const yaAprobada = !!prev.rows[0]?.prueba_aprobada
        await client.query(
            `INSERT INTO sim_ruta_unidad_progreso (usuario_id, unidad_id, prueba_aprobada, mejor_prueba, intentos_prueba, dominada_en, datos)
             VALUES ($1, $2, $3, $4, 1, CASE WHEN $3 THEN now() END, $5)
             ON CONFLICT (usuario_id, unidad_id) DO UPDATE SET
                prueba_aprobada = sim_ruta_unidad_progreso.prueba_aprobada OR EXCLUDED.prueba_aprobada,
                mejor_prueba = GREATEST(COALESCE(sim_ruta_unidad_progreso.mejor_prueba, 0), EXCLUDED.mejor_prueba),
                intentos_prueba = sim_ruta_unidad_progreso.intentos_prueba + 1,
                dominada_en = COALESCE(sim_ruta_unidad_progreso.dominada_en, EXCLUDED.dominada_en),
                datos = sim_ruta_unidad_progreso.datos || EXCLUDED.datos`,
            [userId, cfg.unidadId, aprobado, puntaje, JSON.stringify({ ultimaSesionId: sesion.id, ultimoPuntaje: puntaje })]
        )
        if (aprobado && !yaAprobada) bonus.push({ motivo: 'Prueba de unidad aprobada', xp: XP.pruebaUnidadAprobada })
        return { tipo: 'prueba_unidad', unidadId: cfg.unidadId, aprobado, umbral: UMBRAL_COMPLETADA, bonus }
    }
    return { tipo: sesion.origen, bonus }
}

// =============================================
// GET /simulador/stats  — XP, nivel, racha (cabecera)
// =============================================
const getStatsUsuario = async (req, res) => {
    try {
        res.json({ success: true, data: { stats: await getStats(pool, req.user.id) } })
    } catch (error) {
        console.error('❌ simulador/stats:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// ADMIN: regenerar ruta (nuevos simulacros legacy → nuevas unidades) sin tocar las existentes
// =============================================
const adminRegenerarRuta = async (req, res) => {
    try {
        const fs = require('fs')
        const path = require('path')
        const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '002_simulador_ruta_aprendizaje.sql'), 'utf8')
        await pool.query(sql)
        const r = await pool.query(`SELECT carrera, COUNT(DISTINCT u.id) unidades, COUNT(l.id) lecciones FROM sim_ruta_unidades u LEFT JOIN sim_ruta_lecciones l ON l.unidad_id = u.id GROUP BY carrera`)
        res.json({ success: true, data: { ruta: r.rows } })
    } catch (error) {
        console.error('❌ simulador/admin/regenerarRuta:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

module.exports = { getRuta, iniciarLeccion, iniciarPruebaUnidad, aplicarResultadoRuta, getStatsUsuario, adminRegenerarRuta, clampInt }