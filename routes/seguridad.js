// routes/seguridad.js — panel admin de sesiones/dispositivos (cuentas compartidas)
const express = require('express')
const router = express.Router()
// Ids que no son UUID → 404 limpio (evita 22P02 → 500)
router.param('id', (req, res, next, v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? next() : res.status(404).json({ success: false, message: 'No encontrado' }))
const { authenticateToken, requireRole } = require('../middleware/auth')
const ctrl = require('../controllers/seguridadController')

router.use(authenticateToken, requireRole(['admin']))

router.get('/resumen', ctrl.resumen)
router.get('/online', ctrl.online)
router.get('/usuarios', ctrl.usuarios)
router.get('/usuarios/:id', ctrl.usuario)
router.post('/usuarios/:id/cerrar-sesiones', ctrl.cerrarSesiones)
router.put('/usuarios/:id/limites', ctrl.limites)
router.delete('/sesiones/:id', ctrl.cerrarSesion)
router.delete('/dispositivos/:id', ctrl.quitarDispositivo)

module.exports = router
