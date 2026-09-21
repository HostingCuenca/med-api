// routes/cronogramas.js - Cronogramas de curso (guía día a día) — módulo nuevo, independiente del legacy
const express = require('express')
const router = express.Router()
const ctrl = require('../controllers/cronogramasController')
const { authenticateToken, requireRole } = require('../middleware/auth')

// Alumno
router.get('/mis', authenticateToken, ctrl.getMis)
router.get('/curso/:cursoId', authenticateToken, ctrl.getPorCurso)
router.post('/items/:itemId/marcar', authenticateToken, ctrl.marcarItem)

// Admin
const admin = [authenticateToken, requireRole(['admin', 'instructor'])]
router.get('/admin', ...admin, ctrl.adminListar)
router.post('/admin', ...admin, ctrl.adminCrear)
router.get('/admin/:id', ...admin, ctrl.adminObtener)
router.patch('/admin/:id', ...admin, ctrl.adminActualizar)
router.delete('/admin/:id', ...admin, ctrl.adminEliminar)
router.post('/admin/:id/items', ...admin, ctrl.adminCrearItem)
router.patch('/admin/items/:itemId', ...admin, ctrl.adminActualizarItem)
router.delete('/admin/items/:itemId', ...admin, ctrl.adminEliminarItem)
router.post('/admin/:id/auto-vincular', ...admin, ctrl.adminAutoVincular)
router.post('/admin/:id/desplazar', ...admin, ctrl.adminDesplazar)
router.post('/admin/:id/importar', ...admin, ctrl.adminImportar)
router.post('/admin/:id/duplicar', ...admin, ctrl.adminDuplicar)

module.exports = router
