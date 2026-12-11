import type { Request, Response, Router } from "express";
import type { PublicUser } from "../../shared/types.ts";
import {
  activeOtp,
  bumpOtpAttempts,
  consumeOtp,
  createSession,
  createUser,
  getSessionUser,
  getUserByEmail,
  getUserByPhone,
  getUserByUsername,
  insertOtp,
  latestOtp,
  setUserContact,
  userIdForContact,
  type DB,
  type UserRow,
} from "./db.ts";
import {
  allowOtpSend,
  allowOtpVerify,
  challengeOpen,
  checkTwilioVerify,
  deliverOtp,
  deliveryMode,
  demoCodeVisible,
  generateOtpCode,
  hashOtpCode,
  isTwilioVerifyHash,
  nextAttempts,
  normalizeTarget,
  otpCodeMatches,
  otpLifetimeMs,
  resendCooldownMs,
  resendDelayMs,
  twilioVerifyMark,
  type OtpChannel,
  type OtpPurpose,
} from "./otp.ts";
import {
  displaySchema,
  hashPassword,
  HttpError,
  newId,
  newToken,
  parsePublicKey,
  sessionExpiry,
  setSessionCookie,
  usernameSchema,
} from "./security.ts";
import { randomBytes } from "node:crypto";

type AccountResponse = { user: PublicUser; phone: string | null; email: string | null };

const GENERIC_CODE = "That code is incorrect or expired.";
const CHANNELS = new Set<OtpChannel>(["phone", "email"]);
const PURPOSES = new Set<OtpPurpose>(["signup", "login", "link"]);

function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

async function requireUser(db: DB, req: Request): Promise<UserRow> {
  const sessionId = req.cookies?.cn_session;
  if (typeof sessionId !== "string") throw new HttpError(401, "Unauthorized");
  const user = await getSessionUser(db, sessionId, Date.now());
  if (!user) throw new HttpError(401, "Unauthorized");
  return user;
}

function readChannel(value: unknown): OtpChannel {
  if (value === "phone" || value === "email") return value;
  throw new HttpError(400, "Invalid request.");
}

function readPurpose(value: unknown): OtpPurpose {
  if (value === "signup" || value === "login" || value === "link") return value;
  throw new HttpError(400, "Invalid request.");
}

function targetOrThrow(channel: OtpChannel, input: unknown): string {
  if (typeof input !== "string") {
    throw new HttpError(400, channel === "email" ? "Enter a valid email address." : "Enter a valid phone number.");
  }
  const target = normalizeTarget(channel, input);
  if (!target) throw new HttpError(400, channel === "email" ? "Enter a valid email address." : "Enter a valid phone number.");
  return target;
}

function sendBody(channel: OtpChannel, code: string, extra: Record<string, unknown> = {}) {
  const demo = demoCodeVisible(channel);
  return {
    ok: true,
    retryAfterMs: resendCooldownMs(),
    demo,
    ...(demo ? { demoCode: code } : {}),
    ...extra,
  };
}

async function userForTarget(db: DB, channel: OtpChannel, target: string): Promise<UserRow | null> {
  return channel === "phone" ? getUserByPhone(db, target) : getUserByEmail(db, target);
}

export function attachOtpRoutes(
  router: Router,
  db: DB,
  accountResponse: (row: UserRow) => Promise<AccountResponse>,
  asyncRoute: (handler: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: (error?: unknown) => void) => void,
): void {
  router.post("/auth/otp/send", asyncRoute(async (req, res) => {
    const channel = readChannel(req.body?.channel);
    const purpose = readPurpose(req.body?.purpose);
    const target = targetOrThrow(channel, req.body?.target);
    const mode = deliveryMode(channel);
    if (mode === "unconfigured") throw new HttpError(503, "Codes can't be sent right now.");

    let self: UserRow | null = null;
    if (purpose === "link") self = await requireUser(db, req);

    const owner = await userIdForContact(db, channel, target);
    if (purpose === "link" && self && owner === self.id) {
      res.json({ ok: true, alreadyVerified: true, retryAfterMs: 0, demo: false });
      return;
    }

    const now = Date.now();
    const previous = await latestOtp(db, channel, target);
    if (previous) {
      const wait = resendDelayMs(previous.created_at, now);
      if (wait > 0) {
        res.set("Retry-After", String(Math.ceil(wait / 1000)));
        throw new HttpError(429, "Please wait before requesting another code.");
      }
    }

    const limited = allowOtpSend(`${channel}:${target}`, clientIp(req));
    if (!limited.ok) {
      res.set("Retry-After", String(limited.retryAfter));
      throw new HttpError(429, "Too many attempts. Try again shortly.");
    }

    const code = generateOtpCode();
    const useVerify = mode === "twilio-verify" && channel === "phone";
    const deliver = purpose === "login" ? Boolean(owner) : true;
    await insertOtp(db, {
      id: newId(),
      channel,
      target,
      codeHash: useVerify && deliver ? twilioVerifyMark() : hashOtpCode({ channel, target, purpose, code }),
      purpose,
      expiresAt: now + otpLifetimeMs(channel),
      createdAt: now,
    });

    if (deliver && mode !== "demo") {
      try {
        await deliverOtp(channel, target, code);
      } catch {
        console.error(`otp delivery failed for ${channel}`);
      }
    }

    res.json(sendBody(channel, code));
  }));

  router.post("/auth/otp/verify", asyncRoute(async (req, res) => {
    const channel = readChannel(req.body?.channel);
    const purpose = readPurpose(req.body?.purpose);
    const target = targetOrThrow(channel, req.body?.target);
    const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
    if (!/^\d{6}$/.test(code)) throw new HttpError(400, GENERIC_CODE);

    const limited = allowOtpVerify(`${channel}:${target}`, clientIp(req));
    if (!limited.ok) {
      res.set("Retry-After", String(limited.retryAfter));
      throw new HttpError(429, "Too many attempts. Try again shortly.");
    }

    let self: UserRow | null = null;
    if (purpose === "link") self = await requireUser(db, req);

    let username = "";
    let displayName = "";
    let publicKeyJson = "";
    if (purpose === "signup") {
      const parsedName = usernameSchema.safeParse(req.body?.username);
      const parsedDisplay = displaySchema.safeParse(req.body?.displayName);
      if (!parsedName.success || !parsedDisplay.success) throw new HttpError(400, "Check the name and username.");
      username = parsedName.data;
      displayName = parsedDisplay.data;
      publicKeyJson = JSON.stringify(parsePublicKey(req.body?.publicKey));
    }

    const now = Date.now();
    const row = await activeOtp(db, channel, target, purpose);
    const open = row ? challengeOpen({ expiresAt: row.expires_at, consumedAt: row.consumed_at, attempts: row.attempts }, now) : false;
    let matches = false;
    if (row && open && isTwilioVerifyHash(row.code_hash)) {
      matches = await checkTwilioVerify(target, code);
    } else {
      matches = otpCodeMatches(row?.code_hash ?? hashOtpCode({ channel, target, purpose, code: "000000" }), {
        channel,
        target,
        purpose,
        code,
      });
      if (!row || !open) matches = false;
    }
    if (!row || !open || !matches) {
      if (row && open) {
        const attempt = nextAttempts(row.attempts);
        await bumpOtpAttempts(db, row.id);
        if (attempt.locked) await consumeOtp(db, row.id, now);
      }
      throw new HttpError(400, GENERIC_CODE);
    }

    if (purpose === "login") {
      const user = await userForTarget(db, channel, target);
      await consumeOtp(db, row.id, now);
      if (!user) throw new HttpError(400, GENERIC_CODE);
      const sessionId = newToken();
      await createSession(db, sessionId, user.id, sessionExpiry(now), now);
      setSessionCookie(res, req, sessionId);
      res.json(await accountResponse(user));
      return;
    }

    if (purpose === "signup") {
      const owner = await userIdForContact(db, channel, target);
      if (owner) {
        await consumeOtp(db, row.id, now);
        throw new HttpError(400, "Couldn't complete sign-up.");
      }
      const user = await createUser(db, {
        id: newId(),
        username,
        displayName,
        passwordHash: hashPassword(randomBytes(24).toString("base64url")),
        publicKeyJson,
        createdAt: now,
        phone: channel === "phone" ? target : null,
        email: channel === "email" ? target : null,
      });
      if (!user) {
        if (await getUserByUsername(db, username)) throw new HttpError(409, "That username is taken");
        await consumeOtp(db, row.id, now);
        throw new HttpError(400, "Couldn't complete sign-up.");
      }
      await consumeOtp(db, row.id, now);
      const sessionId = newToken();
      await createSession(db, sessionId, user.id, sessionExpiry(now), now);
      setSessionCookie(res, req, sessionId);
      res.status(201).json(await accountResponse(user));
      return;
    }

    if (!self) throw new HttpError(401, "Unauthorized");
    const owner = await userIdForContact(db, channel, target);
    if (owner && owner !== self.id) {
      await consumeOtp(db, row.id, now);
      throw new HttpError(400, "Couldn't save that.");
    }
    if (!owner) {
      const saved = await setUserContact(db, self.id, channel, target);
      if (saved === "taken") {
        await consumeOtp(db, row.id, now);
        throw new HttpError(400, "Couldn't save that.");
      }
    }
    await consumeOtp(db, row.id, now);
    res.json(await accountResponse(self));
  }));
}
