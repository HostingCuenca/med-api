// routes/biblioteca.js - Biblioteca (lectura de materiales dentro de la plataforma)
// Independiente de routes/materiales.js (legacy), que se mantiene sin cambios.
const express = require('express')
const router = express.Router()
const ctrl = require('../controllers/bibliotecaController')
const { authenticateToken } = require('../middleware/auth')

router.get('/', authenticateToken, ctrl.listar)
router.patch('/notas/:notaId', authenticateToken, ctrl.actualizarNota)
router.delete('/notas/:notaId', authenticateToken, ctrl.eliminarNota)
router.get('/:id', authenticateToken, ctrl.detalle)
router.get('/:id/archivo', authenticateToken, ctrl.archivo)
router.post('/:id/progreso', authenticateToken, ctrl.progreso)
router.get('/:id/notas', authenticateToken, ctrl.listarNotas)
router.post('/:id/notas', authenticateToken, ctrl.crearNota)

module.exports = router
