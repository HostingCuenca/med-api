// routes/auth.js
const express = require('express')
const router = express.Router()
// Ids que no son UUID → 404 limpio (evita 22P02 → 500)
router.param('id', (req, res, next, v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? next() : res.status(404).json({ success: false, message: 'No encontrado' }))
const {
    register,
    login,
    googleLogin,
    googleLink,
    googleUnlink,
    getProfile,
    updateProfile,
    changePassword,
    forgotPassword,
    validateResetToken,
    resetPassword,
    verifyEmail,
    resendVerification,
    logout,
    misSesiones,
    cerrarSesion,
    quitarDispositivo
} = require('../controllers/authController')

const { authenticateToken } = require('../middleware/auth')

router.post('/register', register)
router.post('/login', login)
router.post('/google', googleLogin)
router.post('/google/link', authenticateToken, googleLink)
router.delete('/google/link', authenticateToken, googleUnlink)
router.get('/profile', authenticateToken, getProfile)

// Sesiones y dispositivos (cuentas compartidas)
router.post('/logout', authenticateToken, logout)
router.get('/sesiones', authenticateToken, misSesiones)
router.delete('/sesiones/:id', authenticateToken, cerrarSesion)
router.delete('/dispositivos/:id', authenticateToken, quitarDispositivo)

router.put('/profile', authenticateToken, updateProfile)
router.put('/change-password', authenticateToken, changePassword)

// Recuperación de contraseña (públicas)
router.post('/forgot-password', forgotPassword)
router.get('/reset-password/:token', validateResetToken)
router.post('/reset-password', resetPassword)

// Verificación de correo (públicas)
router.post('/verify-email', verifyEmail)
router.post('/resend-verification', resendVerification)

module.exports = router
