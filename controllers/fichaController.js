// controllers/fichaController.js
// Ficha del estudiante (admin): todo lo que el alumno ha hecho en la plataforma en una sola vista.
// Cursos y pagos, actividad día a día, clases vistas, simulacros (legacy) con detalle de intento,
// entrenador (sesiones, mapa de dominio, racha), biblioteca, cronograma, plan de estudio y accesos.
const pool = require('../config/database')
const sesiones = require('../config/sesiones')
const { TZ, CARRERA_LABEL } = require('./simuladorHelpers')
const entrenador = require('./entrenadorController')

const n = (v) => (v === null || v === undefined ? 0 : parseInt(v))
const f = (v) => (v === null || v === undefined ? null : parseFloat(v))

// GET /ficha/:usuarioId
const getFicha = async (req, res) => {
    try {
        const id = req.params.usuarioId
        const u = (await pool.query(
            `SELECT id, email, nombre_completo, nombre_usuario, telefono, avatar_url, tipo_usuario, activo, fecha_registro, ultima_conexion, email_verificado, proveedor_auth
             FROM perfiles_usuario WHERE id = $1`, [id]
        )).rows[0]
        if (!u) return res.status(404).json({ success: false, message: 'Usuario no encontrado' })

        const [insc, actividad, clasesR, ultimasClases, intentos, sesR, statsR, lect, cron, plan, acc, disp, carrerasR] = await Promise.all([
            // Cursos: inscripción, estado, avance
            pool.query(
                `SELECT i.id AS inscripcion_id, c.id AS curso_id, c.titulo, c.es_gratuito, c.activo AS curso_activo, i.estado_pago, i.acceso_activo, i.fecha_inscripcion, i.fecha_habilitacion,
                        (SELECT COUNT(*) FROM clases cl JOIN modulos m ON m.id = cl.modulo_id WHERE m.curso_id = c.id) AS total_clases,
                        (SELECT COUNT(*) FROM progreso_clases pc JOIN clases cl ON cl.id = pc.clase_id JOIN modulos m ON m.id = cl.modulo_id WHERE m.curso_id = c.id AND pc.usuario_id = i.usuario_id AND pc.completada) AS clases_completadas,
                        (SELECT COUNT(*) FROM progreso_clases pc JOIN clases cl ON cl.id = pc.clase_id JOIN modulos m ON m.id = cl.modulo_id WHERE m.curso_id = c.id AND pc.usuario_id = i.usuario_id) AS clases_vistas,
                        (SELECT MIN(pc.fecha_ultima_vista) FROM progreso_clases pc JOIN clases cl ON cl.id = pc.clase_id JOIN modulos m ON m.id = cl.modulo_id WHERE m.curso_id = c.id AND pc.usuario_id = i.usuario_id) AS primera_clase,
                        (SELECT MAX(pc.fecha_ultima_vista) FROM progreso_clases pc JOIN clases cl ON cl.id = pc.clase_id JOIN modulos m ON m.id = cl.modulo_id WHERE m.curso_id = c.id AND pc.usuario_id = i.usuario_id) AS ultima_clase,
                        (SELECT COUNT(*) FROM intentos_simulacro s JOIN simulacros sm ON sm.id = s.simulacro_id WHERE sm.curso_id = c.id AND s.usuario_id = i.usuario_id) AS intentos,
                        (SELECT ROUND(AVG(s.puntaje), 1) FROM intentos_simulacro s JOIN simulacros sm ON sm.id = s.simulacro_id WHERE sm.curso_id = c.id AND s.usuario_id = i.usuario_id) AS promedio
                 FROM inscripciones i JOIN cursos c ON c.id = i.curso_id
                 WHERE i.usuario_id = $1 ORDER BY i.fecha_inscripcion DESC`, [id]),
            // Actividad por día (últimos 180 días) uniendo todas las fuentes
            pool.query(
                `WITH ev AS (
                    SELECT (fecha_ultima_vista AT TIME ZONE $2)::date d, 'clases' k, COUNT(*) c FROM progreso_clases WHERE usuario_id = $1 AND fecha_ultima_vista > now() - interval '180 days' GROUP BY 1
                    UNION ALL SELECT (fecha_intento AT TIME ZONE $2)::date, 'simulacros', COUNT(*) FROM intentos_simulacro WHERE usuario_id = $1 AND fecha_intento > now() - interval '180 days' GROUP BY 1
                    UNION ALL SELECT (sp.respondida_en AT TIME ZONE $2)::date, 'preguntas', COUNT(*) FROM sim_sesion_preguntas sp JOIN sim_sesiones s ON s.id = sp.sesion_id WHERE s.usuario_id = $1 AND sp.respondida_en > now() - interval '180 days' GROUP BY 1
                    UNION ALL SELECT (ultima_vez AT TIME ZONE $2)::date, 'lecturas', COUNT(*) FROM biblioteca_lecturas WHERE usuario_id = $1 AND ultima_vez > now() - interval '180 days' GROUP BY 1
                    UNION ALL SELECT (visto_en AT TIME ZONE $2)::date, 'accesos', COUNT(*) FROM sesion_ips WHERE usuario_id = $1 AND visto_en > now() - interval '180 days' GROUP BY 1
                    UNION ALL SELECT (creada_en AT TIME ZONE $2)::date, 'logins', COUNT(*) FROM sesiones_usuario WHERE usuario_id = $1 AND creada_en > now() - interval '180 days' GROUP BY 1
                 )
                 SELECT d, json_object_agg(k, c) AS detalle, SUM(c) AS total FROM ev GROUP BY d ORDER BY d`, [id, TZ]),
            // Clases por curso/módulo con estado (para el desglose)
            pool.query(
                `SELECT c.id AS curso_id, m.id AS modulo_id, m.titulo AS modulo, m.orden AS modulo_orden,
                        COUNT(cl.id) AS total, COUNT(pc.id) FILTER (WHERE pc.completada) AS completadas, COUNT(pc.id) AS vistas,
                        ROUND(AVG(pc."porcentajeVisto") FILTER (WHERE pc.id IS NOT NULL)) AS pct_promedio
                 FROM inscripciones i JOIN cursos c ON c.id = i.curso_id
                 JOIN modulos m ON m.curso_id = c.id JOIN clases cl ON cl.modulo_id = m.id
                 LEFT JOIN progreso_clases pc ON pc.clase_id = cl.id AND pc.usuario_id = i.usuario_id
                 WHERE i.usuario_id = $1 GROUP BY c.id, m.id ORDER BY c.id, m.orden`, [id]),
            pool.query(
                `SELECT cl.id, cl.titulo, m.titulo AS modulo, c.titulo AS curso, pc."porcentajeVisto" AS pct, pc.completada, pc.fecha_ultima_vista
                 FROM progreso_clases pc JOIN clases cl ON cl.id = pc.clase_id JOIN modulos m ON m.id = cl.modulo_id JOIN cursos c ON c.id = m.curso_id
                 WHERE pc.usuario_id = $1 ORDER BY pc.fecha_ultima_vista DESC LIMIT 15`, [id]),
            // Simulacros legacy: cada intento
            pool.query(
                `SELECT s.id, s.simulacro_id, sm.titulo, c.titulo AS curso, s.puntaje, s.total_preguntas, s.respuestas_correctas, s.tiempo_empleado_minutos, s.fecha_intento, s.completado,
                        sm.modo_evaluacion, sm.modo_estudio
                 FROM intentos_simulacro s JOIN simulacros sm ON sm.id = s.simulacro_id LEFT JOIN cursos c ON c.id = sm.curso_id
                 WHERE s.usuario_id = $1 ORDER BY s.fecha_intento DESC LIMIT 100`, [id]),
            // Entrenador: sesiones
            pool.query(
                `SELECT id, carrera, modo, origen, estado, total_preguntas, respondidas, correctas, puntaje, tiempo_empleado_seg, iniciada_en, finalizada_en, config
                 FROM sim_sesiones WHERE usuario_id = $1 ORDER BY iniciada_en DESC LIMIT 60`, [id]),
            pool.query('SELECT xp, racha_dias, mejor_racha, ultimo_dia_activo, datos FROM sim_usuario_stats WHERE usuario_id = $1', [id]),
            // Biblioteca
            pool.query(
                `SELECT l.material_id, m.titulo, c.titulo AS curso, l.ultima_pagina, l.total_paginas, l.pagina_maxima, l.segundos_lectura, l.aperturas, l.completado, l.primera_vez, l.ultima_vez,
                        (SELECT COUNT(*) FROM biblioteca_notas bn WHERE bn.usuario_id = l.usuario_id AND bn.material_id = l.material_id) AS notas
                 FROM biblioteca_lecturas l JOIN materiales m ON m.id = l.material_id LEFT JOIN cursos c ON c.id = m.curso_id
                 WHERE l.usuario_id = $1 ORDER BY l.ultima_vez DESC`, [id]),
            // Cronograma: al día vs atrasado por curso
            pool.query(
                `SELECT cr.id AS cronograma_id, cr.curso_id, cr.titulo, cr.fecha_examen,
                        COUNT(it.id) AS total,
                        COUNT(it.id) FILTER (WHERE it.fecha <= (now() AT TIME ZONE $2)::date) AS vencidos,
                        COUNT(it.id) FILTER (WHERE it.fecha <= (now() AT TIME ZONE $2)::date AND (COALESCE(pc.completada, false) OR mk.item_id IS NOT NULL)) AS hechos_a_tiempo,
                        COUNT(it.id) FILTER (WHERE COALESCE(pc.completada, false) OR mk.item_id IS NOT NULL) AS hechos
                 FROM cronogramas cr JOIN inscripciones i ON i.curso_id = cr.curso_id AND i.usuario_id = $1
                 JOIN cronograma_items it ON it.cronograma_id = cr.id
                 LEFT JOIN progreso_clases pc ON pc.clase_id = it.clase_id AND pc.usuario_id = $1
                 LEFT JOIN cronograma_marcas mk ON mk.item_id = it.id AND mk.usuario_id = $1
                 WHERE cr.activo AND cr.publicado GROUP BY cr.id`, [id, TZ]),
            pool.query(
                `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE hecho) AS hechos, MAX(actualizado_en) AS ultimo FROM plan_objetivos WHERE usuario_id = $1`, [id]),
            // Accesos: sesiones (últimas 30) y resumen
            pool.query(
                `SELECT s.id, s.proveedor, host(s.ip) AS ip, s.ciudad, s.pais, s.creada_en, s.ultima_actividad, s.revocada_en, s.motivo, d.nombre AS dispositivo, d.tipo AS dispositivo_tipo
                 FROM sesiones_usuario s LEFT JOIN dispositivos_usuario d ON d.id = s.dispositivo_id
                 WHERE s.usuario_id = $1 ORDER BY s.creada_en DESC LIMIT 30`, [id]),
            pool.query(
                `SELECT COUNT(*) FILTER (WHERE revocado_en IS NULL) AS activos, COUNT(*) AS total,
                        string_agg(DISTINCT ultima_ciudad, ', ') FILTER (WHERE ultima_ciudad IS NOT NULL AND ultima_ciudad <> 'Red local') AS ciudades
                 FROM dispositivos_usuario WHERE usuario_id = $1`, [id]),
            // Carreras del alumno (para el mapa de dominio)
            pool.query(
                `SELECT DISTINCT cc.carrera FROM inscripciones i JOIN sim_cursos_carrera cc ON cc.curso_id = i.curso_id
                 WHERE i.usuario_id = $1 AND i.estado_pago IN ('habilitado', 'pagado') AND COALESCE(i.acceso_activo, true)`, [id])
        ])

        // Mapa de dominio por carrera (reutiliza el cálculo del entrenador)
        const cursosIds = insc.rows.filter(r => r.estado_pago === 'habilitado' && r.acceso_activo !== false).map(r => r.curso_id)
        const mapas = {}
        for (const { carrera } of carrerasR.rows) {
            try {
                const m = await entrenador.calcularMapa(id, carrera, cursosIds)
                mapas[carrera] = {
                    label: CARRERA_LABEL[carrera], resumen: m.resumen,
                    areas: m.areas.map(a => ({ id: a.id, nombre: a.nombre, nivel: a.nivel, acierto: a.acierto, vistas: a.vistas, total: a.total, cobertura: a.cobertura, color: a.color }))
                }
            } catch (e) { console.error('ficha mapa', carrera, e.message) }
        }

        // Métricas de compromiso
        const dias = actividad.rows
        const primeraActividad = dias[0]?.d || null
        const hoy = new Date()
        const diasActivos30 = dias.filter(x => (hoy - new Date(x.d)) / 86400000 <= 30).length
        const diasActivos90 = dias.filter(x => (hoy - new Date(x.d)) / 86400000 <= 90).length
        const segLectura = lect.rows.reduce((a, r) => a + n(r.segundos_lectura), 0)
        const segEntrenador = sesR.rows.reduce((a, r) => a + n(r.tiempo_empleado_seg), 0)
        const minSimulacros = intentos.rows.reduce((a, r) => a + n(r.tiempo_empleado_minutos), 0)
        const st = statsR.rows[0]
        const ultimaActividad = [
            acc.rows[0]?.ultima_actividad, u.ultima_conexion, intentos.rows[0]?.fecha_intento, sesR.rows[0]?.iniciada_en, lect.rows[0]?.ultima_vez, ultimasClases.rows[0]?.fecha_ultima_vista
        ].filter(Boolean).map(d => new Date(d)).sort((a, b) => b - a)[0] || null

        res.json({ success: true, data: {
            usuario: {
                id: u.id, email: u.email, nombre: u.nombre_completo, usuario: u.nombre_usuario, telefono: u.telefono, avatarUrl: u.avatar_url, rol: u.tipo_usuario, activo: u.activo,
                registro: u.fecha_registro, ultimaConexion: u.ultima_conexion, emailVerificado: u.email_verificado, proveedor: u.proveedor_auth
            },
            resumen: {
                ultimaActividad, primeraActividad,
                diasActivos30, diasActivos90, diasActivosTotal: dias.length,
                horasEstudio: Math.round(((segLectura + segEntrenador) / 3600 + minSimulacros / 60) * 10) / 10,
                minutosLectura: Math.round(segLectura / 60), minutosEntrenador: Math.round(segEntrenador / 60), minutosSimulacros: minSimulacros,
                clasesCompletadas: insc.rows.reduce((a, r) => a + n(r.clases_completadas), 0),
                intentos: insc.rows.reduce((a, r) => a + n(r.intentos), 0), sesionesEntrenador: sesR.rows.filter(s => s.estado === 'finalizada').length,
                preguntasEntrenador: sesR.rows.reduce((a, r) => a + n(r.respondidas), 0),
                materialesLeidos: lect.rows.length,
                xp: n(st?.xp), racha: n(st?.racha_dias), mejorRacha: n(st?.mejor_racha),
                enLinea: acc.rows[0] && !acc.rows[0].revocada_en && (Date.now() - new Date(acc.rows[0].ultima_actividad).getTime()) < sesiones.ONLINE_MIN * 60 * 1000,
                dispositivos: n(disp.rows[0]?.activos), ciudades: disp.rows[0]?.ciudades || null
            },
            cursos: insc.rows.map(r => ({
                inscripcionId: r.inscripcion_id, cursoId: r.curso_id, titulo: r.titulo, esGratuito: r.es_gratuito, cursoActivo: r.curso_activo,
                estadoPago: r.estado_pago, accesoActivo: r.acceso_activo, fechaInscripcion: r.fecha_inscripcion, fechaHabilitacion: r.fecha_habilitacion,
                totalClases: n(r.total_clases), clasesCompletadas: n(r.clases_completadas), clasesVistas: n(r.clases_vistas),
                primeraClase: r.primera_clase, ultimaClase: r.ultima_clase, intentos: n(r.intentos), promedio: f(r.promedio),
                modulos: clasesR.rows.filter(m => m.curso_id === r.curso_id).map(m => ({ id: m.modulo_id, titulo: m.modulo, total: n(m.total), completadas: n(m.completadas), vistas: n(m.vistas), pctPromedio: n(m.pct_promedio) })),
                cronograma: cron.rows.filter(c => c.curso_id === r.curso_id).map(c => ({ id: c.cronograma_id, titulo: c.titulo, fechaExamen: c.fecha_examen, total: n(c.total), vencidos: n(c.vencidos), hechosATiempo: n(c.hechos_a_tiempo), hechos: n(c.hechos), atrasados: n(c.vencidos) - n(c.hechos_a_tiempo) }))[0] || null
            })),
            actividad: dias.map(x => ({ fecha: x.d, total: n(x.total), detalle: x.detalle })),
            ultimasClases: ultimasClases.rows.map(r => ({ id: r.id, titulo: r.titulo, modulo: r.modulo, curso: r.curso, pct: n(r.pct), completada: r.completada, fecha: r.fecha_ultima_vista })),
            simulacros: intentos.rows.map(r => ({
                id: r.id, simulacroId: r.simulacro_id, titulo: r.titulo, curso: r.curso, puntaje: f(r.puntaje), total: n(r.total_preguntas), correctas: n(r.respuestas_correctas),
                minutos: n(r.tiempo_empleado_minutos), fecha: r.fecha_intento, completado: r.completado, modo: r.modo_evaluacion, modoEstudio: r.modo_estudio
            })),
            entrenador: {
                sesiones: sesR.rows.map(s => ({
                    id: s.id, carrera: s.carrera, modo: s.modo, origen: s.origen, estado: s.estado, total: n(s.total_preguntas), respondidas: n(s.respondidas), correctas: n(s.correctas),
                    puntaje: f(s.puntaje), segundos: n(s.tiempo_empleado_seg), iniciadaEn: s.iniciada_en, finalizadaEn: s.finalizada_en, areaNombre: s.config?.areaNombre || null, reto: s.config?.reto || null
                })),
                mapas
            },
            biblioteca: lect.rows.map(r => ({
                materialId: r.material_id, titulo: r.titulo, curso: r.curso, ultimaPagina: n(r.ultima_pagina), totalPaginas: n(r.total_paginas), paginaMaxima: n(r.pagina_maxima),
                porcentaje: r.total_paginas ? Math.min(100, Math.round((100 * n(r.pagina_maxima)) / n(r.total_paginas))) : 0,
                minutos: Math.round(n(r.segundos_lectura) / 60), aperturas: n(r.aperturas), completado: r.completado, primeraVez: r.primera_vez, ultimaVez: r.ultima_vez, notas: n(r.notas)
            })),
            plan: { total: n(plan.rows[0]?.total), hechos: n(plan.rows[0]?.hechos), ultimo: plan.rows[0]?.ultimo || null },
            accesos: acc.rows.map(s => ({
                id: s.id, proveedor: s.proveedor, ip: s.ip, ciudad: s.ciudad, pais: s.pais, creadaEn: s.creada_en, ultimaActividad: s.ultima_actividad, revocadaEn: s.revocada_en, motivo: s.motivo,
                dispositivo: s.dispositivo, dispositivoTipo: s.dispositivo_tipo
            }))
        } })
    } catch (error) {
        console.error('❌ ficha:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// GET /ficha/:usuarioId/simulacros/:intentoId — detalle pregunta por pregunta de un intento legacy
const getIntento = async (req, res) => {
    try {
        const { usuarioId, intentoId } = req.params
        const it = (await pool.query(
            `SELECT s.*, sm.titulo FROM intentos_simulacro s JOIN simulacros sm ON sm.id = s.simulacro_id WHERE s.id = $1 AND s.usuario_id = $2`, [intentoId, usuarioId]
        )).rows[0]
        if (!it) return res.status(404).json({ success: false, message: 'Intento no encontrado' })
        const r = await pool.query(
            `SELECT ru.id, ru.es_correcta, ru.fecha_respuesta, p.id AS pregunta_id, p.enunciado, p.explicacion,
                    (SELECT json_agg(json_build_object('id', o.id, 'texto', o.texto_opcion, 'esCorrecta', o.es_correcta, 'elegida', o.id = ru.opcion_seleccionada_id) ORDER BY o.orden)
                     FROM opciones_respuesta o WHERE o.pregunta_id = p.id) AS opciones,
                    a.nombre AS area
             FROM respuestas_usuario ru JOIN preguntas p ON p.id = ru.pregunta_id
             LEFT JOIN sim_pregunta_origenes so ON so.pregunta_legacy_id = p.id
             LEFT JOIN sim_preguntas sq ON sq.id = so.pregunta_id LEFT JOIN sim_areas a ON a.id = sq.area_id
             WHERE ru.intento_simulacro_id = $1 ORDER BY ru.fecha_respuesta, ru.id`, [intentoId]
        )
        // Acierto por área dentro del intento
        const porArea = {}
        r.rows.forEach(x => { const k = x.area || 'Sin área'; porArea[k] = porArea[k] || { area: k, total: 0, correctas: 0 }; porArea[k].total++; if (x.es_correcta) porArea[k].correctas++ })
        res.json({ success: true, data: {
            intento: { id: it.id, titulo: it.titulo, puntaje: f(it.puntaje), total: n(it.total_preguntas), correctas: n(it.respuestas_correctas), minutos: n(it.tiempo_empleado_minutos), fecha: it.fecha_intento },
            respuestas: r.rows.map(x => ({ id: x.id, preguntaId: x.pregunta_id, enunciado: x.enunciado, explicacion: x.explicacion, esCorrecta: x.es_correcta, area: x.area, opciones: x.opciones || [] })),
            porArea: Object.values(porArea).sort((a, b) => b.total - a.total)
        } })
    } catch (error) {
        console.error('❌ ficha/intento:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

module.exports = { getFicha, getIntento }
