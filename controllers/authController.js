// controllers/authController.js
const pool = require('../config/database')
const bcrypt = require('bcryptjs')
const jwt = require('jsonwebtoken')
const crypto = require('crypto')
const { OAuth2Client } = require('google-auth-library')
const { sendPasswordResetEmail, sendVerificationEmail, sendWelcomeEmail } = require('../config/mailer')
const sesiones = require('../config/sesiones')

// Generar JWT token. Lleva el id de la sesión (sid): si la sesión se revoca, el token deja de valer.
const generateToken = (userId, sid) => {
    return jwt.sign({ userId, sid }, process.env.JWT_SECRET, { expiresIn: `${sesiones.LIMITES.duracionDias}d` })
}

// Abre la sesión (dispositivo + límites) y arma la respuesta de login. Lanza {status, code, message} si se rechaza.
const abrirSesion = async (user, req, proveedor) => {
    const ses = await sesiones.iniciarSesion(user.id, req, proveedor)
    const token = generateToken(user.id, ses.sid)
    pool.query('UPDATE perfiles_usuario SET ultima_conexion = NOW() WHERE id = $1', [user.id])
        .catch(err => console.error('Error actualizando ultima_conexion:', err.message))
    return { token, sesion: { id: ses.sid, expiraEn: ses.expiraEn, dispositivo: ses.dispositivo, expulsadas: ses.expulsadas, dispositivoReemplazado: ses.dispositivoReemplazado, aviso: ses.aviso, limites: ses.limites } }
}
const responderRechazoSesion = (res, e) => {
    if (e && e.code && e.status) return res.status(e.status).json({ success: false, code: e.code, message: e.message })
    throw e
}

// Límite de intentos de login: 10 fallos por correo+IP en 15 min (en memoria; suficiente con una instancia)
const LOGIN_MAX_FALLOS = 10
const LOGIN_VENTANA_MS = 15 * 60 * 1000
const fallosLogin = new Map()
const claveFallo = (email, req) => `${email}|${sesiones.ipDe(req)}`
const loginBloqueado = (email, req) => {
    const f = fallosLogin.get(claveFallo(email, req))
    if (!f) return false
    if (f.hasta < Date.now()) { fallosLogin.delete(claveFallo(email, req)); return false }
    return f.n >= LOGIN_MAX_FALLOS
}
const registrarFallo = (email, req) => {
    const k = claveFallo(email, req)
    const f = fallosLogin.get(k)
    if (!f || f.hasta < Date.now()) fallosLogin.set(k, { n: 1, hasta: Date.now() + LOGIN_VENTANA_MS })
    else f.n++
    if (fallosLogin.size > 20000) fallosLogin.clear()
}
const limpiarFallos = (email, req) => fallosLogin.delete(claveFallo(email, req))

// Hash SHA-256 de tokens de un solo uso (solo se guarda el hash en la BD)
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex')

const RESET_EXPIRES_MINUTES = parseInt(process.env.PASSWORD_RESET_EXPIRES_MINUTES, 10) || 60
const VERIFY_EXPIRES_HOURS = parseInt(process.env.EMAIL_VERIFY_EXPIRES_HOURS, 10) || 24
const REQUIRE_EMAIL_VERIFICATION = process.env.REQUIRE_EMAIL_VERIFICATION === 'true'
// Tiempo mínimo entre envíos de correo para el mismo usuario (anti-spam)
const EMAIL_COOLDOWN_SECONDS = 60

const getFrontendUrl = () => (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '')

// Columnas públicas del usuario (sin password_hash)
const USER_PUBLIC_COLUMNS = `id, email, nombre_completo, nombre_usuario, telefono, avatar_url,
    tipo_usuario, activo, fecha_registro, email_verificado, fecha_verificacion, proveedor_auth,
    (google_id IS NOT NULL) AS google_vinculado`

// Usuario en camelCase para el frontend
const toPublicUser = (user) => ({
    id: user.id,
    email: user.email,
    nombreCompleto: user.nombre_completo,
    nombreUsuario: user.nombre_usuario,
    tipoUsuario: user.tipo_usuario,
    telefono: user.telefono,
    avatarUrl: user.avatar_url,
    activo: user.activo,
    fechaRegistro: user.fecha_registro,
    emailVerificado: user.email_verificado,
    proveedorAuth: user.proveedor_auth,
    googleVinculado: user.google_vinculado !== undefined ? user.google_vinculado : !!user.google_id
})

// =============================================
// HELPER: CREAR Y ENVIAR TOKEN DE VERIFICACIÓN
// =============================================
// bienvenida=true: en vez del correo de verificación a secas, manda la bienvenida con el botón de confirmar dentro
const issueVerificationEmail = async (user, { bienvenida = false } = {}) => {
    // Invalidar tokens anteriores no usados
    await pool.query(
        'UPDATE email_verification_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
        [user.id]
    )

    const rawToken = crypto.randomBytes(32).toString('hex')
    const tokenHash = hashToken(rawToken)

    await pool.query(
        `INSERT INTO email_verification_tokens (user_id, token_hash, expires_at)
         VALUES ($1, $2, NOW() + ($3 || ' hours')::interval)`,
        [user.id, tokenHash, VERIFY_EXPIRES_HOURS]
    )

    const verifyUrl = `${getFrontendUrl()}/verificar-correo?token=${rawToken}`

    try {
        if (bienvenida) {
            await sendWelcomeEmail({ to: user.email, nombre: user.nombre_completo, loginUrl: `${getFrontendUrl()}/login`, verifyUrl, expiresHours: VERIFY_EXPIRES_HOURS })
        } else {
            await sendVerificationEmail({
                to: user.email,
                nombre: user.nombre_completo,
                verifyUrl,
                expiresHours: VERIFY_EXPIRES_HOURS
            })
        }
        return true
    } catch (mailError) {
        console.error('❌ Error enviando correo de verificación:', mailError)
        await pool.query(
            'UPDATE email_verification_tokens SET used_at = NOW() WHERE token_hash = $1',
            [tokenHash]
        )
        return false
    }
}

// =============================================
// REGISTRO
// =============================================
const register = async (req, res) => {
    try {
        const { password, nombreCompleto, nombreUsuario, telefono } = req.body
        const email = (req.body.email || '').trim().toLowerCase()

        // Validaciones
        if (!email || !password || !nombreCompleto || !nombreUsuario) {
            return res.status(400).json({
                success: false,
                message: 'Todos los campos son requeridos'
            })
        }

        if (password.length < 6) {
            return res.status(400).json({
                success: false,
                message: 'La contraseña debe tener al menos 6 caracteres'
            })
        }

        // Verificar si ya existe
        const existingUser = await pool.query(
            'SELECT id FROM perfiles_usuario WHERE LOWER(email) = $1 OR nombre_usuario = $2',
            [email, nombreUsuario]
        )

        if (existingUser.rows.length > 0) {
            return res.status(400).json({
                success: false,
                message: 'El email o nombre de usuario ya existe'
            })
        }

        // Hash password
        const hashedPassword = await bcrypt.hash(password, 12)

        // Crear usuario (telefono es opcional). email_verificado queda en false hasta confirmar.
        const result = await pool.query(
            `INSERT INTO perfiles_usuario (email, password_hash, nombre_completo, nombre_usuario, telefono, proveedor_auth)
             VALUES ($1, $2, $3, $4, $5, 'local')
             RETURNING ${USER_PUBLIC_COLUMNS}`,
            [email, hashedPassword, nombreCompleto, nombreUsuario, telefono || null]
        )

        const user = result.rows[0]

        // Correo de bienvenida con el enlace de verificación dentro (no bloquea el registro si el correo falla)
        const verificationSent = await issueVerificationEmail(user, { bienvenida: true })

        // Si la verificación es obligatoria, no se entrega token de sesión
        if (REQUIRE_EMAIL_VERIFICATION) {
            return res.status(201).json({
                success: true,
                message: verificationSent
                    ? 'Cuenta creada. Revisa tu correo para confirmar tu cuenta antes de iniciar sesión.'
                    : 'Cuenta creada, pero no pudimos enviar el correo de verificación. Solicita un reenvío desde la pantalla de inicio de sesión.',
                data: {
                    user: toPublicUser(user),
                    requiresEmailVerification: true,
                    verificationSent
                }
            })
        }

        let apertura
        try { apertura = await abrirSesion(user, req, 'password') } catch (e) { return responderRechazoSesion(res, e) }

        res.status(201).json({
            success: true,
            message: verificationSent
                ? 'Usuario creado exitosamente. Te enviamos un correo para confirmar tu cuenta.'
                : 'Usuario creado exitosamente',
            data: {
                user: toPublicUser(user),
                token: apertura.token,
                sesion: apertura.sesion,
                requiresEmailVerification: false,
                verificationSent
            }
        })

    } catch (error) {
        console.error('Error registro:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    }
}

// =============================================
// LOGIN
// =============================================
const login = async (req, res) => {
    try {
        const { password } = req.body
        const email = (req.body.email || '').trim().toLowerCase()

        if (!email || !password) {
            return res.status(400).json({
                success: false,
                message: 'Email y contraseña son requeridos'
            })
        }

        if (loginBloqueado(email, req)) {
            return res.status(429).json({ success: false, code: 'DEMASIADOS_INTENTOS', message: 'Demasiados intentos fallidos. Espera 15 minutos o recupera tu contraseña.' })
        }

        // Buscar usuario
        const result = await pool.query(
            'SELECT * FROM perfiles_usuario WHERE LOWER(email) = $1',
            [email]
        )

        if (result.rows.length === 0) {
            registrarFallo(email, req)
            return res.status(401).json({
                success: false,
                message: 'Credenciales inválidas'
            })
        }

        const user = result.rows[0]

        // Verificar contraseña
        const isValidPassword = await bcrypt.compare(password, user.password_hash)
        if (!isValidPassword) {
            registrarFallo(email, req)
            return res.status(401).json({
                success: false,
                message: 'Credenciales inválidas'
            })
        }
        limpiarFallos(email, req)

        if (!user.activo) {
            return res.status(401).json({
                success: false,
                message: 'Cuenta desactivada. Contacta al administrador.'
            })
        }

        if (REQUIRE_EMAIL_VERIFICATION && !user.email_verificado) {
            return res.status(403).json({
                success: false,
                code: 'EMAIL_NOT_VERIFIED',
                message: 'Debes confirmar tu correo electrónico antes de iniciar sesión. Revisa tu bandeja de entrada o solicita un nuevo enlace.'
            })
        }

        let apertura
        try { apertura = await abrirSesion(user, req, 'password') } catch (e) { return responderRechazoSesion(res, e) }

        res.json({
            success: true,
            message: 'Login exitoso',
            data: {
                user: toPublicUser(user),
                token: apertura.token,
                sesion: apertura.sesion
            }
        })

    } catch (error) {
        console.error('Error login:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    }
}

// =============================================
// LOGIN / REGISTRO CON GOOGLE
// POST /auth/google { credential }  (credential = ID token de Google Identity Services)
// =============================================
let googleClient = null
const getGoogleClient = () => {
    if (!process.env.GOOGLE_CLIENT_ID) {
        throw new Error('GOOGLE_CLIENT_ID no está configurado en .env')
    }
    if (!googleClient) googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID)
    return googleClient
}

// Genera un nombre de usuario único a partir del email
const generateUniqueUsername = async (email) => {
    const base = (email.split('@')[0] || 'usuario')
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '')
        .slice(0, 30) || 'usuario'

    let candidate = base
    for (let i = 0; i < 10; i++) {
        const exists = await pool.query('SELECT 1 FROM perfiles_usuario WHERE nombre_usuario = $1', [candidate])
        if (exists.rows.length === 0) return candidate
        candidate = `${base}.${crypto.randomInt(1000, 9999)}`
    }
    return `${base}.${crypto.randomBytes(4).toString('hex')}`
}

const googleLogin = async (req, res) => {
    try {
        const { credential } = req.body

        if (!credential) {
            return res.status(400).json({
                success: false,
                message: 'Credencial de Google requerida'
            })
        }

        let payload
        try {
            const ticket = await getGoogleClient().verifyIdToken({
                idToken: credential,
                audience: process.env.GOOGLE_CLIENT_ID
            })
            payload = ticket.getPayload()
        } catch (verifyError) {
            console.error('❌ Token de Google inválido:', verifyError.message)
            return res.status(401).json({
                success: false,
                message: 'No se pudo validar la cuenta de Google. Intenta de nuevo.'
            })
        }

        const googleId = payload.sub
        const email = (payload.email || '').trim().toLowerCase()
        const nombre = payload.name || email.split('@')[0]
        const avatar = payload.picture || null

        if (!email || !payload.email_verified) {
            return res.status(400).json({
                success: false,
                message: 'La cuenta de Google no tiene un correo verificado'
            })
        }

        // 1) Buscar por google_id, 2) por email (cuenta local existente => se vincula)
        let result = await pool.query('SELECT * FROM perfiles_usuario WHERE google_id = $1', [googleId])

        if (result.rows.length === 0) {
            result = await pool.query('SELECT * FROM perfiles_usuario WHERE LOWER(email) = $1', [email])
        }

        let user
        let isNewUser = false

        if (result.rows.length > 0) {
            user = result.rows[0]

            if (!user.activo) {
                return res.status(401).json({
                    success: false,
                    message: 'Cuenta desactivada. Contacta al administrador.'
                })
            }

            // Vincular Google y marcar correo verificado (Google ya lo verificó)
            const updated = await pool.query(
                `UPDATE perfiles_usuario
                 SET google_id = COALESCE(google_id, $1),
                     avatar_url = COALESCE(avatar_url, $2),
                     email_verificado = true,
                     fecha_verificacion = COALESCE(fecha_verificacion, NOW()),
                     ultima_conexion = NOW()
                 WHERE id = $3
                 RETURNING *`,
                [googleId, avatar, user.id]
            )
            user = updated.rows[0]
        } else {
            // Crear cuenta nueva. Se guarda una contraseña aleatoria (puede cambiarla con "olvidé mi contraseña")
            const randomPassword = crypto.randomBytes(32).toString('hex')
            const hashedPassword = await bcrypt.hash(randomPassword, 12)
            const nombreUsuario = await generateUniqueUsername(email)

            const inserted = await pool.query(
                `INSERT INTO perfiles_usuario
                    (email, password_hash, nombre_completo, nombre_usuario, avatar_url,
                     google_id, proveedor_auth, email_verificado, fecha_verificacion, ultima_conexion)
                 VALUES ($1, $2, $3, $4, $5, $6, 'google', true, NOW(), NOW())
                 RETURNING *`,
                [email, hashedPassword, nombre, nombreUsuario, avatar, googleId]
            )
            user = inserted.rows[0]
            isNewUser = true
            console.log(`🆕 Usuario creado con Google: ${email}`)
            // Bienvenida (Google ya verificó el correo). En segundo plano: no retrasa el login.
            sendWelcomeEmail({ to: user.email, nombre: user.nombre_completo, loginUrl: `${getFrontendUrl()}/login` })
                .catch(err => console.error('❌ Error enviando bienvenida (Google):', err.message))
        }

        let apertura
        try { apertura = await abrirSesion(user, req, 'google') } catch (e) { return responderRechazoSesion(res, e) }

        res.status(isNewUser ? 201 : 200).json({
            success: true,
            message: isNewUser ? 'Cuenta creada con Google exitosamente' : 'Login con Google exitoso',
            data: {
                user: toPublicUser(user),
                token: apertura.token,
                sesion: apertura.sesion,
                isNewUser
            }
        })

    } catch (error) {
        console.error('Error login Google:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    }
}

// =============================================
// VINCULAR GOOGLE A UNA CUENTA EXISTENTE (desde el perfil, requiere sesión)
// POST /auth/google/link { credential }
// =============================================
const googleLink = async (req, res) => {
    try {
        const { credential } = req.body
        const userId = req.user.id

        if (!credential) {
            return res.status(400).json({
                success: false,
                message: 'Credencial de Google requerida'
            })
        }

        let payload
        try {
            const ticket = await getGoogleClient().verifyIdToken({
                idToken: credential,
                audience: process.env.GOOGLE_CLIENT_ID
            })
            payload = ticket.getPayload()
        } catch (verifyError) {
            console.error('❌ Token de Google inválido (link):', verifyError.message)
            return res.status(401).json({
                success: false,
                message: 'No se pudo validar la cuenta de Google. Intenta de nuevo.'
            })
        }

        const googleId = payload.sub
        const googleEmail = (payload.email || '').trim().toLowerCase()

        // La cuenta de Google no puede estar vinculada a otro usuario
        const taken = await pool.query(
            'SELECT id FROM perfiles_usuario WHERE google_id = $1 AND id != $2',
            [googleId, userId]
        )
        if (taken.rows.length > 0) {
            return res.status(409).json({
                success: false,
                message: 'Esa cuenta de Google ya está vinculada a otro usuario de Mediconsa.'
            })
        }

        // Tampoco puede existir otro usuario local con el correo de Google
        const emailTaken = await pool.query(
            'SELECT id FROM perfiles_usuario WHERE LOWER(email) = $1 AND id != $2',
            [googleEmail, userId]
        )
        if (emailTaken.rows.length > 0) {
            return res.status(409).json({
                success: false,
                message: 'El correo de esa cuenta de Google pertenece a otro usuario de Mediconsa.'
            })
        }

        const sameEmail = googleEmail === (req.user.email || '').toLowerCase()

        const updated = await pool.query(
            `UPDATE perfiles_usuario
             SET google_id = $1,
                 avatar_url = COALESCE(avatar_url, $2),
                 email_verificado = CASE WHEN $3::boolean THEN true ELSE email_verificado END,
                 fecha_verificacion = CASE WHEN $3::boolean THEN COALESCE(fecha_verificacion, NOW()) ELSE fecha_verificacion END
             WHERE id = $4
             RETURNING ${USER_PUBLIC_COLUMNS}`,
            [googleId, payload.picture || null, sameEmail, userId]
        )

        console.log(`🔗 Google vinculado a ${req.user.email} (${googleEmail})`)

        res.json({
            success: true,
            message: sameEmail
                ? 'Cuenta de Google vinculada. Ya puedes iniciar sesión con Google.'
                : `Cuenta de Google (${googleEmail}) vinculada. Ya puedes iniciar sesión con Google.`,
            data: { user: toPublicUser(updated.rows[0]), googleEmail }
        })

    } catch (error) {
        console.error('Error vinculando Google:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    }
}

// =============================================
// DESVINCULAR GOOGLE
// DELETE /auth/google/link
// Solo si la cuenta tiene contraseña propia (proveedor_auth = 'local'), para no dejarla sin acceso.
// =============================================
const googleUnlink = async (req, res) => {
    try {
        const userId = req.user.id

        const current = await pool.query(
            'SELECT google_id, proveedor_auth FROM perfiles_usuario WHERE id = $1',
            [userId]
        )

        if (current.rows.length === 0 || !current.rows[0].google_id) {
            return res.status(400).json({
                success: false,
                message: 'Tu cuenta no tiene Google vinculado.'
            })
        }

        if (current.rows[0].proveedor_auth === 'google') {
            return res.status(400).json({
                success: false,
                message: 'Tu cuenta se creó con Google y no tiene contraseña propia. Primero crea una contraseña con "Olvidé mi contraseña" y luego podrás desvincular Google.'
            })
        }

        const updated = await pool.query(
            `UPDATE perfiles_usuario SET google_id = NULL WHERE id = $1 RETURNING ${USER_PUBLIC_COLUMNS}`,
            [userId]
        )

        res.json({
            success: true,
            message: 'Cuenta de Google desvinculada.',
            data: { user: toPublicUser(updated.rows[0]) }
        })

    } catch (error) {
        console.error('Error desvinculando Google:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    }
}

// =============================================
// VERIFICACIÓN DE CORREO: CONFIRMAR
// POST /auth/verify-email { token }
// =============================================
const verifyEmail = async (req, res) => {
    try {
        const { token } = req.body

        if (!token || typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) {
            return res.status(400).json({
                success: false,
                message: 'El enlace de verificación es inválido.'
            })
        }

        const result = await pool.query(
            `SELECT t.id, t.user_id, t.expires_at, t.used_at, u.email, u.email_verificado
             FROM email_verification_tokens t
             JOIN perfiles_usuario u ON u.id = t.user_id
             WHERE t.token_hash = $1`,
            [hashToken(token)]
        )

        if (result.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'El enlace de verificación es inválido. Solicita uno nuevo.'
            })
        }

        const row = result.rows[0]

        // Si ya está verificado (por ejemplo, hizo clic dos veces), responder OK
        if (row.email_verificado) {
            return res.json({
                success: true,
                alreadyVerified: true,
                message: 'Tu correo ya estaba confirmado. Puedes iniciar sesión.'
            })
        }

        if (row.used_at || new Date(row.expires_at) < new Date()) {
            return res.status(400).json({
                success: false,
                message: 'El enlace de verificación ha expirado. Solicita uno nuevo.'
            })
        }

        await pool.query(
            `UPDATE perfiles_usuario SET email_verificado = true, fecha_verificacion = NOW() WHERE id = $1`,
            [row.user_id]
        )
        await pool.query(
            'UPDATE email_verification_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
            [row.user_id]
        )

        console.log(`✅ Correo verificado: ${row.email}`)

        res.json({
            success: true,
            alreadyVerified: false,
            message: '¡Correo confirmado! Tu cuenta está activa.'
        })

    } catch (error) {
        console.error('Error verificando correo:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    }
}

// =============================================
// VERIFICACIÓN DE CORREO: REENVIAR
// POST /auth/resend-verification { email }   (público, respuesta genérica)
// =============================================
const resendVerification = async (req, res) => {
    const genericResponse = {
        success: true,
        message: 'Si el correo está registrado y pendiente de confirmación, recibirás un nuevo enlace en unos minutos.'
    }

    try {
        const email = (req.body.email || req.user?.email || '').trim().toLowerCase()

        if (!email) {
            return res.status(400).json({
                success: false,
                message: 'El correo electrónico es requerido'
            })
        }

        const userResult = await pool.query(
            'SELECT id, email, nombre_completo, activo, email_verificado FROM perfiles_usuario WHERE LOWER(email) = $1',
            [email]
        )

        if (userResult.rows.length === 0 || !userResult.rows[0].activo) {
            return res.json(genericResponse)
        }

        const user = userResult.rows[0]

        if (user.email_verificado) {
            return res.json({
                success: true,
                alreadyVerified: true,
                message: 'Este correo ya está confirmado. Puedes iniciar sesión.'
            })
        }

        // Anti-spam
        const recent = await pool.query(
            `SELECT id FROM email_verification_tokens
             WHERE user_id = $1 AND used_at IS NULL
               AND created_at > NOW() - ($2 || ' seconds')::interval`,
            [user.id, EMAIL_COOLDOWN_SECONDS]
        )

        if (recent.rows.length > 0) {
            return res.json(genericResponse)
        }

        const sent = await issueVerificationEmail(user)

        if (!sent) {
            return res.status(500).json({
                success: false,
                message: 'No se pudo enviar el correo de verificación. Intenta de nuevo más tarde.'
            })
        }

        return res.json(genericResponse)

    } catch (error) {
        console.error('Error reenviando verificación:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    }
}

// =============================================
// ACTUALIZAR PERFIL
// =============================================
const updateProfile = async (req, res) => {
    try {
        const { nombreCompleto, nombreUsuario, telefono } = req.body
        const userId = req.user.id

        // Verificar si nombre de usuario ya existe (si se está cambiando)
        if (nombreUsuario) {
            const existingUser = await pool.query(
                'SELECT id FROM perfiles_usuario WHERE nombre_usuario = $1 AND id != $2',
                [nombreUsuario, userId]
            )

            if (existingUser.rows.length > 0) {
                return res.status(400).json({
                    success: false,
                    message: 'El nombre de usuario ya está en uso'
                })
            }
        }

        const result = await pool.query(
            `UPDATE perfiles_usuario
             SET nombre_completo = COALESCE($1, nombre_completo),
                 nombre_usuario = COALESCE($2, nombre_usuario),
                 telefono = COALESCE($3, telefono)
             WHERE id = $4
             RETURNING ${USER_PUBLIC_COLUMNS}`,
            [nombreCompleto, nombreUsuario, telefono, userId]
        )

        res.json({
            success: true,
            message: 'Perfil actualizado exitosamente',
            data: { user: result.rows[0] }
        })

    } catch (error) {
        console.error('Error actualizando perfil:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    }
}

// =============================================
// CAMBIAR CONTRASEÑA
// =============================================
const changePassword = async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body
        const userId = req.user.id

        if (!currentPassword || !newPassword) {
            return res.status(400).json({
                success: false,
                message: 'Contraseña actual y nueva son requeridas'
            })
        }

        if (newPassword.length < 6) {
            return res.status(400).json({
                success: false,
                message: 'La nueva contraseña debe tener al menos 6 caracteres'
            })
        }

        // Obtener contraseña actual
        const userResult = await pool.query(
            'SELECT password_hash FROM perfiles_usuario WHERE id = $1',
            [userId]
        )

        if (userResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Usuario no encontrado'
            })
        }

        // Verificar contraseña actual
        const isValidPassword = await bcrypt.compare(currentPassword, userResult.rows[0].password_hash)
        if (!isValidPassword) {
            return res.status(400).json({
                success: false,
                message: 'La contraseña actual es incorrecta'
            })
        }

        // Hash nueva contraseña y actualizar
        const hashedNewPassword = await bcrypt.hash(newPassword, 12)
        await pool.query(
            'UPDATE perfiles_usuario SET password_hash = $1 WHERE id = $2',
            [hashedNewPassword, userId]
        )
        // Cierra todas las demás sesiones (quien tenga la clave vieja en otro dispositivo queda fuera)
        await sesiones.revocarSesionesDeUsuario(userId, 'password', userId, req.sid || null)

        res.json({
            success: true,
            message: 'Contraseña cambiada exitosamente. Se cerraron tus otras sesiones.'
        })

    } catch (error) {
        console.error('Error cambiando contraseña:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    }
}

// =============================================
// PERFIL
// =============================================
const getProfile = async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT ${USER_PUBLIC_COLUMNS} FROM perfiles_usuario WHERE id = $1`,
            [req.user.id]
        )

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Usuario no encontrado'
            })
        }

        res.json({
            success: true,
            data: { user: result.rows[0] }
        })

    } catch (error) {
        console.error('Error obteniendo perfil:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    }
}

// =============================================
// RECUPERAR CONTRASEÑA: SOLICITAR ENLACE
// POST /auth/forgot-password { email }
// Siempre responde 200 con mensaje genérico para no revelar si el email existe.
// =============================================
const forgotPassword = async (req, res) => {
    const genericResponse = {
        success: true,
        message: 'Si el correo está registrado, recibirás un enlace para restablecer tu contraseña en unos minutos.'
    }

    try {
        const email = (req.body.email || '').trim().toLowerCase()

        if (!email) {
            return res.status(400).json({
                success: false,
                message: 'El correo electrónico es requerido'
            })
        }

        const userResult = await pool.query(
            'SELECT id, email, nombre_completo, activo FROM perfiles_usuario WHERE LOWER(email) = $1',
            [email]
        )

        if (userResult.rows.length === 0) {
            console.log(`🔐 forgot-password: email no registrado (${email})`)
            return res.json(genericResponse)
        }

        const user = userResult.rows[0]

        if (!user.activo) {
            console.log(`🔐 forgot-password: cuenta desactivada (${email})`)
            return res.json(genericResponse)
        }

        // Anti-spam: si ya se envió un enlace hace menos de EMAIL_COOLDOWN_SECONDS, no reenviar
        const recent = await pool.query(
            `SELECT id FROM password_reset_tokens
             WHERE user_id = $1 AND used_at IS NULL
               AND created_at > NOW() - ($2 || ' seconds')::interval`,
            [user.id, EMAIL_COOLDOWN_SECONDS]
        )

        if (recent.rows.length > 0) {
            console.log(`🔐 forgot-password: solicitud reciente ignorada (${email})`)
            return res.json(genericResponse)
        }

        // Invalidar tokens anteriores no usados
        await pool.query(
            'UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
            [user.id]
        )

        // Generar token seguro (solo se guarda el hash)
        const rawToken = crypto.randomBytes(32).toString('hex')
        const tokenHash = hashToken(rawToken)

        await pool.query(
            `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
             VALUES ($1, $2, NOW() + ($3 || ' minutes')::interval)`,
            [user.id, tokenHash, RESET_EXPIRES_MINUTES]
        )

        const resetUrl = `${getFrontendUrl()}/restablecer-contrasena?token=${rawToken}`

        try {
            await sendPasswordResetEmail({
                to: user.email,
                nombre: user.nombre_completo,
                resetUrl,
                expiresMinutes: RESET_EXPIRES_MINUTES
            })
        } catch (mailError) {
            console.error('❌ Error enviando correo de recuperación:', mailError)
            // Invalidar el token porque el usuario nunca lo recibirá
            await pool.query(
                'UPDATE password_reset_tokens SET used_at = NOW() WHERE token_hash = $1',
                [tokenHash]
            )
            return res.status(500).json({
                success: false,
                message: 'No se pudo enviar el correo de recuperación. Intenta de nuevo más tarde.'
            })
        }

        return res.json(genericResponse)

    } catch (error) {
        console.error('Error forgot-password:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    }
}

// Busca un token válido (no usado y no vencido). Devuelve la fila o null.
const findValidResetToken = async (rawToken) => {
    if (!rawToken || typeof rawToken !== 'string' || !/^[a-f0-9]{64}$/i.test(rawToken)) {
        return null
    }

    const result = await pool.query(
        `SELECT t.id, t.user_id, t.expires_at, u.email, u.nombre_completo, u.activo
         FROM password_reset_tokens t
         JOIN perfiles_usuario u ON u.id = t.user_id
         WHERE t.token_hash = $1
           AND t.used_at IS NULL
           AND t.expires_at > NOW()`,
        [hashToken(rawToken)]
    )

    if (result.rows.length === 0 || !result.rows[0].activo) return null
    return result.rows[0]
}

// =============================================
// RECUPERAR CONTRASEÑA: VALIDAR TOKEN
// GET /auth/reset-password/:token
// =============================================
const validateResetToken = async (req, res) => {
    try {
        const tokenRow = await findValidResetToken(req.params.token)

        if (!tokenRow) {
            return res.status(400).json({
                success: false,
                message: 'El enlace de recuperación es inválido o ha expirado. Solicita uno nuevo.'
            })
        }

        res.json({
            success: true,
            data: {
                email: tokenRow.email,
                expiresAt: tokenRow.expires_at
            }
        })

    } catch (error) {
        console.error('Error validando token de recuperación:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    }
}

// =============================================
// RECUPERAR CONTRASEÑA: ESTABLECER NUEVA CONTRASEÑA
// POST /auth/reset-password { token, newPassword }
// =============================================
const resetPassword = async (req, res) => {
    const client = await pool.connect()
    try {
        const { token, newPassword } = req.body

        if (!token || !newPassword) {
            return res.status(400).json({
                success: false,
                message: 'Token y nueva contraseña son requeridos'
            })
        }

        if (newPassword.length < 6) {
            return res.status(400).json({
                success: false,
                message: 'La nueva contraseña debe tener al menos 6 caracteres'
            })
        }

        const tokenRow = await findValidResetToken(token)

        if (!tokenRow) {
            return res.status(400).json({
                success: false,
                message: 'El enlace de recuperación es inválido o ha expirado. Solicita uno nuevo.'
            })
        }

        const hashedPassword = await bcrypt.hash(newPassword, 12)

        await client.query('BEGIN')

        // Quien recibe el correo de recuperación demuestra que el correo es suyo
        await client.query(
            `UPDATE perfiles_usuario
             SET password_hash = $1,
                 email_verificado = true,
                 fecha_verificacion = COALESCE(fecha_verificacion, NOW())
             WHERE id = $2`,
            [hashedPassword, tokenRow.user_id]
        )

        // Marcar este token como usado e invalidar cualquier otro del mismo usuario
        await client.query(
            'UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
            [tokenRow.user_id]
        )

        await client.query('COMMIT')
        await sesiones.revocarSesionesDeUsuario(tokenRow.user_id, 'password')

        console.log(`🔐 Contraseña restablecida para ${tokenRow.email}`)

        res.json({
            success: true,
            message: 'Contraseña restablecida exitosamente. Ya puedes iniciar sesión.'
        })

    } catch (error) {
        try { await client.query('ROLLBACK') } catch (_) { /* ignore */ }
        console.error('Error reset-password:', error)
        res.status(500).json({
            success: false,
            message: 'Error interno del servidor'
        })
    } finally {
        client.release()
    }
}

// =============================================
// SESIONES Y DISPOSITIVOS DEL USUARIO
// =============================================
// POST /auth/logout — revoca la sesión actual
const logout = async (req, res) => {
    try {
        if (req.sid) await sesiones.revocarSesion(req.sid, 'logout', req.user.id)
        res.json({ success: true, message: 'Sesión cerrada' })
    } catch (error) {
        console.error('Error logout:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

const formatSesion = (s, sidActual) => ({
    id: s.id, actual: s.id === sidActual, proveedor: s.proveedor,
    dispositivo: s.dispositivo_id ? { id: s.dispositivo_id, nombre: s.dispositivo_nombre, tipo: s.dispositivo_tipo } : null,
    ip: s.ip, ciudad: s.ciudad, pais: s.pais,
    creadaEn: s.creada_en, ultimaActividad: s.ultima_actividad, expiraEn: s.expira_en,
    enLinea: !s.revocada_en && (Date.now() - new Date(s.ultima_actividad).getTime()) < sesiones.ONLINE_MIN * 60 * 1000,
    revocadaEn: s.revocada_en, motivo: s.motivo
})
const formatDispositivo = (d) => ({
    id: d.id, nombre: d.nombre, navegador: d.navegador, sistema: d.sistema, tipo: d.tipo, huella: d.huella,
    primeraVez: d.primera_vez, ultimaVez: d.ultima_vez, ip: d.ultima_ip, ciudad: d.ultima_ciudad, pais: d.ultimo_pais,
    revocadoEn: d.revocado_en, motivoRevocado: d.motivo_revocado, sesionesActivas: parseInt(d.sesiones_activas || 0)
})

// GET /auth/sesiones — sesiones activas y dispositivos del usuario autenticado
const misSesiones = async (req, res) => {
    try {
        const userId = req.user.id
        const [ses, disp, lim] = await Promise.all([
            pool.query(
                `SELECT s.*, host(s.ip) AS ip, d.nombre AS dispositivo_nombre, d.tipo AS dispositivo_tipo
                 FROM sesiones_usuario s LEFT JOIN dispositivos_usuario d ON d.id = s.dispositivo_id
                 WHERE s.usuario_id = $1 AND s.revocada_en IS NULL AND s.expira_en > now()
                 ORDER BY s.ultima_actividad DESC`, [userId]),
            pool.query(
                `SELECT d.*, host(d.ultima_ip) AS ultima_ip,
                        (SELECT COUNT(*) FROM sesiones_usuario s WHERE s.dispositivo_id = d.id AND s.revocada_en IS NULL AND s.expira_en > now()) AS sesiones_activas
                 FROM dispositivos_usuario d WHERE d.usuario_id = $1 AND d.revocado_en IS NULL ORDER BY d.ultima_vez DESC`, [userId]),
            sesiones.limitesDe(userId)
        ])
        res.json({ success: true, data: {
            sesiones: ses.rows.map(s => formatSesion(s, req.sid)),
            dispositivos: disp.rows.map(formatDispositivo),
            limites: { maxDispositivos: lim.maxDispositivos, maxSesiones: lim.maxSesiones, aplicar: lim.aplicar, desde: sesiones.LIMITES.desde }
        } })
    } catch (error) {
        console.error('Error misSesiones:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// DELETE /auth/sesiones/:id — cerrar una sesión propia (otro dispositivo)
const cerrarSesion = async (req, res) => {
    try {
        const r = await pool.query('SELECT id FROM sesiones_usuario WHERE id = $1 AND usuario_id = $2', [req.params.id, req.user.id])
        if (!r.rows[0]) return res.status(404).json({ success: false, message: 'Sesión no encontrada' })
        await sesiones.revocarSesion(req.params.id, req.params.id === req.sid ? 'logout' : 'usuario', req.user.id)
        res.json({ success: true, message: 'Sesión cerrada' })
    } catch (error) {
        console.error('Error cerrarSesion:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

// DELETE /auth/dispositivos/:id — quitar un dispositivo propio (cierra sus sesiones)
const quitarDispositivo = async (req, res) => {
    try {
        const ok = await sesiones.revocarDispositivo(req.params.id, req.user.id, req.user.id, 'usuario')
        if (!ok) return res.status(404).json({ success: false, message: 'Dispositivo no encontrado' })
        res.json({ success: true, message: 'Dispositivo eliminado de tu cuenta' })
    } catch (error) {
        console.error('Error quitarDispositivo:', error)
        res.status(500).json({ success: false, message: 'Error interno del servidor' })
    }
}

module.exports = {
    logout,
    misSesiones,
    cerrarSesion,
    quitarDispositivo,
    formatSesion,
    formatDispositivo,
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
}
