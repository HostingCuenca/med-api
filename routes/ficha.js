// routes/ficha.js — ficha del estudiante (solo admin)
const express = require('express')
const router = express.Router()
const { authenticateToken, requireRole } = require('../middleware/auth')
const ctrl = require('../controllers/fichaController')

router.use(authenticateToken, requireRole(['admin']))
router.get('/:usuarioId', ctrl.getFicha)
router.get('/:usuarioId/simulacros/:intentoId', ctrl.getIntento)

module.exports = router
