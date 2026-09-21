// controllers/bibliotecaController.js
// Biblioteca: lectura de materiales dentro de la plataforma.
// El archivo NUNCA se expone al navegador: se transmite a través del API tras verificar
// sesión e inscripción. Guarda progreso de lectura (página, tiempo) por estudiante.
// Independiente del módulo legacy de materiales (routes/materiales.js), que no se modifica.
const http = require('http')
const https = require('https')
const pool = require('../config/database')

const esStaff = (user) => user.tipo_usuario === 'admin' || user.tipo_usuario === 'instructor'
const clampInt = (v, min, max, def) => {
    const n = parseInt(v, 10)
    if (isNaN(n)) return def
    return Math.min(max, Math.max(min, n))
}

// Filtro SQL de materiales accesibles para el usuario ($1 = usuario_id, $2 = es staff)
const SQL_ACCESIBLE = `
    (
        $2::boolean
        OR (m.tipo_material = 'libre' AND m.visible_publico = true)
        OR (
            (m.tipo_material = 'curso' OR m.tipo_material IS NULL)
            AND c.id IS NOT NULL AND c.activo = true
            AND (
                c.es_gratuito = true
                OR EXISTS (
                    SELECT 1 FROM inscripciones i
                    WHERE i.curso_id = c.id AND i.usuario_id = $1
                      AND i.estado_pago IN ('habilitado', 'pagado')
                      AND COALESCE(i.acceso_activo, true) = true
                )
            )
        )
    )`

const formatMaterial = (row) => {
    const total = row.total_paginas ? parseInt(row.total_paginas) : null
    const maxima = row.pagina_maxima ? parseInt(row.pagina_maxima) : 0
    return {
        id: row.id,
        titulo: row.titulo,
        descripcion: row.descripcion,
        tipoArchivo: (row.tipo_archivo || '').toLowerCase(),
        tipoMaterial: row.tipo_material || 'curso',
        categoria: row.categoria,
        imagenUrl: row.imagen_url,
        fechaCreacion: row.fecha_creacion,
        curso: row.curso_id ? { id: row.curso_id, titulo: row.curso_titulo, esGratuito: row.curso_gratuito } : null,
        lectura: row.ultima_vez ? {
            ultimaPagina: parseInt(row.ultima_pagina) || 1,
            totalPaginas: total,
            paginaMaxima: maxima,
            porcentaje: total ? Math.min(100, Math.round((100 * maxima) / total)) : 0,
            segundosLectura: parseInt(row.segundos_lectura) || 0,
            completado: !!row.completado,
            ultimaVez: row.ultima_vez
        } : null
    }
}

// =============================================
// GET /biblioteca — materiales accesibles con progreso, agrupados por curso
// =============================================
const listar = async (req, res) => {
    try {
        const userId = req.user.id
        const r = await pool.query(
            `SELECT m.id, m.titulo, m.descripcion, m.tipo_archivo, m.tipo_material, m.categoria, m.imagen_url, m.fecha_creacion,
                    c.id AS curso_id, c.titulo AS curso_titulo, c.es_gratuito AS curso_gratuito,
                    l.ultima_pagina, l.total_paginas, l.pagina_maxima, l.segundos_lectura, l.completado, l.ultima_vez
             FROM materiales m
             LEFT JOIN cursos c ON c.id = m.curso_id
             LEFT JOIN biblioteca_lecturas l ON l.material_id = m.id AND l.usuario_id = $1
             WHERE ${SQL_ACCESIBLE}
             ORDER BY c.titulo NULLS LAST, m.fecha_creacion DESC`,
            [userId, esStaff(req.user)]
        )
        const materiales = r.rows.map(formatMaterial)

        const grupos = new Map()
        materiales.forEach(m => {
            const key = m.curso ? m.curso.id : 'libre'
            if (!grupos.has(key)) grupos.set(key, { id: key, titulo: m.curso ? m.curso.titulo : 'Recursos gratuitos', esGratuito: m.curso ? m.curso.esGratuito : true, materiales: [] })
            grupos.get(key).materiales.push(m)
        })

        const enCurso = materiales
            .filter(m => m.lectura && !m.lectura.completado)
            .sort((a, b) => new Date(b.lectura.ultimaVez) - new Date(a.lectura.ultimaVez))
            .slice(0, 4)

        const segundos = materiales.reduce((s, m) => s + (m.lectura?.segundosLectura || 0), 0)
        res.json({
            success: true,
            data: {
                grupos: Array.from(grupos.values()),
                enCurso,
                resumen: {
                    total: materiales.length,
                    iniciados: materiales.filter(m => m.lectura).length,
                    completados: materiales.filter(m => m.lectura?.completado).length,
                    minutosLectura: Math.round(segundos / 60)
                }
            }
        })
    } catch (error) {
        console.error('❌ biblioteca/listar:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// Carga un material verificando acceso. Devuelve null si no existe o no es accesible.
const cargarAccesible = async (materialId, user) => {
    const r = await pool.query(
        `SELECT m.*, c.id AS curso_id, c.titulo AS curso_titulo, c.es_gratuito AS curso_gratuito,
                l.ultima_pagina, l.total_paginas, l.pagina_maxima, l.segundos_lectura, l.completado, l.ultima_vez,
                ${SQL_ACCESIBLE} AS accesible
         FROM materiales m
         LEFT JOIN cursos c ON c.id = m.curso_id
         LEFT JOIN biblioteca_lecturas l ON l.material_id = m.id AND l.usuario_id = $1
         WHERE m.id = $3`,
        [user.id, esStaff(user), materialId]
    )
    return r.rows[0] || null
}

const motivoSinAcceso = (row) => {
    if (row.tipo_material === 'premium') return 'Este material es premium. Contáctanos por WhatsApp para adquirirlo.'
    if (!row.curso_id) return 'Este material no está disponible.'
    return 'Necesitas estar inscrito y habilitado en el curso para leer este material.'
}

// =============================================
// GET /biblioteca/:id — ficha del material (sin URL del archivo)
// =============================================
const detalle = async (req, res) => {
    try {
        const row = await cargarAccesible(req.params.id, req.user)
        if (!row) return res.status(404).json({ success: false, message: 'Material no encontrado' })
        if (!row.accesible) return res.status(403).json({ success: false, message: motivoSinAcceso(row) })
        res.json({ success: true, data: { material: formatMaterial(row) } })
    } catch (error) {
        console.error('❌ biblioteca/detalle:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// GET /biblioteca/:id/archivo — transmite el archivo (proxy autenticado)
// =============================================
const abrirOrigen = (url, headers, redirects = 0) => new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http
    const req = mod.get(url, { headers }, (r) => {
        if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location && redirects < 3) {
            r.resume()
            return resolve(abrirOrigen(new URL(r.headers.location, url).toString(), headers, redirects + 1))
        }
        if (r.statusCode !== 200 && r.statusCode !== 206) {
            r.resume()
            return reject(new Error(`Origen respondió ${r.statusCode}`))
        }
        resolve(r)
    })
    req.on('error', reject)
    req.setTimeout(30000, () => req.destroy(new Error('Tiempo de espera agotado al obtener el archivo')))
})

const archivo = async (req, res) => {
    try {
        const row = await cargarAccesible(req.params.id, req.user)
        if (!row) return res.status(404).json({ success: false, message: 'Material no encontrado' })
        if (!row.accesible) return res.status(403).json({ success: false, message: motivoSinAcceso(row) })
        if (!row.archivo_url) return res.status(404).json({ success: false, message: 'El material no tiene archivo' })

        const headers = { 'User-Agent': 'Mediconsa-Biblioteca/1.0' }
        if (req.headers.range) headers.Range = req.headers.range

        const origen = await abrirOrigen(row.archivo_url, headers)
        const ext = (row.tipo_archivo || '').toLowerCase()
        const tipo = origen.headers['content-type'] || (ext === 'pdf' ? 'application/pdf' : 'application/octet-stream')
        const nombre = `${(row.titulo || 'material').replace(/[^\w\sáéíóúñÁÉÍÓÚÑ-]/g, '').trim().slice(0, 80)}.${ext || 'pdf'}`

        res.status(origen.statusCode)
        res.setHeader('Content-Type', tipo)
        res.setHeader('Content-Disposition', `inline; filename="${nombre}"`)
        res.setHeader('Cache-Control', 'private, no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        if (origen.headers['content-length']) res.setHeader('Content-Length', origen.headers['content-length'])
        if (origen.headers['content-range']) res.setHeader('Content-Range', origen.headers['content-range'])
        if (origen.headers['accept-ranges']) res.setHeader('Accept-Ranges', origen.headers['accept-ranges'])

        req.on('close', () => origen.destroy())
        origen.on('error', (e) => { console.error('❌ biblioteca/archivo stream:', e.message); res.destroy() })
        origen.pipe(res)
    } catch (error) {
        console.error('❌ biblioteca/archivo:', error.message)
        if (!res.headersSent) res.status(502).json({ success: false, message: 'No se pudo obtener el archivo en este momento' })
    }
}

// =============================================
// POST /biblioteca/:id/progreso  { pagina, totalPaginas?, segundos?, abrir? }
// =============================================
const progreso = async (req, res) => {
    try {
        const pagina = clampInt(req.body.pagina, 1, 100000, 1)
        const totalPaginas = clampInt(req.body.totalPaginas, 1, 100000, null)
        const segundos = clampInt(req.body.segundos, 0, 120, 0)   // por envío; el cliente reporta cada ~45 s
        const abrir = req.body.abrir ? 1 : 0
        const userId = req.user.id
        // Un solo viaje: el upsert solo se ejecuta si el material es accesible (misma regla que SQL_ACCESIBLE)
        const r = await pool.query(
            `WITH acc AS (
                SELECT m.id FROM materiales m LEFT JOIN cursos c ON c.id = m.curso_id
                WHERE m.id = $7 AND ${SQL_ACCESIBLE}
             ), up AS (
                INSERT INTO biblioteca_lecturas (usuario_id, material_id, ultima_pagina, total_paginas, pagina_maxima, segundos_lectura, aperturas, completado)
                SELECT $1, acc.id, $3::int, $4::int, $3::int, $5::int, $6::int, ($4::int IS NOT NULL AND $3::int >= $4::int) FROM acc
                ON CONFLICT (usuario_id, material_id) DO UPDATE SET
                    ultima_pagina    = $3::int,
                    total_paginas    = COALESCE($4::int, biblioteca_lecturas.total_paginas),
                    pagina_maxima    = GREATEST(biblioteca_lecturas.pagina_maxima, $3::int),
                    segundos_lectura = biblioteca_lecturas.segundos_lectura + $5::int,
                    aperturas        = biblioteca_lecturas.aperturas + $6::int,
                    completado       = biblioteca_lecturas.completado
                                       OR (COALESCE($4::int, biblioteca_lecturas.total_paginas) IS NOT NULL
                                           AND GREATEST(biblioteca_lecturas.pagina_maxima, $3::int) >= COALESCE($4::int, biblioteca_lecturas.total_paginas)),
                    ultima_vez       = now()
                RETURNING ultima_pagina, total_paginas, pagina_maxima, segundos_lectura, completado, ultima_vez
             )
             SELECT (SELECT COUNT(*) FROM acc) AS acceso, (SELECT row_to_json(up) FROM up) AS lectura`,
            [userId, esStaff(req.user), pagina, totalPaginas, segundos, abrir, req.params.id]
        )
        const fila = r.rows[0]
        if (parseInt(fila.acceso) === 0) {
            const existe = await pool.query('SELECT tipo_material, curso_id FROM materiales WHERE id = $1', [req.params.id])
            if (existe.rows.length === 0) return res.status(404).json({ success: false, message: 'Material no encontrado' })
            return res.status(403).json({ success: false, message: motivoSinAcceso(existe.rows[0]) })
        }
        res.json({ success: true, data: { lectura: formatMaterial({ id: req.params.id, ...fila.lectura }).lectura } })
    } catch (error) {
        console.error('❌ biblioteca/progreso:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// =============================================
// NOTAS por página (privadas de cada alumno)
// =============================================
const formatNota = (n) => ({ id: n.id, pagina: n.pagina, texto: n.texto, color: n.color, creadaEn: n.creada_en, actualizadaEn: n.actualizada_en })

// GET /biblioteca/:id/notas
const listarNotas = async (req, res) => {
    try {
        const row = await cargarAccesible(req.params.id, req.user)
        if (!row) return res.status(404).json({ success: false, message: 'Material no encontrado' })
        if (!row.accesible) return res.status(403).json({ success: false, message: motivoSinAcceso(row) })
        const r = await pool.query(
            'SELECT * FROM biblioteca_notas WHERE usuario_id = $1 AND material_id = $2 ORDER BY pagina, creada_en',
            [req.user.id, row.id]
        )
        res.json({ success: true, data: { notas: r.rows.map(formatNota) } })
    } catch (error) {
        console.error('❌ biblioteca/listarNotas:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// POST /biblioteca/:id/notas  { pagina, texto, color? }
const crearNota = async (req, res) => {
    try {
        const texto = (req.body.texto || '').trim()
        if (!texto) return res.status(400).json({ success: false, message: 'La nota no puede estar vacía' })
        if (texto.length > 5000) return res.status(400).json({ success: false, message: 'La nota es demasiado larga (máx. 5000 caracteres)' })
        const row = await cargarAccesible(req.params.id, req.user)
        if (!row) return res.status(404).json({ success: false, message: 'Material no encontrado' })
        if (!row.accesible) return res.status(403).json({ success: false, message: motivoSinAcceso(row) })
        const r = await pool.query(
            'INSERT INTO biblioteca_notas (usuario_id, material_id, pagina, texto, color) VALUES ($1, $2, $3, $4, $5) RETURNING *',
            [req.user.id, row.id, clampInt(req.body.pagina, 1, 100000, 1), texto, req.body.color || null]
        )
        res.status(201).json({ success: true, data: { nota: formatNota(r.rows[0]) } })
    } catch (error) {
        console.error('❌ biblioteca/crearNota:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// PATCH /biblioteca/notas/:notaId  { texto?, pagina?, color? }
const actualizarNota = async (req, res) => {
    try {
        const sets = []
        const vals = []
        const add = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`) }
        if (req.body.texto !== undefined) {
            const texto = (req.body.texto || '').trim()
            if (!texto) return res.status(400).json({ success: false, message: 'La nota no puede estar vacía' })
            add('texto', texto.slice(0, 5000))
        }
        if (req.body.pagina !== undefined) add('pagina', clampInt(req.body.pagina, 1, 100000, 1))
        if (req.body.color !== undefined) add('color', req.body.color || null)
        if (!sets.length) return res.status(400).json({ success: false, message: 'Nada que actualizar' })
        add('actualizada_en', new Date())
        vals.push(req.params.notaId, req.user.id)
        const r = await pool.query(
            `UPDATE biblioteca_notas SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND usuario_id = $${vals.length} RETURNING *`,
            vals
        )
        if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'Nota no encontrada' })
        res.json({ success: true, data: { nota: formatNota(r.rows[0]) } })
    } catch (error) {
        console.error('❌ biblioteca/actualizarNota:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// DELETE /biblioteca/notas/:notaId
const eliminarNota = async (req, res) => {
    try {
        const r = await pool.query('DELETE FROM biblioteca_notas WHERE id = $1 AND usuario_id = $2 RETURNING id', [req.params.notaId, req.user.id])
        if (r.rows.length === 0) return res.status(404).json({ success: false, message: 'Nota no encontrada' })
        res.json({ success: true, data: { id: r.rows[0].id } })
    } catch (error) {
        console.error('❌ biblioteca/eliminarNota:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

module.exports = { listar, detalle, archivo, progreso, listarNotas, crearNota, actualizarNota, eliminarNota }
