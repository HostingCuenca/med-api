// middleware/gzip.js - Comprime con gzip las respuestas JSON grandes (sin dependencias: usa zlib de Node)
// Apache hace de proxy y no comprime; la lista de inscripciones pasaba de 1,4 MB a ~220 KB.
const zlib = require('zlib')

const MINIMO = 1024 // bytes: por debajo no vale la pena

module.exports = function gzipJson(req, res, next) {
    const acepta = /\bgzip\b/.test(req.headers['accept-encoding'] || '')
    if (!acepta) return next()

    const jsonOriginal = res.json.bind(res)
    res.json = (cuerpo) => {
        const texto = JSON.stringify(cuerpo)
        if (texto === undefined || Buffer.byteLength(texto) < MINIMO || res.headersSent) {
            return jsonOriginal(cuerpo)
        }
        zlib.gzip(texto, { level: 6 }, (err, comprimido) => {
            if (res.headersSent) return
            if (err) return jsonOriginal(cuerpo)
            res.set('Content-Type', 'application/json; charset=utf-8')
            res.set('Content-Encoding', 'gzip')
            res.vary('Accept-Encoding')
            res.removeHeader('Content-Length')
            res.end(comprimido)
        })
        return res
    }
    next()
}
