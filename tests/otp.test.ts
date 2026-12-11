import assert from "node:assert/strict";
import test from "node:test";
import { normalizeEmail, normalizePhone } from "../shared/contact.ts";
import { resetRateLimits } from "../server/src/security.ts";
import {
  OTP_MAX_ATTEMPTS,
  allowOtpSend,
  allowOtpVerify,
  challengeOpen,
  deliveryMode,
  demoCodeVisible,
  emailBodies,
  generateOtpCode,
  hashOtpCode,
  nextAttempts,
  otpCodeMatches,
  otpLifetimeMs,
  resendCooldownMs,
  resendDelayMs,
  deliverOtp,
} from "../server/src/otp.ts";

const sample = { channel: "phone" as const, target: "+14155552671", purpose: "login" as const, code: "042013", secret: "unit-test-secret-value" };

test("otp codes are six digits and are stored as a bound hash", () => {
  const seen = new Set<string>();
  for (let index = 0; index < 40; index += 1) {
    const code = generateOtpCode();
    assert.match(code, /^\d{6}$/);
    seen.add(code);
  }
  assert.ok(seen.size > 1);
  const hash = hashOtpCode(sample);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hash.includes(sample.code), false);
  assert.equal(hash, hashOtpCode(sample));
  assert.notEqual(hash, hashOtpCode({ ...sample, code: "042014" }));
  assert.notEqual(hash, hashOtpCode({ ...sample, target: "+14155552672" }));
  assert.notEqual(hash, hashOtpCode({ ...sample, purpose: "signup" }));
  assert.notEqual(hash, hashOtpCode({ ...sample, channel: "email", target: "a@example.com" }));
  assert.equal(otpCodeMatches(hash, sample), true);
  assert.equal(otpCodeMatches(hash, { ...sample, code: "000000" }), false);
  assert.equal(otpCodeMatches("short", sample), false);
  assert.equal(otpCodeMatches(`${hash}aa`, sample), false);
});

test("phone codes expire in five minutes and email codes in ten", () => {
  assert.equal(otpLifetimeMs("phone"), 5 * 60 * 1000);
  assert.equal(otpLifetimeMs("email"), 10 * 60 * 1000);
  const now = 1_000_000;
  assert.equal(challengeOpen({ expiresAt: now + 1, consumedAt: null, attempts: 0 }, now), true);
  assert.equal(challengeOpen({ expiresAt: now, consumedAt: null, attempts: 0 }, now), false);
  assert.equal(challengeOpen({ expiresAt: now + 1, consumedAt: now, attempts: 0 }, now), false);
  assert.equal(challengeOpen({ expiresAt: now + 1, consumedAt: null, attempts: OTP_MAX_ATTEMPTS }, now), false);
  assert.equal(nextAttempts(3).locked, false);
  assert.equal(nextAttempts(4).locked, true);
  assert.equal(nextAttempts(4).attempts, 5);
});

test("resend cooldown stays between 30 and 60 seconds", () => {
  const previous = process.env.OTP_RESEND_MS;
  delete process.env.OTP_RESEND_MS;
  assert.equal(resendCooldownMs(), 45_000);
  process.env.OTP_RESEND_MS = "1000";
  assert.equal(resendCooldownMs(), 30_000);
  process.env.OTP_RESEND_MS = "120000";
  assert.equal(resendCooldownMs(), 60_000);
  assert.equal(resendDelayMs(1_000, 1_000), 60_000);
  assert.equal(resendDelayMs(1_000, 1_000 + 60_000), 0);
  if (previous === undefined) delete process.env.OTP_RESEND_MS;
  else process.env.OTP_RESEND_MS = previous;
});

test("send and verify are limited per target and per ip", () => {
  resetRateLimits();
  const previousTarget = process.env.OTP_SEND_TARGET_MAX;
  const previousIp = process.env.OTP_SEND_IP_MAX;
  const previousVerify = process.env.OTP_VERIFY_TARGET_MAX;
  process.env.OTP_SEND_TARGET_MAX = "2";
  process.env.OTP_SEND_IP_MAX = "5";
  process.env.OTP_VERIFY_TARGET_MAX = "2";
  const now = 5_000_000;
  assert.equal(allowOtpSend("phone:+14155550100", "203.0.113.5", now).ok, true);
  assert.equal(allowOtpSend("phone:+14155550100", "203.0.113.6", now).ok, true);
  const blocked = allowOtpSend("phone:+14155550100", "203.0.113.7", now);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfter > 0);
  assert.equal(allowOtpSend("phone:+14155550101", "203.0.113.8", now).ok, true);
  assert.equal(allowOtpVerify("email:a@example.com", "203.0.113.9", now).ok, true);
  assert.equal(allowOtpVerify("email:a@example.com", "203.0.113.10", now).ok, true);
  assert.equal(allowOtpVerify("email:a@example.com", "203.0.113.11", now).ok, false);
  if (previousTarget === undefined) delete process.env.OTP_SEND_TARGET_MAX;
  else process.env.OTP_SEND_TARGET_MAX = previousTarget;
  if (previousIp === undefined) delete process.env.OTP_SEND_IP_MAX;
  else process.env.OTP_SEND_IP_MAX = previousIp;
  if (previousVerify === undefined) delete process.env.OTP_VERIFY_TARGET_MAX;
  else process.env.OTP_VERIFY_TARGET_MAX = previousVerify;
  resetRateLimits();
});

test("demo mode is per channel and real providers disable it", () => {
  const previous = {
    SMS_PROVIDER: process.env.SMS_PROVIDER,
    EMAIL_PROVIDER: process.env.EMAIL_PROVIDER,
    OTP_DEMO_MODE: process.env.OTP_DEMO_MODE,
    TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID,
    TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN,
    TWILIO_FROM: process.env.TWILIO_FROM,
    TWILIO_VERIFY_SERVICE_SID: process.env.TWILIO_VERIFY_SERVICE_SID,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    SMTP_HOST: process.env.SMTP_HOST,
    EMAIL_FROM: process.env.EMAIL_FROM,
  };
  const clear = () => {
    for (const key of Object.keys(previous)) delete process.env[key];
  };
  clear();
  process.env.OTP_DEMO_MODE = "1";
  assert.equal(deliveryMode("phone"), "demo");
  assert.equal(deliveryMode("email"), "demo");
  assert.equal(demoCodeVisible("phone"), true);
  process.env.SMS_PROVIDER = "twilio";
  assert.equal(deliveryMode("phone"), "twilio");
  assert.equal(demoCodeVisible("phone"), false);
  assert.equal(deliveryMode("email"), "demo");
  process.env.TWILIO_VERIFY_SERVICE_SID = "VA123";
  assert.equal(deliveryMode("phone"), "twilio-verify");
  delete process.env.SMS_PROVIDER;
  delete process.env.TWILIO_VERIFY_SERVICE_SID;
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_test";
  assert.equal(deliveryMode("email"), "resend");
  assert.equal(demoCodeVisible("email"), false);
  assert.equal(deliveryMode("phone"), "demo");
  process.env.EMAIL_PROVIDER = "smtp";
  assert.equal(deliveryMode("email"), "smtp");
  process.env.EMAIL_PROVIDER = "console";
  process.env.SMS_PROVIDER = "console";
  assert.equal(deliveryMode("email"), "console");
  assert.equal(demoCodeVisible("email"), true);
  delete process.env.OTP_DEMO_MODE;
  assert.equal(demoCodeVisible("email"), false);
  process.env.SMS_PROVIDER = "firebase";
  assert.equal(deliveryMode("phone"), "unconfigured");
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("console delivery logs the code and a broken twilio call does not", async () => {
  const previousProvider = process.env.SMS_PROVIDER;
  const previousDemo = process.env.OTP_DEMO_MODE;
  const previousSid = process.env.TWILIO_ACCOUNT_SID;
  const previousToken = process.env.TWILIO_AUTH_TOKEN;
  const previousFrom = process.env.TWILIO_FROM;
  const logs: string[] = [];
  const originalInfo = console.info;
  const originalFetch = globalThis.fetch;
  console.info = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    delete process.env.OTP_DEMO_MODE;
    process.env.SMS_PROVIDER = "console";
    await deliverOtp("phone", "+14155552671", "042013");
    assert.match(logs.join("\n"), /042013/);
    logs.length = 0;
    process.env.SMS_PROVIDER = "twilio";
    process.env.TWILIO_ACCOUNT_SID = "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
    process.env.TWILIO_AUTH_TOKEN = "token";
    process.env.TWILIO_FROM = "+15550001111";
    process.env.OTP_DEMO_MODE = "1";
    globalThis.fetch = async () => new Response("nope", { status: 500 });
    await assert.rejects(() => deliverOtp("phone", "+14155552671", "042013"));
    assert.equal(logs.join("\n").includes("042013"), false);
  } finally {
    console.info = originalInfo;
    globalThis.fetch = originalFetch;
    if (previousProvider === undefined) delete process.env.SMS_PROVIDER;
    else process.env.SMS_PROVIDER = previousProvider;
    if (previousDemo === undefined) delete process.env.OTP_DEMO_MODE;
    else process.env.OTP_DEMO_MODE = previousDemo;
    if (previousSid === undefined) delete process.env.TWILIO_ACCOUNT_SID;
    else process.env.TWILIO_ACCOUNT_SID = previousSid;
    if (previousToken === undefined) delete process.env.TWILIO_AUTH_TOKEN;
    else process.env.TWILIO_AUTH_TOKEN = previousToken;
    if (previousFrom === undefined) delete process.env.TWILIO_FROM;
    else process.env.TWILIO_FROM = previousFrom;
  }
});

test("the email template names ChatNest and the ten minute expiry", () => {
  const message = emailBodies("042013");
  assert.match(message.subject, /ChatNest/);
  assert.match(message.text, /042013/);
  assert.match(message.text, /10 minutes/);
  assert.match(message.html, /ChatNest/);
  assert.match(message.html, /042013/);
  assert.equal(/whatsapp/i.test(message.html + message.text), false);
});

test("email addresses are lowercase and phone numbers are E.164", () => {
  assert.equal(normalizeEmail("  Ada@Example.COM "), "ada@example.com");
  assert.equal(normalizeEmail("not an email"), null);
  assert.equal(normalizeEmail("a@b"), null);
  assert.equal(normalizePhone("+1 (415) 555-2671"), "+14155552671");
  assert.equal(normalizePhone("4155552671", "US"), "+14155552671");
  assert.equal(normalizePhone("123"), null);
});
