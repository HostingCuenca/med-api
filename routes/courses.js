// routes/courses.js
const express = require('express')
const router = express.Router()
const {
    getCourses,
    reorderCourses,
    getCourseById,
    createCourse,
    updateCourse,
    deleteCourse
} = require('../controllers/courseController')
const { authenticateToken, requireRole } = require('../middleware/auth')

// Rutas públicas
router.get('/', getCourses)
router.get('/:id', getCourseById)

// Rutas protegidas (admin/instructor)
router.post('/', authenticateToken, requireRole(['admin', 'instructor']), createCourse)
// Antes de '/:id' para que "orden" no se tome como un id. Solo admin: el orden es de toda la plataforma
router.put('/orden', authenticateToken, requireRole(['admin']), reorderCourses)
router.put('/:id', authenticateToken, requireRole(['admin', 'instructor']), updateCourse)
router.patch('/:id', authenticateToken, requireRole(['admin', 'instructor']), updateCourse)
router.delete('/:id', authenticateToken, requireRole(['admin', 'instructor']), deleteCourse)

module.exports = router