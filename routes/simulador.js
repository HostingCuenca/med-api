// routes/simulador.js - Simulador Interactivo (banco de preguntas + sesiones + progreso)
// Independiente de routes/simulacros.js (legacy), que se mantiene sin cambios.
const express = require('express')
const router = express.Router()
const ctrl = require('../controllers/simuladorController')
const rutaCtrl = require('../controllers/simuladorRutaController')
const entrenador = require('../controllers/entrenadorController')
const plan = require('../controllers/planController')
const { authenticateToken, requireRole } = require('../middleware/auth')

router.use((req, res, next) => {
    console.log(`🎯 [${new Date().toISOString()}] ${req.method} ${req.originalUrl}`)
    next()
})

// ==================== ESTUDIANTE ====================
router.get('/carreras', authenticateToken, ctrl.getCarreras)
router.get('/areas', authenticateToken, ctrl.getAreas)
router.get('/progreso', authenticateToken, ctrl.getProgreso)
router.get('/simulacros-origen', authenticateToken, ctrl.getSimulacrosOrigen)
router.get('/historial', authenticateToken, ctrl.getHistorial)
router.get('/stats', authenticateToken, rutaCtrl.getStatsUsuario)

// Ruta de aprendizaje
router.get('/ruta', authenticateToken, rutaCtrl.getRuta)
router.post('/ruta/lecciones/:id/iniciar', authenticateToken, rutaCtrl.iniciarLeccion)
router.post('/ruta/unidades/:id/prueba', authenticateToken, rutaCtrl.iniciarPruebaUnidad)

// Entrenador CACES
router.get('/entrenador/mapa', authenticateToken, entrenador.getMapa)
router.get('/entrenador/areas/:id', authenticateToken, entrenador.getArea)
router.post('/entrenador/areas/:id/entrenar', authenticateToken, entrenador.entrenarArea)
router.post('/entrenador/hoy', authenticateToken, entrenador.iniciarHoy)
router.post('/entrenador/diagnostico', authenticateToken, entrenador.iniciarDiagnostico)
router.post('/entrenador/examen-real', authenticateToken, entrenador.iniciarExamenReal)
router.patch('/entrenador/meta', authenticateToken, entrenador.actualizarMeta)
// Plan de estudio (metas, objetivos, para hoy)
router.get('/entrenador/plan', authenticateToken, plan.getPlan)
router.patch('/entrenador/plan/metas', authenticateToken, plan.actualizarMetas)
router.post('/entrenador/plan/objetivos', authenticateToken, plan.crearObjetivo)
router.post('/entrenador/plan/generar', authenticateToken, plan.generarPlan)
router.patch('/entrenador/plan/objetivos/:id', authenticateToken, plan.actualizarObjetivo)
router.delete('/entrenador/plan/objetivos/:id', authenticateToken, plan.eliminarObjetivo)

router.post('/sesiones', authenticateToken, ctrl.crearSesion)
router.get('/sesiones/en-curso', authenticateToken, ctrl.getSesionEnCurso)
router.get('/sesiones/:id', authenticateToken, ctrl.getSesion)
router.post('/sesiones/:id/respuestas', authenticateToken, ctrl.responder)
router.post('/sesiones/:id/saltar', authenticateToken, ctrl.saltar)
router.post('/sesiones/:id/marcar', authenticateToken, ctrl.marcar)
router.post('/sesiones/:id/finalizar', authenticateToken, ctrl.finalizar)
router.post('/sesiones/:id/abandonar', authenticateToken, ctrl.abandonar)

// Etiquetas (alumno: grupos visibles para filtrar)
const etiquetas = require('../controllers/etiquetasController')
router.get('/etiquetas', authenticateToken, etiquetas.listar)

// ==================== ADMIN ====================
const admin = [authenticateToken, requireRole(['admin'])]
router.post('/admin/etiquetas/grupos', ...admin, etiquetas.crearGrupo)
router.patch('/admin/etiquetas/grupos/:id', ...admin, etiquetas.actualizarGrupo)
router.delete('/admin/etiquetas/grupos/:id', ...admin, etiquetas.eliminarGrupo)
router.post('/admin/etiquetas', ...admin, etiquetas.crear)
router.patch('/admin/etiquetas/:id', ...admin, etiquetas.actualizar)
router.delete('/admin/etiquetas/:id', ...admin, etiquetas.eliminar)
router.post('/admin/preguntas/etiquetar', ...admin, etiquetas.etiquetarPreguntas)
router.get('/admin/simulacros/etiquetas', ...admin, etiquetas.simulacrosConEtiquetas)
router.put('/admin/simulacros/:simulacroId/etiquetas', ...admin, etiquetas.etiquetasDeSimulacro)
router.get('/admin/simulacros/:simulacroId/banco', ...admin, etiquetas.bancoDeSimulacro)
router.post('/admin/simulacros/:simulacroId/sincronizar', ...admin, etiquetas.sincronizarSimulacro)
router.post('/admin/banco/sincronizar', ...admin, etiquetas.sincronizarPendientes)
router.get('/admin/resumen', ...admin, ctrl.adminResumen)
router.get('/admin/preguntas', ...admin, ctrl.adminListarPreguntas)
router.post('/admin/preguntas/reasignar-area', ...admin, ctrl.adminReasignarArea)
router.patch('/admin/preguntas/:id', ...admin, ctrl.adminActualizarPregunta)
router.get('/admin/areas', ...admin, ctrl.adminListarAreas)
router.post('/admin/areas', ...admin, ctrl.adminCrearArea)
router.patch('/admin/areas/:id', ...admin, ctrl.adminActualizarArea)
router.get('/admin/estudiantes/:usuarioId/progreso', ...admin, ctrl.adminProgresoEstudiante)
router.post('/admin/ruta/regenerar', ...admin, rutaCtrl.adminRegenerarRuta)
router.get('/admin/areas/:id/recursos', ...admin, entrenador.adminRecursos)
router.post('/admin/areas/:id/recursos', ...admin, entrenador.adminGuardarRecurso)

router.use((error, req, res, next) => {
    console.error('🚨 Error en simulador:', error)
    res.status(500).json({
        success: false,
        message: 'Error interno en simulador',
        ...(process.env.NODE_ENV === 'development' && { error: error.message })
    })
})

module.exports = router
