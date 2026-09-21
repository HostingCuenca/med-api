// config/mailer.js - Envío de correos vía SMTP (Hostinger)
const nodemailer = require('nodemailer')
const path = require('path')
const fs = require('fs')

// Logos incrustados en el correo (se adjuntan como CID para que se vean sin cargar imágenes externas)
const ASSETS_DIR = path.join(__dirname, '..', 'assets')
const LOGO_MEDICONSA = path.join(ASSETS_DIR, 'mediconsa-logo.png')
const LOGO_TORISOFTT = path.join(ASSETS_DIR, 'torisoftt-logo.png')

const buildAttachments = () => {
    const attachments = []
    if (fs.existsSync(LOGO_MEDICONSA)) {
        attachments.push({ filename: 'mediconsa-logo.png', path: LOGO_MEDICONSA, cid: 'mediconsa-logo' })
    }
    if (fs.existsSync(LOGO_TORISOFTT)) {
        attachments.push({ filename: 'torisoftt-logo.png', path: LOGO_TORISOFTT, cid: 'torisoftt-logo' })
    }
    return attachments
}

const SMTP_HOST = process.env.SMTP_HOST || 'smtp.hostinger.com'
const SMTP_PORT = parseInt(process.env.SMTP_PORT, 10) || 465
// 465 => SSL directo (secure: true). 587 => STARTTLS (secure: false)
const SMTP_SECURE = process.env.SMTP_SECURE !== undefined
    ? process.env.SMTP_SECURE === 'true'
    : SMTP_PORT === 465

const DEVELOPER_NAME = process.env.DEVELOPER_NAME || 'Torisoftt'
const DEVELOPER_URL = process.env.DEVELOPER_URL || 'https://torisoftt.com'

let transporter = null

const getTransporter = () => {
    if (transporter) return transporter

    if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
        throw new Error('SMTP_USER y SMTP_PASS deben estar configurados en .env')
    }

    transporter = nodemailer.createTransport({
        host: SMTP_HOST,
        port: SMTP_PORT,
        secure: SMTP_SECURE,
        auth: {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS
        },
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 20000
    })

    return transporter
}

// Verifica credenciales y conexión con el servidor SMTP
const verifyMailer = async () => {
    await getTransporter().verify()
    return true
}

const escapeHtml = (str = '') => String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

const sendMail = async ({ to, subject, html, text, important = true }) => {
    const from = process.env.MAIL_FROM || process.env.SMTP_USER
    const info = await getTransporter().sendMail({
        from,
        to,
        subject,
        html,
        text,
        attachments: buildAttachments(),
        // Marcar como importante / prioridad alta (X-Priority, X-MSMail-Priority, Importance)
        ...(important && {
            priority: 'high',
            headers: {
                'Importance': 'high',
                'X-Priority': '1 (Highest)',
                'X-MSMail-Priority': 'High'
            }
        })
    })
    console.log(`📧 Correo enviado a ${to} (${info.messageId})`)
    return info
}

// =============================================
// PLANTILLA BASE (cabecera + pie con Torisoftt)
// =============================================
const renderLayout = ({ title, bodyHtml }) => `
<!DOCTYPE html>
<html lang="es">
<body style="margin:0;padding:0;background:#f3f6fb;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f6fb;padding:32px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 18px rgba(0,0,0,0.06);">
        <tr>
          <td style="background:linear-gradient(135deg,#1d4ed8,#16a34a);padding:28px 32px;text-align:center;">
            <img src="cid:mediconsa-logo" alt="Mediconsa" width="72" height="72"
                 style="display:inline-block;width:72px;height:72px;border-radius:50%;border:3px solid #ffffff;background:#111827;">
            <div style="color:#ffffff;font-size:22px;font-weight:bold;margin-top:12px;">Mediconsa Academy</div>
          </td>
        </tr>
        <tr>
          <td style="padding:32px;">
            <h2 style="margin:0 0 12px;font-size:20px;color:#111827;">${title}</h2>
            ${bodyHtml}
          </td>
        </tr>
        <tr>
          <td style="background:#f9fafb;padding:14px 32px;text-align:center;font-size:12px;color:#9ca3af;">
            © ${new Date().getFullYear()} Mediconsa Academy
          </td>
        </tr>
        <tr>
          <td style="background:#111827;padding:16px 32px;text-align:center;font-size:12px;color:#9ca3af;line-height:1.6;">
            <a href="${DEVELOPER_URL}" style="color:#ffffff;text-decoration:none;">
              <img src="cid:torisoftt-logo" alt="${DEVELOPER_NAME}" width="36" height="36"
                   style="display:inline-block;width:36px;height:36px;vertical-align:middle;margin-right:8px;">
              <span style="vertical-align:middle;">Esta es una plataforma desarrollada por
                <strong style="color:#ffffff;">${DEVELOPER_NAME}</strong></span>
            </a>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`

const renderButton = (url, label) => `
            <p style="text-align:center;margin:28px 0;">
              <a href="${url}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;font-weight:bold;font-size:15px;padding:14px 28px;border-radius:10px;">
                ${label}
              </a>
            </p>`

const renderFallbackLink = (url) => `
            <p style="margin:0;font-size:12px;line-height:1.6;color:#9ca3af;word-break:break-all;">
              Si el botón no funciona, copia y pega este enlace en tu navegador:<br>
              <a href="${url}" style="color:#1d4ed8;">${url}</a>
            </p>`

const textFooter = [
    '',
    'Mediconsa Academy',
    `Esta es una plataforma desarrollada por ${DEVELOPER_NAME} (${DEVELOPER_URL})`
]

// =============================================
// CORREO: RECUPERACIÓN DE CONTRASEÑA
// =============================================
const sendPasswordResetEmail = async ({ to, nombre, resetUrl, expiresMinutes }) => {
    const nombreSeguro = escapeHtml(nombre || '')
    const subject = 'Recupera tu contraseña - Mediconsa Academy'

    const text = [
        `Hola ${nombre || ''},`,
        '',
        'Recibimos una solicitud para restablecer la contraseña de tu cuenta en Mediconsa Academy.',
        'Abre el siguiente enlace para crear una nueva contraseña:',
        resetUrl,
        '',
        `Este enlace vence en ${expiresMinutes} minutos y solo puede usarse una vez.`,
        'Si no solicitaste este cambio, ignora este mensaje; tu contraseña seguirá siendo la misma.',
        ...textFooter
    ].join('\n')

    const bodyHtml = `
            <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">Hola ${nombreSeguro},</p>
            <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">
              Recibimos una solicitud para restablecer la contraseña de tu cuenta.
              Haz clic en el botón para crear una nueva contraseña.
            </p>
            ${renderButton(resetUrl, 'Restablecer contraseña')}
            <p style="margin:0 0 8px;font-size:13px;line-height:1.6;color:#6b7280;">
              Este enlace vence en <strong>${expiresMinutes} minutos</strong> y solo puede usarse una vez.
            </p>
            <p style="margin:0 0 16px;font-size:13px;line-height:1.6;color:#6b7280;">
              Si no solicitaste este cambio, ignora este mensaje. Tu contraseña seguirá siendo la misma.
            </p>
            ${renderFallbackLink(resetUrl)}`

    const html = renderLayout({ title: 'Recupera tu contraseña', bodyHtml })
    return sendMail({ to, subject, html, text })
}

// =============================================
// CORREO: VERIFICACIÓN DE CUENTA
// =============================================
const sendVerificationEmail = async ({ to, nombre, verifyUrl, expiresHours }) => {
    const nombreSeguro = escapeHtml(nombre || '')
    const subject = 'Confirma tu correo - Mediconsa Academy'

    const text = [
        `Hola ${nombre || ''},`,
        '',
        '¡Bienvenido a Mediconsa Academy! Para activar tu cuenta confirma tu correo abriendo este enlace:',
        verifyUrl,
        '',
        `Este enlace vence en ${expiresHours} horas.`,
        'Si no creaste una cuenta en Mediconsa, ignora este mensaje.',
        ...textFooter
    ].join('\n')

    const bodyHtml = `
            <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">Hola ${nombreSeguro},</p>
            <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">
              ¡Bienvenido a Mediconsa Academy! Solo falta un paso: confirma que este correo es tuyo
              para activar todas las funciones de tu cuenta.
            </p>
            ${renderButton(verifyUrl, 'Confirmar mi correo')}
            <p style="margin:0 0 8px;font-size:13px;line-height:1.6;color:#6b7280;">
              Este enlace vence en <strong>${expiresHours} horas</strong>.
            </p>
            <p style="margin:0 0 16px;font-size:13px;line-height:1.6;color:#6b7280;">
              Si no creaste una cuenta en Mediconsa, ignora este mensaje.
            </p>
            ${renderFallbackLink(verifyUrl)}`

    const html = renderLayout({ title: 'Confirma tu correo electrónico', bodyHtml })
    return sendMail({ to, subject, html, text })
}

// =============================================
// CORREO: BIENVENIDA (al crear la cuenta, con correo/clave o con Google)
// Si viene verifyUrl, incluye el botón de confirmar correo para no mandar dos correos seguidos.
// =============================================
const sendWelcomeEmail = async ({ to, nombre, loginUrl, verifyUrl = null, expiresHours = 24 }) => {
    const primerNombre = String(nombre || '').trim().split(/\s+/)[0] || ''
    const nombreSeguro = escapeHtml(primerNombre)
    const subject = '¡Te damos la bienvenida a Mediconsa!'

    const text = [
        `¡Hola ${primerNombre}!`,
        '',
        'Qué gusto tenerte en Mediconsa. Tu cuenta ya está lista.',
        'Desde tu panel podrás seguir tus clases, practicar con simulacros, leer tus manuales y ver tu avance día a día.',
        '',
        `Entra a tu cuenta: ${loginUrl}`,
        ...(verifyUrl ? ['', `Un último paso: confirma que este correo es tuyo (el enlace vence en ${expiresHours} horas):`, verifyUrl] : []),
        '',
        'Recuerda que tu cuenta es personal: úsala solo tú y desde tus propios dispositivos.',
        'Si tienes dudas, responde a este correo y te ayudamos.',
        '',
        'El equipo de Mediconsa',
        ...textFooter
    ].join('\n')

    const bodyHtml = `
            <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">¡Hola ${nombreSeguro}!</p>
            <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">
              Qué gusto tenerte en <strong>Mediconsa</strong>. Tu cuenta ya está lista: desde tu panel podrás seguir tus clases,
              practicar con simulacros, leer tus manuales y ver tu avance día a día.
            </p>
            ${renderButton(loginUrl, 'Entrar a mi cuenta')}
            ${verifyUrl ? `
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 20px;">
              <tr><td style="background:#eff6ff;border-radius:12px;padding:16px 20px;">
                <p style="margin:0 0 10px;font-size:14px;line-height:1.6;color:#1e3a8a;"><strong>Un último paso:</strong> confirma que este correo es tuyo.</p>
                <p style="margin:0;"><a href="${verifyUrl}" style="display:inline-block;background:#ffffff;color:#1d4ed8;border:1px solid #bfdbfe;text-decoration:none;font-weight:bold;font-size:14px;padding:10px 18px;border-radius:8px;">Confirmar mi correo</a></p>
                <p style="margin:10px 0 0;font-size:12px;color:#6b7280;">El enlace vence en ${expiresHours} horas.</p>
              </td></tr>
            </table>` : ''}
            <p style="margin:0 0 8px;font-size:13px;line-height:1.6;color:#6b7280;">
              Recuerda que tu cuenta es personal: úsala solo tú y desde tus propios dispositivos.
            </p>
            <p style="margin:0 0 16px;font-size:13px;line-height:1.6;color:#6b7280;">
              ¿Dudas? Responde a este correo y te ayudamos.
            </p>
            <p style="margin:0;font-size:15px;line-height:1.6;">Nos vemos adentro,<br><strong>El equipo de Mediconsa</strong></p>
            ${verifyUrl ? renderFallbackLink(verifyUrl) : ''}`

    const html = renderLayout({ title: `Te damos la bienvenida a Mediconsa${nombreSeguro ? ', ' + nombreSeguro : ''}`, bodyHtml })
    return sendMail({ to, subject, html, text, important: false })
}

module.exports = {
    getTransporter,
    verifyMailer,
    sendMail,
    sendPasswordResetEmail,
    sendVerificationEmail,
    sendWelcomeEmail
}