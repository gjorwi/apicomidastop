import nodemailer from 'nodemailer';

const DEFAULT_FROM = 'soporte@comidastop.app';

let transporter = null;

function smtpSettings() {
  const host = String(process.env.SMTP_HOST || '').trim();
  const port = Number(process.env.SMTP_PORT || 587) || 587;
  const secure =
    String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;
  const user = String(process.env.SMTP_USER || '').trim();
  const pass = String(process.env.SMTP_PASS || '');
  return { host, port, secure, user, pass };
}

export function isMailConfigured() {
  const { host, user, pass } = smtpSettings();
  return Boolean(host && user && pass);
}

function getTransporter() {
  if (transporter) return transporter;
  const { host, port, secure, user, pass } = smtpSettings();
  if (!host || !user || !pass) {
    throw new Error(
      'El envío de correos no está configurado. Agrega SMTP_HOST, SMTP_USER y SMTP_PASS en la API.',
    );
  }
  transporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000,
  });
  return transporter;
}

export async function sendMail({ to, subject, text, html }) {
  const { user } = smtpSettings();
  const configuredFrom = String(
    process.env.MAIL_FROM || process.env.EMAIL_FROM || DEFAULT_FROM,
  ).trim();
  const fromAddress = configuredFrom || user || DEFAULT_FROM;
  const from = fromAddress.includes('<')
    ? fromAddress
    : `comidasTop <${fromAddress}>`;

  return getTransporter().sendMail({
    from,
    to,
    subject,
    text,
    html,
  });
}
