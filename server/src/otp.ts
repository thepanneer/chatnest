import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { normalizeEmail, normalizePhone } from "../../shared/contact.ts";
import { takeToken } from "./security.ts";

export type OtpChannel = "phone" | "email";
export type OtpPurpose = "signup" | "login" | "link";

export const OTP_MAX_ATTEMPTS = 5;
const PHONE_TTL_MS = 5 * 60 * 1000;
const EMAIL_TTL_MS = 10 * 60 * 1000;
const TWILIO_VERIFY_MARK = "twilio-verify";

export type DeliveryMode = "twilio" | "twilio-verify" | "smtp" | "resend" | "console" | "demo" | "unconfigured";

let ephemeralSecret: string | null = null;
let warnedSecret = false;

export function otpHmacSecret(): string {
  const configured = process.env.OTP_HMAC_SECRET?.trim();
  if (configured && configured.length >= 16) return configured;
  if (!ephemeralSecret) {
    ephemeralSecret = randomBytes(32).toString("hex");
    if (process.env.NODE_ENV === "production" && !warnedSecret) {
      warnedSecret = true;
      console.warn("OTP_HMAC_SECRET is not set. One-time codes will not survive a restart.");
    }
  }
  return ephemeralSecret;
}

export function generateOtpCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

export function otpLifetimeMs(channel: OtpChannel): number {
  return channel === "email" ? EMAIL_TTL_MS : PHONE_TTL_MS;
}

export function resendCooldownMs(): number {
  const raw = Number(process.env.OTP_RESEND_MS || 45_000);
  if (!Number.isFinite(raw)) return 45_000;
  return Math.min(60_000, Math.max(30_000, Math.floor(raw)));
}

export function resendDelayMs(createdAt: number, now: number): number {
  return Math.max(0, createdAt + resendCooldownMs() - now);
}

export function hashOtpCode(input: {
  channel: OtpChannel;
  target: string;
  purpose: OtpPurpose;
  code: string;
  secret?: string;
}): string {
  return createHmac("sha256", input.secret ?? otpHmacSecret())
    .update(`${input.channel}|${input.purpose}|${input.target}|${input.code}`)
    .digest("hex");
}

/** Constant-time check of a stored hex digest. A bad length still runs a compare. */
export function otpCodeMatches(
  storedHash: string,
  input: { channel: OtpChannel; target: string; purpose: OtpPurpose; code: string; secret?: string },
): boolean {
  const computed = hashOtpCode(input);
  const left = Buffer.from(computed);
  const right = Buffer.alloc(left.length);
  Buffer.from(storedHash).copy(right);
  const equal = timingSafeEqual(left, right);
  return equal && storedHash.length === computed.length;
}

export function challengeOpen(row: { expiresAt: number; consumedAt: number | null; attempts: number }, now: number): boolean {
  return row.consumedAt == null && row.attempts < OTP_MAX_ATTEMPTS && row.expiresAt > now;
}

export function nextAttempts(attempts: number): { attempts: number; locked: boolean } {
  const next = attempts + 1;
  return { attempts: next, locked: next >= OTP_MAX_ATTEMPTS };
}

function envName(name: string): string {
  return process.env[name]?.trim().toLowerCase() ?? "";
}

function twilioReady(): boolean {
  const sid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const token = process.env.TWILIO_AUTH_TOKEN?.trim();
  const from = process.env.TWILIO_FROM?.trim() || process.env.TWILIO_MESSAGING_SERVICE_SID?.trim();
  const verify = process.env.TWILIO_VERIFY_SERVICE_SID?.trim();
  return Boolean(sid && token && (from || verify));
}

function smtpReady(): boolean {
  return Boolean(process.env.SMTP_HOST?.trim() && process.env.EMAIL_FROM?.trim());
}

/** How this channel will deliver a code. Twilio, SMTP, and Resend turn demo mode off for that channel only. */
export function deliveryMode(channel: OtpChannel): DeliveryMode {
  if (channel === "phone") {
    const provider = envName("SMS_PROVIDER");
    if (provider === "console") return "console";
    if (provider === "twilio" || (!provider && twilioReady())) {
      return process.env.TWILIO_VERIFY_SERVICE_SID?.trim() ? "twilio-verify" : "twilio";
    }
    if (provider) return "unconfigured";
    if (process.env.OTP_DEMO_MODE === "1") return "demo";
    return "unconfigured";
  }
  const provider = envName("EMAIL_PROVIDER");
  if (provider === "console") return "console";
  if (provider === "smtp" || (!provider && smtpReady())) return "smtp";
  if (provider === "resend" || (!provider && process.env.RESEND_API_KEY?.trim())) return "resend";
  if (provider) return "unconfigured";
  if (process.env.OTP_DEMO_MODE === "1") return "demo";
  return "unconfigured";
}

export function demoCodeVisible(channel: OtpChannel): boolean {
  const mode = deliveryMode(channel);
  if (mode === "demo") return true;
  return mode === "console" && process.env.OTP_DEMO_MODE === "1";
}

export function isTwilioVerifyHash(hash: string): boolean {
  return hash === TWILIO_VERIFY_MARK;
}

export function twilioVerifyMark(): string {
  return TWILIO_VERIFY_MARK;
}

function positiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name] || fallback);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function rateWindow(): number {
  return positiveInt("OTP_RATE_WINDOW_MS", 15 * 60 * 1000);
}

export function allowOtpSend(targetKey: string, ip: string, now = Date.now()): { ok: boolean; retryAfter: number } {
  const windowMs = rateWindow();
  const byTarget = takeToken(`otp-send:${targetKey}`, now, positiveInt("OTP_SEND_TARGET_MAX", 5), windowMs);
  if (!byTarget.ok) return byTarget;
  return takeToken(`otp-send-ip:${ip}`, now, positiveInt("OTP_SEND_IP_MAX", 20), windowMs);
}

export function allowOtpVerify(targetKey: string, ip: string, now = Date.now()): { ok: boolean; retryAfter: number } {
  const windowMs = rateWindow();
  const byTarget = takeToken(`otp-verify:${targetKey}`, now, positiveInt("OTP_VERIFY_TARGET_MAX", 10), windowMs);
  if (!byTarget.ok) return byTarget;
  return takeToken(`otp-verify-ip:${ip}`, now, positiveInt("OTP_VERIFY_IP_MAX", 40), windowMs);
}

export function maskTarget(channel: OtpChannel, target: string): string {
  if (channel === "email") {
    const at = target.indexOf("@");
    if (at <= 0) return "***";
    return `${target.slice(0, 1)}***@${target.slice(at + 1)}`;
  }
  if (target.length < 6) return "***";
  return `${target.slice(0, 3)}******${target.slice(-2)}`;
}

export function normalizeTarget(channel: OtpChannel, input: string): string | null {
  if (channel === "email") return normalizeEmail(input);
  return normalizePhone(input);
}

export function emailBodies(code: string): { subject: string; text: string; html: string } {
  const minutes = EMAIL_TTL_MS / 60_000;
  const subject = "Your ChatNest code";
  const text = [
    `Your ChatNest code is ${code}.`,
    "",
    `It expires in ${minutes} minutes. If you didn't ask for this, you can ignore this email.`,
    "",
    "ChatNest",
  ].join("\n");
  const html = `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;background:#efe4d2;font-family:Georgia,'Iowan Old Style',serif;color:#1c1814;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#efe4d2;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;background:#fffaf3;border-radius:24px;padding:32px 28px;">
        <tr><td style="font-size:28px;letter-spacing:-0.03em;">ChatNest</td></tr>
        <tr><td style="padding-top:12px;font-family:Arial,sans-serif;font-size:16px;line-height:1.5;">Use this code to continue. It expires in ${minutes} minutes.</td></tr>
        <tr><td style="padding-top:22px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:36px;letter-spacing:0.28em;color:#143d2c;">${code}</td></tr>
        <tr><td style="padding-top:22px;font-family:Arial,sans-serif;font-size:13px;line-height:1.5;color:#6f655b;">If you didn't ask for a code, you can ignore this email. Nobody at ChatNest will ask you to read it aloud.</td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
  return { subject, text, html };
}

export class DeliveryFailed extends Error {
  constructor() {
    super("delivery failed");
  }
}

async function twilioForm(url: string, params: URLSearchParams): Promise<Response> {
  const sid = process.env.TWILIO_ACCOUNT_SID?.trim() ?? "";
  const token = process.env.TWILIO_AUTH_TOKEN?.trim() ?? "";
  return fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params,
  });
}

async function sendTwilioSms(to: string, code: string): Promise<void> {
  const sid = process.env.TWILIO_ACCOUNT_SID?.trim() ?? "";
  const params = new URLSearchParams({
    To: to,
    Body: `Your ChatNest code is ${code}. It expires in 5 minutes.`,
  });
  const messagingService = process.env.TWILIO_MESSAGING_SERVICE_SID?.trim();
  const from = process.env.TWILIO_FROM?.trim();
  if (messagingService) params.set("MessagingServiceSid", messagingService);
  else if (from) params.set("From", from);
  else throw new DeliveryFailed();
  const response = await twilioForm(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, params);
  if (!response.ok) throw new DeliveryFailed();
}

async function sendTwilioVerify(to: string): Promise<void> {
  const service = process.env.TWILIO_VERIFY_SERVICE_SID?.trim() ?? "";
  const response = await twilioForm(`https://verify.twilio.com/v2/Services/${encodeURIComponent(service)}/Verifications`, new URLSearchParams({
    To: to,
    Channel: "sms",
  }));
  if (!response.ok) throw new DeliveryFailed();
}

export async function checkTwilioVerify(to: string, code: string): Promise<boolean> {
  const service = process.env.TWILIO_VERIFY_SERVICE_SID?.trim() ?? "";
  if (!service) return false;
  const response = await twilioForm(
    `https://verify.twilio.com/v2/Services/${encodeURIComponent(service)}/VerificationCheck`,
    new URLSearchParams({ To: to, Code: code }),
  );
  if (!response.ok) return false;
  const body = (await response.json().catch(() => null)) as { status?: string } | null;
  return body?.status === "approved";
}

async function sendSmtp(to: string, code: string): Promise<void> {
  const nodemailer = await import("nodemailer");
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = process.env.SMTP_SECURE === "1" || process.env.SMTP_SECURE === "true" || port === 465;
  const user = process.env.SMTP_USER?.trim();
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number.isFinite(port) ? port : 587,
    secure,
    auth: user ? { user, pass: process.env.SMTP_PASS ?? "" } : undefined,
  });
  const message = emailBodies(code);
  await transport.sendMail({
    from: process.env.EMAIL_FROM,
    to,
    subject: message.subject,
    text: message.text,
    html: message.html,
  });
}

async function sendResend(to: string, code: string): Promise<void> {
  const message = emailBodies(code);
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY?.trim() ?? ""}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM,
      to: [to],
      subject: message.subject,
      html: message.html,
      text: message.text,
    }),
  });
  if (!response.ok) throw new DeliveryFailed();
}

/** Sends a code. Console mode logs it. Demo mode does not. Real providers throw DeliveryFailed without the code in the message. */
export async function deliverOtp(channel: OtpChannel, target: string, code: string): Promise<void> {
  const mode = deliveryMode(channel);
  if (mode === "demo" || mode === "unconfigured") return;
  if (mode === "console") {
    console.info(`ChatNest OTP ${channel} ${maskTarget(channel, target)}: ${code}`);
    return;
  }
  try {
    if (mode === "twilio") await sendTwilioSms(target, code);
    else if (mode === "twilio-verify") await sendTwilioVerify(target);
    else if (mode === "smtp") await sendSmtp(target, code);
    else if (mode === "resend") await sendResend(target, code);
  } catch (error) {
    if (error instanceof DeliveryFailed) throw error;
    throw new DeliveryFailed();
  }
}
