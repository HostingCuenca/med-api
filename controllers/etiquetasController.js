// controllers/etiquetasController.js
// Etiquetas libres del banco de preguntas (institución, año, tipo de examen…): grupos y valores que crea el admin,
// asignación a preguntas (individual y masiva) y el puente con el editor legacy de simulacros
// (área + etiquetas de cada pregunta legacy vía sim_pregunta_origenes).
const pool = require('../config/database')
const bancoSync = require('../config/bancoSync')

const slugDe = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 60) || 'x'

const SQL_GRUPOS = `
    SELECT g.id, g.nombre, g.slug, g.color, g.orden, g.visible_alumno, g.activo,
           COALESCE(json_agg(json_build_object('id', e.id, 'nombre', e.nombre, 'slug', e.slug, 'descripcion', e.descripcion, 'activa', e.activa,
                                               'preguntas', (SELECT COUNT(*) FROM sim_pregunta_etiquetas pe WHERE pe.etiqueta_id = e.id))
                             ORDER BY e.nombre) FILTER (WHERE e.id IS NOT NULL), '[]') AS etiquetas
    FROM sim_etiqueta_grupos g LEFT JOIN sim_etiquetas e ON e.grupo_id = g.id`

// GET /simulador/etiquetas?todas=1  (alumno: solo grupos visibles y etiquetas activas con preguntas; admin con todas=1: todo)
const listar = async (req, res) => {
    try {
        const todas = req.query.todas === '1' && req.user.tipo_usuario === 'admin'
        const r = await pool.query(`${SQL_GRUPOS} ${todas ? '' : 'WHERE g.activo AND g.visible_alumno AND (e.id IS NULL OR e.activa)'} GROUP BY g.id ORDER BY g.orden, g.nombre`)
        const grupos = r.rows.map(g => ({ ...g, etiquetas: (g.etiquetas || []).map(e => ({ ...e, preguntas: parseInt(e.preguntas) })).filter(e => todas || e.preguntas > 0) }))
        res.json({ success: true, data: { grupos: todas ? grupos : grupos.filter(g => g.etiquetas.length) } })
    } catch (error) {
        console.error('❌ etiquetas/listar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// POST /simulador/admin/etiquetas/grupos { nombre, color?, visibleAlumno? }
const crearGrupo = async (req, res) => {
    try {
        const nombre = String(req.body.nombre || '').trim()
        if (!nombre) return res.status(400).json({ success: false, message: 'nombre es requerido' })
        const r = await pool.query(
            `INSERT INTO sim_etiqueta_grupos (nombre, slug, color, visible_alumno, orden)
             VALUES ($1, $2, COALESCE($3, '#1e40af'), COALESCE($4, true), (SELECT COALESCE(MAX(orden), 0) + 1 FROM sim_etiqueta_grupos)) RETURNING *`,
            [nombre, slugDe(nombre) + '-' + Date.now().toString(36).slice(-4), req.body.color || null, req.body.visibleAlumno]
        )
        res.status(201).json({ success: true, data: { grupo: { ...r.rows[0], etiquetas: [] } } })
    } catch (error) {
        console.error('❌ etiquetas/crearGrupo:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// PATCH /simulador/admin/etiquetas/grupos/:id { nombre?, color?, visibleAlumno?, activo?, orden? }
const actualizarGrupo = async (req, res) => {
    try {
        const b = req.body
        const r = await pool.query(
            `UPDATE sim_etiqueta_grupos SET nombre = COALESCE($2, nombre), color = COALESCE($3, color), visible_alumno = COALESCE($4, visible_alumno),
                    activo = COALESCE($5, activo), orden = COALESCE($6, orden) WHERE id = $1 RETURNING *`,
            [req.params.id, b.nombre?.trim() || null, b.color || null, b.visibleAlumno ?? null, b.activo ?? null, b.orden ?? null]
        )
        if (!r.rows[0]) return res.status(404).json({ success: false, message: 'Grupo no encontrado' })
        res.json({ success: true, data: { grupo: r.rows[0] } })
    } catch (error) {
        console.error('❌ etiquetas/actualizarGrupo:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// DELETE /simulador/admin/etiquetas/grupos/:id  (borra el grupo, sus etiquetas y las asignaciones)
const eliminarGrupo = async (req, res) => {
    try {
        const r = await pool.query('DELETE FROM sim_etiqueta_grupos WHERE id = $1 RETURNING id', [req.params.id])
        if (!r.rows[0]) return res.status(404).json({ success: false, message: 'Grupo no encontrado' })
        res.json({ success: true, message: 'Grupo eliminado' })
    } catch (error) {
        console.error('❌ etiquetas/eliminarGrupo:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// POST /simulador/admin/etiquetas { grupoId, nombre, descripcion? }  → si ya existe (mismo slug) la devuelve
const crear = async (req, res) => {
    try {
        const nombre = String(req.body.nombre || '').trim()
        const grupoId = parseInt(req.body.grupoId)
        if (!nombre || !grupoId) return res.status(400).json({ success: false, message: 'grupoId y nombre son requeridos' })
        const slug = slugDe(nombre)
        const ya = (await pool.query('SELECT * FROM sim_etiquetas WHERE grupo_id = $1 AND slug = $2', [grupoId, slug])).rows[0]
        if (ya) return res.json({ success: true, data: { etiqueta: ya, yaExistia: true } })
        const r = await pool.query(
            'INSERT INTO sim_etiquetas (grupo_id, nombre, slug, descripcion) VALUES ($1, $2, $3, $4) RETURNING *',
            [grupoId, nombre, slug, req.body.descripcion?.trim() || null]
        )
        res.status(201).json({ success: true, data: { etiqueta: r.rows[0] } })
    } catch (error) {
        console.error('❌ etiquetas/crear:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// PATCH /simulador/admin/etiquetas/:id { nombre?, descripcion?, activa?, grupoId? }
const actualizar = async (req, res) => {
    try {
        const b = req.body
        const r = await pool.query(
            `UPDATE sim_etiquetas SET nombre = COALESCE($2, nombre), slug = COALESCE($3, slug), descripcion = COALESCE($4, descripcion),
                    activa = COALESCE($5, activa), grupo_id = COALESCE($6, grupo_id) WHERE id = $1 RETURNING *`,
            [req.params.id, b.nombre?.trim() || null, b.nombre ? slugDe(b.nombre) : null, b.descripcion ?? null, b.activa ?? null, b.grupoId || null]
        )
        if (!r.rows[0]) return res.status(404).json({ success: false, message: 'Etiqueta no encontrada' })
        res.json({ success: true, data: { etiqueta: r.rows[0] } })
    } catch (error) {
        if (error.code === '23505') return res.status(409).json({ success: false, message: 'Ya existe una etiqueta con ese nombre en el grupo' })
        console.error('❌ etiquetas/actualizar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// DELETE /simulador/admin/etiquetas/:id
const eliminar = async (req, res) => {
    try {
        const r = await pool.query('DELETE FROM sim_etiquetas WHERE id = $1 RETURNING id', [req.params.id])
        if (!r.rows[0]) return res.status(404).json({ success: false, message: 'Etiqueta no encontrada' })
        res.json({ success: true, message: 'Etiqueta eliminada' })
    } catch (error) {
        console.error('❌ etiquetas/eliminar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// POST /simulador/admin/preguntas/etiquetar { preguntaIds: [], agregar: [etiquetaId], quitar: [etiquetaId] }  (masivo)
const etiquetarPreguntas = async (req, res) => {
    try {
        const ids = (req.body.preguntaIds || []).filter(Boolean)
        const agregar = (req.body.agregar || []).map(Number).filter(Number.isInteger)
        const quitar = (req.body.quitar || []).map(Number).filter(Number.isInteger)
        if (!ids.length || (!agregar.length && !quitar.length)) return res.status(400).json({ success: false, message: 'preguntaIds y agregar/quitar son requeridos' })
        let agregadas = 0, quitadas = 0
        if (agregar.length) {
            const r = await pool.query(
                `INSERT INTO sim_pregunta_etiquetas (pregunta_id, etiqueta_id, origen)
                 SELECT p, e, 'manual' FROM unnest($1::uuid[]) p CROSS JOIN unnest($2::int[]) e ON CONFLICT DO NOTHING`, [ids, agregar]
            )
            agregadas = r.rowCount
        }
        if (quitar.length) {
            const r = await pool.query('DELETE FROM sim_pregunta_etiquetas WHERE pregunta_id = ANY($1::uuid[]) AND etiqueta_id = ANY($2::int[])', [ids, quitar])
            quitadas = r.rowCount
        }
        res.json({ success: true, data: { agregadas, quitadas } })
    } catch (error) {
        console.error('❌ etiquetas/etiquetarPreguntas:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// GET /simulador/admin/simulacros/:simulacroId/banco — puente para el editor legacy:
// carrera del curso, áreas de esa carrera, grupos/etiquetas y, por cada pregunta legacy, su área y etiquetas en el banco.
const bancoDeSimulacro = async (req, res) => {
    try {
        const sim = (await pool.query(
            `SELECT s.id, s.curso_id, cc.carrera FROM simulacros s LEFT JOIN sim_cursos_carrera cc ON cc.curso_id = s.curso_id WHERE s.id = $1`, [req.params.simulacroId]
        )).rows[0]
        if (!sim) return res.status(404).json({ success: false, message: 'Simulacro no encontrado' })
        const [areas, grupos, preguntas] = await Promise.all([
            sim.carrera ? pool.query('SELECT id, nombre, slug, color FROM sim_areas WHERE carrera = $1 AND activa ORDER BY orden, nombre', [sim.carrera]) : { rows: [] },
            pool.query(`${SQL_GRUPOS} WHERE g.activo AND (e.id IS NULL OR e.activa) GROUP BY g.id ORDER BY g.orden, g.nombre`),
            pool.query(
                `SELECT o.pregunta_legacy_id, q.id AS bank_id, q.area_id, a.nombre AS area_nombre,
                        COALESCE((SELECT json_agg(json_build_object('id', e.id, 'nombre', e.nombre, 'grupo', g.nombre, 'color', g.color, 'origen', pe.origen) ORDER BY g.orden, e.nombre)
                                  FROM sim_pregunta_etiquetas pe JOIN sim_etiquetas e ON e.id = pe.etiqueta_id JOIN sim_etiqueta_grupos g ON g.id = e.grupo_id
                                  WHERE pe.pregunta_id = q.id), '[]') AS etiquetas
                 FROM preguntas p JOIN sim_pregunta_origenes o ON o.pregunta_legacy_id = p.id
                 JOIN sim_preguntas q ON q.id = o.pregunta_id LEFT JOIN sim_areas a ON a.id = q.area_id
                 WHERE p.simulacro_id = $1`, [req.params.simulacroId])
        ])
        const porPregunta = {}
        preguntas.rows.forEach(r => { porPregunta[r.pregunta_legacy_id] = { bankId: r.bank_id, areaId: r.area_id, areaNombre: r.area_nombre, etiquetas: r.etiquetas } })
        res.json({ success: true, data: {
            carrera: sim.carrera, areas: areas.rows,
            grupos: grupos.rows.map(g => ({ ...g, etiquetas: (g.etiquetas || []).map(e => ({ ...e, preguntas: parseInt(e.preguntas) })) })),
            porPregunta
        } })
    } catch (error) {
        console.error('❌ etiquetas/bancoDeSimulacro:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// POST /simulador/admin/simulacros/:simulacroId/sincronizar — vuelve a sincronizar todas las preguntas del simulacro con el banco
const sincronizarSimulacro = async (req, res) => {
    try {
        const r = await bancoSync.sincronizarSimulacro(req.params.simulacroId)
        res.json({ success: true, data: r })
    } catch (error) {
        console.error('❌ etiquetas/sincronizarSimulacro:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// POST /simulador/admin/banco/sincronizar — barrido de preguntas legacy sin origen
const sincronizarPendientes = async (req, res) => {
    try {
        const r = await bancoSync.sincronizarPendientes()
        res.json({ success: true, data: r })
    } catch (error) {
        console.error('❌ etiquetas/sincronizarPendientes:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// GET /simulador/admin/simulacros/etiquetas — todos los simulacros con sus etiquetas de bloque y nº de preguntas en el banco
const simulacrosConEtiquetas = async (req, res) => {
    try {
        const r = await pool.query(
            `SELECT s.id, s.titulo, s.activo, c.id AS curso_id, c.titulo AS curso_titulo, cc.carrera,
                    (SELECT COUNT(*) FROM preguntas p WHERE p.simulacro_id = s.id) AS preguntas,
                    (SELECT COUNT(DISTINCT o.pregunta_id) FROM sim_pregunta_origenes o WHERE o.simulacro_id = s.id) AS en_banco,
                    COALESCE((SELECT json_agg(json_build_object('id', e.id, 'nombre', e.nombre, 'grupo', g.slug, 'color', g.color) ORDER BY g.orden, e.nombre)
                              FROM sim_simulacro_etiquetas se JOIN sim_etiquetas e ON e.id = se.etiqueta_id JOIN sim_etiqueta_grupos g ON g.id = e.grupo_id
                              WHERE se.simulacro_id = s.id), '[]') AS etiquetas
             FROM simulacros s JOIN cursos c ON c.id = s.curso_id LEFT JOIN sim_cursos_carrera cc ON cc.curso_id = c.id
             ORDER BY c.titulo, s.titulo`
        )
        res.json({ success: true, data: { simulacros: r.rows.map(x => ({ ...x, preguntas: parseInt(x.preguntas), enBanco: parseInt(x.en_banco) })) } })
    } catch (error) {
        console.error('❌ etiquetas/simulacrosConEtiquetas:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// PUT /simulador/admin/simulacros/:simulacroId/etiquetas { etiquetaIds: [] }
// Reemplaza las etiquetas de bloque y las propaga a todas las preguntas del simulacro: en cada GRUPO tocado
// (p. ej. Año) se quita el valor anterior y se pone el nuevo; las etiquetas manuales de otras preguntas no se tocan.
const etiquetasDeSimulacro = async (req, res) => {
    const client = await pool.connect()
    try {
        const simulacroId = req.params.simulacroId
        const ids = (req.body.etiquetaIds || []).map(Number).filter(Number.isInteger)
        await client.query('BEGIN')
        const anteriores = (await client.query('SELECT etiqueta_id FROM sim_simulacro_etiquetas WHERE simulacro_id = $1', [simulacroId])).rows.map(r => r.etiqueta_id)
        // grupos afectados = grupos de las etiquetas anteriores y nuevas
        const grupos = (await client.query('SELECT DISTINCT grupo_id FROM sim_etiquetas WHERE id = ANY($1::int[])', [[...anteriores, ...ids]])).rows.map(r => r.grupo_id)
        await client.query('DELETE FROM sim_simulacro_etiquetas WHERE simulacro_id = $1', [simulacroId])
        if (ids.length) await client.query('INSERT INTO sim_simulacro_etiquetas (simulacro_id, etiqueta_id) SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING', [simulacroId, ids])
        // Propagación a las preguntas del banco que vienen de este simulacro
        if (grupos.length) {
            await client.query(
                `DELETE FROM sim_pregunta_etiquetas pe USING sim_etiquetas e
                 WHERE pe.etiqueta_id = e.id AND e.grupo_id = ANY($2::int[]) AND pe.origen = 'auto'
                   AND pe.pregunta_id IN (SELECT pregunta_id FROM sim_pregunta_origenes WHERE simulacro_id = $1)`, [simulacroId, grupos]
            )
        }
        let propagadas = 0
        if (ids.length) {
            const r = await client.query(
                `INSERT INTO sim_pregunta_etiquetas (pregunta_id, etiqueta_id, origen)
                 SELECT DISTINCT o.pregunta_id, e, 'auto' FROM sim_pregunta_origenes o CROSS JOIN unnest($2::int[]) e WHERE o.simulacro_id = $1
                 ON CONFLICT DO NOTHING`, [simulacroId, ids]
            )
            propagadas = r.rowCount
        }
        await client.query('COMMIT')
        res.json({ success: true, data: { etiquetaIds: ids, propagadas } })
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        console.error('❌ etiquetas/etiquetasDeSimulacro:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    } finally {
        client.release()
    }
}

module.exports = { listar, crearGrupo, actualizarGrupo, eliminarGrupo, crear, actualizar, eliminar, etiquetarPreguntas, bancoDeSimulacro, sincronizarSimulacro, sincronizarPendientes, simulacrosConEtiquetas, etiquetasDeSimulacro }
