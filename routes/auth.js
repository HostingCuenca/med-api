// routes/auth.js
const express = require('express')
const router = express.Router()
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
    resendVerification
} = require('../controllers/authController')

const { authenticateToken } = require('../middleware/auth')

router.post('/register', register)
router.post('/login', login)
router.post('/google', googleLogin)
router.post('/google/link', authenticateToken, googleLink)
router.delete('/google/link', authenticateToken, googleUnlink)
router.get('/profile', authenticateToken, getProfile)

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
