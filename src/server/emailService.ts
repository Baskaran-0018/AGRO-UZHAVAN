import crypto from 'crypto';
import nodemailer from 'nodemailer';

interface OtpRecord {
  codeHash: string;
  expiresAt: number;
  attempts: number;
  lastSentAt: number;
}

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RESEND_COOLDOWN_MS = 30 * 1000; // 30 seconds
const MAX_VERIFY_ATTEMPTS = 5;

const otpStore = new Map<string, OtpRecord>();
const consumedTokenIds = new Set<string>();

function normalizeEmail(email: string): string {
  return String(email || '').trim().toLowerCase();
}

function getOtpSecret(): string {
  return (
    process.env.OTP_SECRET ||
    process.env.SMTP_PASS ||
    process.env.GEMINI_API_KEY ||
    'agro-uzhavan-local-otp-secret'
  );
}

function hashOtp(email: string, otp: string): string {
  return crypto
    .createHmac('sha256', getOtpSecret())
    .update(`${normalizeEmail(email)}:${otp}`)
    .digest('hex');
}

function createSignedOtpToken(email: string, codeHash: string, expiresAt: number): string {
  const jti = crypto.randomBytes(8).toString('hex');
  const payload = Buffer.from(
    JSON.stringify({ email: normalizeEmail(email), codeHash, expiresAt, jti }),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getOtpSecret())
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifySignedOtpToken(
  token: string,
  email: string,
  otp: string
): { valid: boolean; reason?: string } {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) {
    return { valid: false, reason: 'Invalid verification session.' };
  }

  const [payloadB64, providedSig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getOtpSecret())
    .update(payloadB64)
    .digest('base64url');

  const sigA = Buffer.from(providedSig);
  const sigB = Buffer.from(expectedSig);
  if (sigA.length !== sigB.length || !crypto.timingSafeEqual(sigA, sigB)) {
    return { valid: false, reason: 'Invalid verification session.' };
  }

  let parsed: { email: string; codeHash: string; expiresAt: number; jti: string };
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'Malformed verification token.' };
  }

  if (consumedTokenIds.has(parsed.jti)) {
    return { valid: false, reason: 'This verification code has already been used.' };
  }

  if (parsed.email !== normalizeEmail(email)) {
    return { valid: false, reason: 'Email address does not match the requested code.' };
  }

  if (Date.now() > parsed.expiresAt) {
    return { valid: false, reason: 'Verification code has expired. Please request a new code.' };
  }

  const candidateHash = hashOtp(email, otp);
  const hashA = Buffer.from(candidateHash, 'hex');
  const hashB = Buffer.from(parsed.codeHash, 'hex');
  if (hashA.length !== hashB.length || !crypto.timingSafeEqual(hashA, hashB)) {
    return { valid: false, reason: 'Incorrect verification code. Please check your email and try again.' };
  }

  consumedTokenIds.add(parsed.jti);
  return { valid: true };
}

function getSmtpConfig() {
  const host = (process.env.SMTP_HOST || '').trim();
  const port = Number(process.env.SMTP_PORT || 465);
  const secureRaw = (process.env.SMTP_SECURE || '').trim().toLowerCase();
  const secure = secureRaw ? secureRaw === 'true' : port === 465;
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();
  const from = (process.env.SMTP_FROM || (user ? `AGRO UZHAVAN <${user}>` : '')).trim();

  if (!host || !user || !pass) {
    throw new Error('SMTP email service is not configured on the server.');
  }

  return { host, port, secure, user, pass, from };
}

function buildOtpEmailHtml(otp: string, recipientName: string, purpose: 'login' | 'signup'): string {
  const heading =
    purpose === 'signup'
      ? 'Verify your email to create your Agro Uzhavan account'
      : 'Sign in to Agro Uzhavan';
  const greeting = recipientName ? `Hello ${recipientName},` : 'Hello Farmer,';

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:0;background-color:#f4f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:480px;background:#ffffff;border-radius:16px;border:1px solid #d1fae5;overflow:hidden;box-shadow:0 8px 24px rgba(15,23,42,0.06);">
          <tr>
            <td style="background:linear-gradient(135deg,#065f46,#059669);padding:24px 28px;color:#ffffff;">
              <div style="font-size:18px;font-weight:800;letter-spacing:-0.3px;">🌱 AGRO UZHAVAN</div>
              <div style="font-size:12px;color:#a7f3d0;margin-top:4px;">Precision Agriculture &amp; Farm Intelligence</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <p style="margin:0 0 12px;font-size:15px;font-weight:600;color:#0f172a;">${greeting}</p>
              <p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#475569;">
                ${heading}. Use the 6-digit verification code below to complete your verification:
              </p>
              <div style="background:#ecfdf5;border:1px dashed #10b981;border-radius:12px;padding:18px;text-align:center;margin:0 0 20px;">
                <div style="font-size:32px;font-weight:800;letter-spacing:8px;color:#065f46;font-family:'Courier New',monospace;">${otp}</div>
              </div>
              <p style="margin:0 0 8px;font-size:13px;color:#475569;">
                This code expires in <strong>10 minutes</strong>.
              </p>
              <p style="margin:0;font-size:12px;color:#64748b;line-height:1.5;">
                If you did not request this code, you can safely ignore this email. Never share your verification code with anyone.
              </p>
            </td>
          </tr>
          <tr>
            <td style="background:#f8fafc;padding:16px 28px;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;text-align:center;">
              Agro Uzhavan · Automated Security Verification
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export async function sendEmailOtp(params: {
  email: string;
  name?: string;
  purpose?: 'login' | 'signup';
}): Promise<{ success: boolean; message: string; expiresInSeconds: number; otpToken: string }> {
  const email = normalizeEmail(params.email);
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) {
    throw new Error('Please enter a valid email address.');
  }

  const existing = otpStore.get(email);
  const now = Date.now();
  if (existing && now - existing.lastSentAt < RESEND_COOLDOWN_MS) {
    const waitSec = Math.ceil((RESEND_COOLDOWN_MS - (now - existing.lastSentAt)) / 1000);
    throw new Error(`Please wait ${waitSec}s before requesting another verification code.`);
  }

  const smtp = getSmtpConfig();
  const otp = crypto.randomInt(100000, 1000000).toString();
  const codeHash = hashOtp(email, otp);
  const expiresAt = now + OTP_TTL_MS;
  const purpose = params.purpose === 'signup' ? 'signup' : 'login';
  const safeName = (params.name || '').replace(/[<>]/g, '').trim();

  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: {
      user: smtp.user,
      pass: smtp.pass,
    },
  });

  const subject =
    purpose === 'signup'
      ? `Agro Uzhavan Sign-Up Verification Code: ${otp}`
      : `Agro Uzhavan Login Verification Code: ${otp}`;

  await transporter.sendMail({
    from: smtp.from,
    to: email,
    subject,
    text: `Your Agro Uzhavan verification code is: ${otp}\n\nThis code expires in 10 minutes. If you did not request this, please ignore this email.`,
    html: buildOtpEmailHtml(otp, safeName, purpose),
  });

  otpStore.set(email, {
    codeHash,
    expiresAt,
    attempts: 0,
    lastSentAt: now,
  });

  const otpToken = createSignedOtpToken(email, codeHash, expiresAt);

  return {
    success: true,
    message: `Verification code sent to ${email}`,
    expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
    otpToken,
  };
}

export function verifyEmailOtp(params: {
  email: string;
  otp: string;
  otpToken?: string;
}): { verified: boolean; email: string; error?: string } {
  const email = normalizeEmail(params.email);
  const otp = String(params.otp || '').replace(/\D/g, '');

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { verified: false, email, error: 'Please enter a valid email address.' };
  }

  if (otp.length !== 6) {
    return { verified: false, email, error: 'Please enter the 6-digit verification code.' };
  }

  const record = otpStore.get(email);
  if (record) {
    if (Date.now() > record.expiresAt) {
      otpStore.delete(email);
      return {
        verified: false,
        email,
        error: 'Verification code has expired. Please request a new code.',
      };
    }

    if (record.attempts >= MAX_VERIFY_ATTEMPTS) {
      otpStore.delete(email);
      return {
        verified: false,
        email,
        error: 'Too many invalid attempts. Please request a new verification code.',
      };
    }

    const candidateHash = hashOtp(email, otp);
    const hashA = Buffer.from(candidateHash, 'hex');
    const hashB = Buffer.from(record.codeHash, 'hex');
    if (hashA.length === hashB.length && crypto.timingSafeEqual(hashA, hashB)) {
      otpStore.delete(email);
      return { verified: true, email };
    }

    record.attempts += 1;
    const remaining = MAX_VERIFY_ATTEMPTS - record.attempts;
    return {
      verified: false,
      email,
      error:
        remaining > 0
          ? `Incorrect verification code (${remaining} attempt${remaining === 1 ? '' : 's'} remaining).`
          : 'Too many invalid attempts. Please request a new verification code.',
    };
  }

  // Fallback for serverless / HMR reload if signed token was supplied
  if (params.otpToken) {
    const tokenCheck = verifySignedOtpToken(params.otpToken, email, otp);
    if (tokenCheck.valid) {
      return { verified: true, email };
    }
    return {
      verified: false,
      email,
      error: tokenCheck.reason || 'Invalid or expired verification code.',
    };
  }

  return {
    verified: false,
    email,
    error: 'No active verification code found for this email. Please request a new code.',
  };
}

