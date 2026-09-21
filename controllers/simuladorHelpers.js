// controllers/simuladorHelpers.js
// Helpers compartidos por simuladorController (sesiones libres) y simuladorRutaController (ruta de aprendizaje)
const pool = require('../config/database')

const CARRERAS = ['medicina', 'odontologia', 'enfermeria']
const CARRERA_LABEL = { medicina: 'Medicina', odontologia: 'Odontología', enfermeria: 'Enfermería' }
const GRACIA_TIEMPO_SEG = 120
const TZ = 'America/Guayaquil'

// XP
const XP = {
    correcta: 10,
    incorrecta: 2,
    leccionCompletada: 50,
    leccionPerfecta: 25,
    pruebaUnidadAprobada: 100,
    sesionLibreFinalizada: 20,
    sesionDia: 30,
    metaDiaria: 40,
    diagnostico: 50,
    entrenamientoArea: 20,
    examenReal: 80,
    rachaMuerteSubita: 3,
    contrarreloj: 15
}
const nivelDeXp = (xp) => Math.floor(Math.sqrt(Math.max(0, xp) / 100)) + 1
const xpParaNivel = (nivel) => Math.pow(nivel - 1, 2) * 100

// Cursos en los que el usuario está dado de alta (inscripción habilitada + acceso activo). Admin/instructor: todos.
// Los cursos gratuitos NO se incluyen por el solo hecho de ser gratuitos: al inscribirse se crea la inscripción
// habilitada, así que basta con exigir inscripción. Así el entrenador y el plan quedan atados al curso real del alumno.
// Se cachea 60 s en memoria: es la consulta previa de casi todos los endpoints del simulador.
const CURSOS_CACHE_TTL_MS = 60 * 1000
const cursosCache = new Map()

const getCursosHabilitados = async (userId, rol) => {
    const key = `${rol}:${userId}`
    const hit = cursosCache.get(key)
    if (hit && hit.expira > Date.now()) return hit.cursos
    const cursos = await consultarCursosHabilitados(userId, rol)
    cursosCache.set(key, { cursos, expira: Date.now() + CURSOS_CACHE_TTL_MS })
    if (cursosCache.size > 5000) cursosCache.clear()
    return cursos
}

const consultarCursosHabilitados = async (userId, rol) => {
    if (rol === 'admin' || rol === 'instructor') {
        const r = await pool.query('SELECT curso_id FROM sim_cursos_carrera')
        return r.rows.map(x => x.curso_id)
    }
    const r = await pool.query(
        `SELECT c.id
         FROM cursos c
         JOIN sim_cursos_carrera cc ON cc.curso_id = c.id
         JOIN inscripciones i ON i.curso_id = c.id AND i.usuario_id = $1
         WHERE c.activo = true
           AND i.estado_pago IN ('habilitado', 'pagado')
           AND COALESCE(i.acceso_activo, true) = true`,
        [userId]
    )
    return r.rows.map(x => x.id)
}

// Opciones de modo comunes a toda sesión nueva (práctica/examen + tiempo + reto + filtros)
const DIFICULTADES = { facil: 1, media: 2, dificil: 3 }
const opcionesSesion = (body = {}, numPreguntas = 20) => {
    const tiempoPorPreguntaSeg = clampInt(body.tiempoPorPreguntaSeg, 20, 600, null)
    const tiempoLimiteMin = clampInt(body.tiempoLimiteMin, 1, 300, null)
    const muerteSubita = !!body.muerteSubita
    const dificultad = DIFICULTADES[body.dificultad] || null
    const mostrarEstadisticas = body.mostrarEstadisticas !== false
    // Con tiempo por pregunta el servidor también limita el total (n × t + gracia) por si el cliente se desconecta
    const tiempoLimiteSeg = tiempoLimiteMin ? tiempoLimiteMin * 60 : tiempoPorPreguntaSeg ? tiempoPorPreguntaSeg * numPreguntas + 60 : null
    const reto = muerteSubita ? 'muerte_subita' : tiempoPorPreguntaSeg ? 'contrarreloj' : tiempoLimiteMin ? 'tiempo_total' : 'libre'
    return {
        tiempoLimiteSeg,
        config: { reto, tiempoPorPreguntaSeg, tiempoLimiteMin, muerteSubita, dificultad: body.dificultad && DIFICULTADES[body.dificultad] ? body.dificultad : 'mixta', mostrarEstadisticas },
        dificultad
    }
}

const shuffle = (arr) => {
    const a = [...arr]
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]]
    }
    return a
}

const clampInt = (v, min, max, def) => {
    const n = parseInt(v, 10)
    if (isNaN(n)) return def
    return Math.min(max, Math.max(min, n))
}

const estadoArea = (acierto, cobertura) => {
    if (acierto === null || cobertura < 5) return 'sin_datos'
    if (acierto < 60) return 'debil'
    if (acierto < 80) return 'medio'
    return 'fuerte'
}

const loadSesion = async (client, sesionId, userId) => {
    const r = await client.query('SELECT * FROM sim_sesiones WHERE id = $1 AND usuario_id = $2', [sesionId, userId])
    return r.rows[0] || null
}

const segundosRestantes = (sesion) => {
    if (!sesion.tiempo_limite_seg) return null
    const transcurrido = Math.floor((Date.now() - new Date(sesion.iniciada_en).getTime()) / 1000)
    return Math.max(0, sesion.tiempo_limite_seg - transcurrido)
}

const tiempoAgotado = (sesion) => {
    if (!sesion.tiempo_limite_seg) return false
    const transcurrido = Math.floor((Date.now() - new Date(sesion.iniciada_en).getTime()) / 1000)
    return transcurrido > sesion.tiempo_limite_seg + GRACIA_TIEMPO_SEG
}

// Preguntas de una sesión con opciones en el orden persistido. incluirCorrectas=false → no se expone es_correcta
const getPreguntasSesion = async (client, sesion, incluirCorrectas) => {
    const r = await client.query(
        `SELECT sp.orden, sp.orden_opciones, sp.opcion_id, sp.es_correcta, sp.tiempo_seg, sp.marcada, sp.respondida_en, sp.datos, sp.confianza,
                q.id AS pregunta_id, q.enunciado, q.explicacion, q.imagen_url, q.area_id, q.tema, q.dificultad,
                q.distractor_id, q.distractor_pct, q.acierto_hist,
                a.nombre AS area_nombre,
                (SELECT json_agg(json_build_object('id', o.id, 'texto', o.texto, 'es_correcta', o.es_correcta))
                 FROM sim_opciones o WHERE o.pregunta_id = q.id) AS opciones
         FROM sim_sesion_preguntas sp
         JOIN sim_preguntas q ON q.id = sp.pregunta_id
         LEFT JOIN sim_areas a ON a.id = q.area_id
         WHERE sp.sesion_id = $1
         ORDER BY sp.orden`,
        [sesion.id]
    )
    return r.rows.map(row => {
        const mapa = new Map((row.opciones || []).map(o => [o.id, o]))
        const revelar = incluirCorrectas || (sesion.modo === 'practica' && (row.opcion_id !== null || row.datos?.tiempoAgotado))
        const opciones = row.orden_opciones.map(id => mapa.get(id)).filter(Boolean).map(o => {
            const base = { id: o.id, texto: o.texto }
            if (revelar) base.es_correcta = o.es_correcta
            return base
        })
        return {
            orden: row.orden,
            preguntaId: row.pregunta_id,
            enunciado: row.enunciado,
            imagenUrl: row.imagen_url,
            areaId: row.area_id,
            areaNombre: row.area_nombre,
            tema: row.tema,
            dificultad: row.dificultad,
            opciones,
            opcionSeleccionadaId: row.opcion_id,
            esCorrecta: revelar ? row.es_correcta : null,
            explicacion: revelar ? row.explicacion : null,
            confianza: row.confianza,
            // Estadística histórica (solo al revelar): opción más elegida por otros alumnos y acierto global
            distractor: revelar && row.distractor_id ? { opcionId: row.distractor_id, pct: parseFloat(row.distractor_pct) } : null,
            aciertoGlobal: revelar && row.acierto_hist !== null ? parseFloat(row.acierto_hist) : null,
            tiempoSeg: row.tiempo_seg,
            marcada: row.marcada,
            respondidaEn: row.respondida_en,
            datos: row.datos || {}
        }
    })
}

const formatSesion = (s) => ({
    id: s.id,
    carrera: s.carrera,
    carreraLabel: CARRERA_LABEL[s.carrera],
    modo: s.modo,
    origen: s.origen,
    config: s.config,
    datos: s.datos || {},
    estado: s.estado,
    totalPreguntas: s.total_preguntas,
    respondidas: s.respondidas,
    correctas: s.correctas,
    puntaje: s.puntaje !== null ? parseFloat(s.puntaje) : null,
    tiempoLimiteSeg: s.tiempo_limite_seg,
    tiempoEmpleadoSeg: s.tiempo_empleado_seg,
    segundosRestantes: s.estado === 'en_curso' ? segundosRestantes(s) : null,
    iniciadaEn: s.iniciada_en,
    finalizadaEn: s.finalizada_en,
    ultimaActividad: s.ultima_actividad
})

// Progreso por pregunta con repetición espaciada (SM-2 simplificado) y confianza.
// calidad: 5 = correcta+seguro, 4 = correcta+dudo, 3 = correcta+adivino, 1 = incorrecta, 0 = incorrecta+seguro (error de concepto)
const CONFIANZAS = ['seguro', 'dudo', 'adivino']

// Cálculo SM-2 puro a partir del progreso previo ({ facilidad, intervalo_dias, racha } o null)
const calcularSRS = (prev, esCorrecta, confianza = null) => {
    const conf = CONFIANZAS.includes(confianza) ? confianza : null
    const calidad = esCorrecta ? (conf === 'adivino' ? 3 : conf === 'dudo' ? 4 : 5) : (conf === 'seguro' ? 0 : 1)
    const p = prev || { facilidad: 2.5, intervalo_dias: 0, racha: 0 }
    let facilidad = parseFloat(p.facilidad) || 2.5
    let intervalo
    if (calidad < 3) {
        intervalo = 1
    } else {
        const previo = parseInt(p.intervalo_dias) || 0
        intervalo = previo === 0 ? 1 : previo === 1 ? 3 : Math.round(previo * facilidad)
        if (calidad === 3) intervalo = Math.min(intervalo, 2)       // acertó sin saberlo: no cuenta como sabido
        intervalo = Math.min(intervalo, 120)
    }
    facilidad = Math.max(1.3, Math.min(3.0, facilidad + 0.1 - (5 - calidad) * (0.08 + (5 - calidad) * 0.02)))
    return { calidad, intervalo, facilidad: facilidad.toFixed(2), conf, errorConcepto: calidad === 0, lapso: calidad < 3 ? 1 : 0 }
}

// SQL del upsert de progreso: parámetros [userId, preguntaId, correcta(0/1), esCorrecta, facilidad, intervalo, lapso, errorConcepto, TZ, conf, calidad]
const SQL_UPSERT_PROGRESO = `INSERT INTO sim_progreso (usuario_id, pregunta_id, veces_vista, veces_correcta, racha, ultima_correcta, ultima_vez,
                                   facilidad, intervalo_dias, proxima_revision, lapsos, errores_concepto, ultima_confianza)
         VALUES ($1, $2, 1, $3::int, $3::int, $4, now(), $5::numeric, $6::int, (now() AT TIME ZONE $9)::date + $6::int, $7::int, $8::int, $10)
         ON CONFLICT (usuario_id, pregunta_id) DO UPDATE SET
             veces_vista      = sim_progreso.veces_vista + 1,
             veces_correcta   = sim_progreso.veces_correcta + $3::int,
             racha            = CASE WHEN $4 AND $11::int >= 4 THEN sim_progreso.racha + 1 WHEN $4 THEN sim_progreso.racha ELSE 0 END,
             ultima_correcta  = $4,
             ultima_vez       = now(),
             facilidad        = $5::numeric,
             intervalo_dias   = $6::int,
             proxima_revision = (now() AT TIME ZONE $9)::date + $6::int,
             lapsos           = sim_progreso.lapsos + $7::int,
             errores_concepto = sim_progreso.errores_concepto + $8::int,
             ultima_confianza = $10`
const paramsProgreso = (userId, preguntaId, esCorrecta, srs) => [userId, preguntaId, esCorrecta ? 1 : 0, esCorrecta, srs.facilidad, srs.intervalo, srs.lapso, srs.errorConcepto ? 1 : 0, TZ, srs.conf, srs.calidad]

// Progreso por pregunta con repetición espaciada (SM-2 simplificado) y confianza
const registrarProgreso = async (client, userId, preguntaId, esCorrecta, confianza = null) => {
    const prev = await client.query('SELECT facilidad, intervalo_dias, racha FROM sim_progreso WHERE usuario_id = $1 AND pregunta_id = $2', [userId, preguntaId])
    const srs = calcularSRS(prev.rows[0] || null, esCorrecta, confianza)
    await client.query(SQL_UPSERT_PROGRESO, paramsProgreso(userId, preguntaId, esCorrecta, srs))
    return srs
}

// XP y racha diaria (día según hora de Ecuador). Devuelve stats actualizadas.
const registrarActividad = async (client, userId, xpGanado = 0) => {
    const r = await client.query(
        `INSERT INTO sim_usuario_stats (usuario_id, xp, racha_dias, mejor_racha, ultimo_dia_activo, actualizado_en)
         VALUES ($1, $2, 1, 1, (now() AT TIME ZONE $3)::date, now())
         ON CONFLICT (usuario_id) DO UPDATE SET
             xp = sim_usuario_stats.xp + $2,
             racha_dias = CASE
                 WHEN sim_usuario_stats.ultimo_dia_activo = (now() AT TIME ZONE $3)::date THEN sim_usuario_stats.racha_dias
                 WHEN sim_usuario_stats.ultimo_dia_activo = (now() AT TIME ZONE $3)::date - 1 THEN sim_usuario_stats.racha_dias + 1
                 ELSE 1 END,
             mejor_racha = GREATEST(sim_usuario_stats.mejor_racha, CASE
                 WHEN sim_usuario_stats.ultimo_dia_activo = (now() AT TIME ZONE $3)::date THEN sim_usuario_stats.racha_dias
                 WHEN sim_usuario_stats.ultimo_dia_activo = (now() AT TIME ZONE $3)::date - 1 THEN sim_usuario_stats.racha_dias + 1
                 ELSE 1 END),
             ultimo_dia_activo = (now() AT TIME ZONE $3)::date,
             actualizado_en = now()
         RETURNING xp, racha_dias, mejor_racha, ultimo_dia_activo`,
        [userId, xpGanado, TZ]
    )
    return r.rows[0]
}

const getStats = async (client, userId) => {
    const r = await client.query(
        `SELECT xp, racha_dias, mejor_racha, ultimo_dia_activo,
                (ultimo_dia_activo = (now() AT TIME ZONE $2)::date) AS activo_hoy,
                (ultimo_dia_activo >= (now() AT TIME ZONE $2)::date - 1) AS racha_vigente
         FROM sim_usuario_stats WHERE usuario_id = $1`,
        [userId, TZ]
    )
    const s = r.rows[0] || { xp: 0, racha_dias: 0, mejor_racha: 0, ultimo_dia_activo: null, activo_hoy: false, racha_vigente: false }
    const xp = parseInt(s.xp) || 0
    const nivel = nivelDeXp(xp)
    return {
        xp,
        nivel,
        xpNivelActual: xpParaNivel(nivel),
        xpSiguienteNivel: xpParaNivel(nivel + 1),
        rachaDias: s.racha_vigente ? parseInt(s.racha_dias) : 0,
        mejorRacha: parseInt(s.mejor_racha) || 0,
        activoHoy: !!s.activo_hoy
    }
}

// Resultado detallado de una sesión finalizada
const construirResultado = (sesion, preguntas) => {
    const porArea = {}
    preguntas.forEach(p => {
        const key = p.areaId || 0
        if (!porArea[key]) porArea[key] = { areaId: p.areaId, areaNombre: p.areaNombre || 'Sin área', total: 0, respondidas: 0, correctas: 0, tiempoSeg: 0 }
        porArea[key].total++
        if (p.opcionSeleccionadaId) porArea[key].respondidas++
        if (p.esCorrecta) porArea[key].correctas++
        porArea[key].tiempoSeg += p.tiempoSeg || 0
    })
    const areas = Object.values(porArea).map(a => ({
        ...a,
        acierto: a.total > 0 ? Math.round((1000 * a.correctas) / a.total) / 10 : 0,
        estado: estadoArea(a.total > 0 ? (100 * a.correctas) / a.total : null, a.total)
    }))
    const tiempos = preguntas.filter(p => p.tiempoSeg).map(p => p.tiempoSeg)
    return {
        puntaje: sesion.puntaje !== null ? parseFloat(sesion.puntaje) : null,
        correctas: sesion.correctas,
        incorrectas: sesion.respondidas - sesion.correctas,
        sinResponder: sesion.total_preguntas - sesion.respondidas,
        totalPreguntas: sesion.total_preguntas,
        tiempoEmpleadoSeg: sesion.tiempo_empleado_seg,
        tiempoPromedioPreguntaSeg: tiempos.length ? Math.round(tiempos.reduce((a, b) => a + b, 0) / tiempos.length) : null,
        aprobado: sesion.puntaje !== null ? parseFloat(sesion.puntaje) >= 70 : null,
        porArea: areas,
        marcadas: preguntas.filter(p => p.marcada).map(p => p.preguntaId),
        falladas: preguntas.filter(p => p.opcionSeleccionadaId && !p.esCorrecta).map(p => p.preguntaId),
        xp: sesion.datos?.xp || null,
        ruta: sesion.datos?.ruta || null
    }
}

// Crea una sesión con una lista concreta de preguntas (orden dado) en UNA sola sentencia:
// abandona la sesión en curso, inserta la sesión e inserta sus preguntas con las opciones barajadas en SQL.
// (Antes eran 4 viajes: UPDATE, SELECT opciones, INSERT sesión, INSERT preguntas.)
const crearSesionConPreguntas = async (client, { userId, carrera, modo, origen, config = {}, preguntaIds, tiempoLimiteSeg = null, datos = {} }) => {
    const r = await client.query(
        `WITH ab AS (
            UPDATE sim_sesiones SET estado = 'abandonada', ultima_actividad = now() WHERE usuario_id = $1 AND estado = 'en_curso'
         ), s AS (
            INSERT INTO sim_sesiones (usuario_id, carrera, modo, origen, config, total_preguntas, tiempo_limite_seg, datos)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *
         ), ops AS (
            SELECT o.pregunta_id, array_agg(o.id ORDER BY random()) AS ids
            FROM sim_opciones o WHERE o.pregunta_id = ANY($9::uuid[]) GROUP BY o.pregunta_id
         ), ins AS (
            INSERT INTO sim_sesion_preguntas (sesion_id, pregunta_id, orden, orden_opciones)
            SELECT s.id, t.id, t.ord, COALESCE(ops.ids, '{}'::uuid[])
            FROM s, unnest($9::uuid[]) WITH ORDINALITY AS t(id, ord)
            LEFT JOIN ops ON ops.pregunta_id = t.id
         )
         SELECT * FROM s`,
        [userId, carrera, modo, origen, JSON.stringify(config), preguntaIds.length, tiempoLimiteSeg, JSON.stringify(datos), preguntaIds]
    )
    return r.rows[0]
}

module.exports = {
    pool, CARRERAS, CARRERA_LABEL, GRACIA_TIEMPO_SEG, XP, nivelDeXp, xpParaNivel, CONFIANZAS, TZ,
    getCursosHabilitados, shuffle, clampInt, estadoArea, opcionesSesion, loadSesion, segundosRestantes, tiempoAgotado,
    getPreguntasSesion, formatSesion, registrarProgreso, registrarActividad, getStats, construirResultado,
    crearSesionConPreguntas, calcularSRS, SQL_UPSERT_PROGRESO, paramsProgreso
}
