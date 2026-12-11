import { randomBytes, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { canonicalPublicJwk, sniffImage, type Envelope, type PublicJwk } from "../../shared/crypto.ts";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const SESSION_MS = 14 * 24 * 60 * 60 * 1000;

export function newId(): string {
  return randomBytes(16).toString("hex");
}

export function newToken(): string {
  return randomBytes(32).toString("hex");
}

export function sessionExpiry(now = Date.now()): number {
  return now + SESSION_MS;
}

export function cookieSecure(req: Request): boolean {
  if (process.env.COOKIE_SECURE === "0") return false;
  if (process.env.COOKIE_SECURE === "1") return true;
  return Boolean(req.secure);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

/** Browser origin this deployment is published at, without a path. */
export function configuredPublicOrigin(): string | null {
  const raw = process.env.PUBLIC_ORIGIN?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Allow a browser Origin when it matches PUBLIC_ORIGIN, or, if that is unset,
 * when its host matches the request Host or (with TRUST_PROXY=1) X-Forwarded-Host.
 * Missing Origin is allowed so non-browser clients can connect with a session cookie.
 */
export function originAllowed(originHeader: string | undefined, hosts: Array<string | undefined>): boolean {
  if (!originHeader) return true;
  let origin: URL;
  try {
    origin = new URL(originHeader);
  } catch {
    return false;
  }
  const configured = configuredPublicOrigin();
  if (configured) return origin.origin === configured;
  return hosts.some((host) => {
    const first = host?.split(",")[0]?.trim();
    return Boolean(first) && first === origin.host;
  });
}

export function requestOriginAllowed(headers: { [key: string]: string | string[] | undefined }): boolean {
  const forwarded = process.env.TRUST_PROXY === "1" ? headerValue(headers["x-forwarded-host"]) : undefined;
  return originAllowed(headerValue(headers.origin), [headerValue(headers.host), forwarded]);
}

export function setSessionCookie(res: Response, req: Request, sessionId: string): void {
  res.cookie("cn_session", sessionId, {
    httpOnly: true,
    sameSite: "lax",
    secure: cookieSecure(req),
    path: "/",
    maxAge: SESSION_MS,
  });
}

export function clearSessionCookie(res: Response, req: Request): void {
  res.clearCookie("cn_session", {
    httpOnly: true,
    sameSite: "lax",
    secure: cookieSecure(req),
    path: "/",
  });
}

export function ensureCsrfCookie(req: Request, res: Response): string {
  const existing = req.cookies?.cn_csrf;
  if (typeof existing === "string" && /^[a-f0-9]{64}$/.test(existing)) return existing;
  const token = randomBytes(32).toString("hex");
  res.cookie("cn_csrf", token, {
    httpOnly: false,
    sameSite: "lax",
    secure: cookieSecure(req),
    path: "/",
    maxAge: SESSION_MS,
  });
  return token;
}

export function csrfOk(req: Request): boolean {
  const cookie = req.cookies?.cn_csrf;
  const header = req.get("x-csrf-token");
  if (typeof cookie !== "string" || typeof header !== "string") return false;
  const left = Buffer.from(cookie);
  const right = Buffer.from(header);
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

let dummy: { rounds: number; hash: string } | null = null;

export function bcryptRounds(): number {
  const rounds = Number(process.env.BCRYPT_ROUNDS || 12);
  if (!Number.isInteger(rounds) || rounds < 4 || rounds > 15) return 12;
  return rounds;
}

export function hashPassword(password: string): string {
  return bcrypt.hashSync(password, bcryptRounds());
}

export function verifyPassword(password: string, hash: string): boolean {
  return bcrypt.compareSync(password, hash);
}

export function dummyPasswordHash(): string {
  const rounds = bcryptRounds();
  if (!dummy || dummy.rounds !== rounds) {
    dummy = { rounds, hash: bcrypt.hashSync("chatnest-dummy-password", rounds) };
  }
  return dummy.hash;
}

type Bucket = { count: number; reset: number };
const buckets = new Map<string, Bucket>();

export function takeToken(key: string, now: number, max: number, windowMs: number): { ok: boolean; retryAfter: number } {
  if (buckets.size > 20_000) {
    for (const [bucketKey, bucket] of buckets) {
      if (bucket.reset <= now) buckets.delete(bucketKey);
    }
  }
  const existing = buckets.get(key);
  if (!existing || existing.reset <= now) {
    buckets.set(key, { count: 1, reset: now + windowMs });
    return { ok: true, retryAfter: 0 };
  }
  if (existing.count >= max) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((existing.reset - now) / 1000)) };
  }
  existing.count += 1;
  return { ok: true, retryAfter: 0 };
}

export function resetRateLimits(): void {
  buckets.clear();
}

export function rateLimit(options: {
  name: string;
  max: () => number;
  windowMs: () => number;
  key: (req: Request) => string | Promise<string>;
}) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve()
      .then(() => options.key(req))
      .then((bucketKey) => {
        if (res.headersSent) return;
        const decision = takeToken(`${options.name}:${bucketKey}`, Date.now(), options.max(), options.windowMs());
        if (!decision.ok) {
          res.set("Retry-After", String(decision.retryAfter));
          res.status(429).json({ error: "Too many attempts. Try again shortly." });
          return;
        }
        next();
      })
      .catch(next);
  };
}

export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_]{3,20}$/, "Usernames are 3–20 characters: letters, numbers, and underscores");

export const displaySchema = z
  .string()
  .trim()
  .min(1, "Enter a display name")
  .max(40, "Display names can be at most 40 characters")
  .transform((value) => value.replace(/\s+/g, " "))
  .refine((value) => !/[\u0000-\u001f<>]/.test(value), "That display name contains unsupported characters");

const passwordSchema = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(72, "Password must be at most 72 characters");

const publicKeySchema = z
  .object({
    kty: z.literal("EC"),
    crv: z.literal("P-256"),
    x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    y: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();

export const registerSchema = z.object({
  username: usernameSchema,
  displayName: displaySchema,
  password: passwordSchema,
  publicKey: publicKeySchema,
});

export const loginSchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
});

export const publicKeyBodySchema = z.object({ publicKey: publicKeySchema });

export const directSchema = z.object({ username: usernameSchema });

export const groupSchema = z.object({
  name: displaySchema,
  usernames: z.array(usernameSchema).min(1, "Add at least one person").max(15, "Groups can have at most 16 people"),
});

export const memberSchema = z.object({ username: usernameSchema });

export function zodMessage(error: z.ZodError): string {
  return error.issues[0]?.message || "Invalid input";
}

export function parsePublicKey(input: unknown): PublicJwk {
  const parsed = publicKeySchema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, "Invalid public key");
  try {
    return canonicalPublicJwk(parsed.data);
  } catch {
    throw new HttpError(400, "Invalid public key");
  }
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function parseCipherBody(
  body: unknown,
  mode: "direct" | "group",
  memberIds: string[],
): { ciphertext: string; iv: string; envelopes: Envelope[] | null } {
  if (!body || typeof body !== "object") throw new HttpError(400, "Invalid message");
  const record = body as Record<string, unknown>;
  if (typeof record.ciphertext !== "string" || typeof record.iv !== "string") {
    throw new HttpError(400, "Invalid message");
  }
  if (!B64.test(record.ciphertext) || record.ciphertext.length < 24 || record.ciphertext.length > 3_000_000) {
    throw new HttpError(400, "Invalid message");
  }
  if (!B64.test(record.iv) || record.iv.length < 16 || record.iv.length > 24) throw new HttpError(400, "Invalid message");
  let ivBytes: Buffer;
  let cipherBytes: Buffer;
  try {
    ivBytes = Buffer.from(record.iv, "base64");
    cipherBytes = Buffer.from(record.ciphertext, "base64");
  } catch {
    throw new HttpError(400, "Invalid message");
  }
  if (ivBytes.length !== 12 || cipherBytes.length < 16) throw new HttpError(400, "Invalid message");

  if (mode === "direct") {
    if (record.envelopes != null && !(Array.isArray(record.envelopes) && record.envelopes.length === 0)) {
      throw new HttpError(400, "Invalid message");
    }
    return { ciphertext: record.ciphertext, iv: record.iv, envelopes: null };
  }

  if (!Array.isArray(record.envelopes)) throw new HttpError(400, "Group messages need a key for every member");
  const envelopes: Envelope[] = [];
  const seen = new Set<string>();
  for (const item of record.envelopes) {
    if (!item || typeof item !== "object") throw new HttpError(400, "Invalid message");
    const envelope = item as Record<string, unknown>;
    if (typeof envelope.userId !== "string" || !/^[a-f0-9]{32}$/.test(envelope.userId)) {
      throw new HttpError(400, "Invalid message");
    }
    if (typeof envelope.iv !== "string" || typeof envelope.wrappedKey !== "string") {
      throw new HttpError(400, "Invalid message");
    }
    if (!B64.test(envelope.iv) || !B64.test(envelope.wrappedKey)) throw new HttpError(400, "Invalid message");
    if (envelope.wrappedKey.length > 200) throw new HttpError(400, "Invalid message");
    const wrapped = Buffer.from(envelope.wrappedKey, "base64");
    const envelopeIv = Buffer.from(envelope.iv, "base64");
    if (envelopeIv.length !== 12 || wrapped.length < 16 || wrapped.length > 128) {
      throw new HttpError(400, "Invalid message");
    }
    if (seen.has(envelope.userId)) throw new HttpError(400, "Invalid message");
    seen.add(envelope.userId);
    envelopes.push({ userId: envelope.userId, iv: envelope.iv, wrappedKey: envelope.wrappedKey });
  }
  if (seen.size !== memberIds.length || memberIds.some((id) => !seen.has(id))) {
    throw new HttpError(400, "Group messages need a key for every member");
  }
  return { ciphertext: record.ciphertext, iv: record.iv, envelopes };
}

export function isId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

const AVATAR_MAX = 200 * 1024;
const AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type AvatarMime = (typeof AVATAR_TYPES)[number];

/** Profile photos are small raster images. GIF and anything that fails the magic-byte check are rejected. */
export function parseAvatarUpload(body: unknown): { mime: AvatarMime; bytes: Buffer } {
  if (!body || typeof body !== "object") throw new HttpError(400, "Invalid image");
  const record = body as Record<string, unknown>;
  if (typeof record.mime !== "string" || !AVATAR_TYPES.includes(record.mime as AvatarMime)) {
    throw new HttpError(400, "Use a WebP, JPEG, or PNG image");
  }
  const mime = record.mime as AvatarMime;
  if (typeof record.data !== "string" || !B64.test(record.data)) throw new HttpError(400, "Invalid image");
  const bytes = Buffer.from(record.data, "base64");
  if (bytes.length === 0) throw new HttpError(400, "Invalid image");
  if (bytes.length > AVATAR_MAX) throw new HttpError(413, "Image must be under 200 KB");
  if (sniffImage(bytes) !== mime) throw new HttpError(400, "Image contents don't match its type");
  return { mime, bytes };
}
