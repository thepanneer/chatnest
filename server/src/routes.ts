import { Router, type Request, type Response } from "express";
import type { Envelope, PublicJwk } from "../../shared/crypto.ts";
import type { Member, PublicUser, Receipt, UserSearchHit, WireConversation, WireMessage } from "../../shared/types.ts";
import { iceServersFromEnv } from "./calls.ts";
import { attachOtpRoutes } from "./otp-routes.ts";
import {
  addMember,
  avatarTimes,
  countUnread,
  createDirect,
  createGroup,
  createSession,
  createUser,
  deleteAvatar,
  deleteSession,
  getAccountContact,
  getAuthUser,
  getAvatar,
  getConversation,
  getSessionUser,
  getUserById,
  getUserByUsername,
  isMember,
  lastMessage,
  listConversationsFor,
  listMembers,
  listMessages,
  memberRole,
  putAvatar,
  receiptsFor,
  searchUsers,
  setPublicKey,
  type DB,
  type MemberRow,
  type MessageRow,
  type UserRow,
} from "./db.ts";
import {
  csrfOk,
  directSchema,
  dummyPasswordHash,
  ensureCsrfCookie,
  groupSchema,
  hashPassword,
  HttpError,
  isId,
  loginSchema,
  memberSchema,
  newId,
  newToken,
  parseAvatarUpload,
  parsePublicKey,
  publicKeyBodySchema,
  rateLimit,
  registerSchema,
  sessionExpiry,
  setSessionCookie,
  clearSessionCookie,
  verifyPassword,
  zodMessage,
} from "./security.ts";

export type RealtimeHooks = {
  isOnline(userId: string): boolean;
  conversationReady(conversationId: string, memberIds: string[]): void | Promise<void>;
  identityChanged(userId: string): void | Promise<void>;
  avatarChanged(userId: string, avatarUpdatedAt: number | null): void | Promise<void>;
};

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: (error?: unknown) => void) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch(next);
  };
}

function parseKey(value: string | null): PublicJwk | null {
  if (!value) return null;
  try {
    return parsePublicKey(JSON.parse(value));
  } catch {
    return null;
  }
}

function toPublicUser(row: UserRow, avatarUpdatedAt: number | null): PublicUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    publicKey: parseKey(row.public_key_jwk),
    avatarUpdatedAt,
  };
}

async function presentUser(db: DB, row: UserRow): Promise<PublicUser> {
  const stamps = await avatarTimes(db, [row.id]);
  return toPublicUser(row, stamps.get(row.id) ?? null);
}

function toMember(row: MemberRow, hooks: RealtimeHooks, avatarUpdatedAt: number | null): Member {
  return {
    ...toPublicUser(row, avatarUpdatedAt),
    role: row.role,
    online: hooks.isOnline(row.id),
    lastSeen: row.last_seen,
  };
}

function toMessage(row: MessageRow, receipts: Receipt[]): WireMessage {
  let envelopes: Envelope[] | null = null;
  if (row.envelopes) {
    try {
      const parsed = JSON.parse(row.envelopes) as Envelope[];
      envelopes = Array.isArray(parsed) ? parsed : null;
    } catch {
      envelopes = null;
    }
  }
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    seq: row.seq,
    ciphertext: row.ciphertext,
    iv: row.iv,
    envelopes,
    createdAt: row.created_at,
    receipts,
  };
}

async function receiptMap(db: DB, rows: MessageRow[]): Promise<Map<string, Receipt[]>> {
  const grouped = new Map<string, Receipt[]>();
  for (const receipt of await receiptsFor(
    db,
    rows.map((row) => row.id),
  )) {
    const list = grouped.get(receipt.message_id) ?? [];
    list.push({ userId: receipt.user_id, status: receipt.status });
    grouped.set(receipt.message_id, list);
  }
  return grouped;
}

async function presentConversation(
  db: DB,
  hooks: RealtimeHooks,
  conversationId: string,
  viewerId: string,
): Promise<WireConversation> {
  const conversation = await getConversation(db, conversationId);
  if (!conversation || !(await isMember(db, conversationId, viewerId))) throw new HttpError(404, "Chat not found");
  const memberRows = await listMembers(db, conversationId);
  const stamps = await avatarTimes(
    db,
    memberRows.map((row) => row.id),
  );
  const members = memberRows.map((row) => toMember(row, hooks, stamps.get(row.id) ?? null));
  const latest = await lastMessage(db, conversationId);
  const receipts = latest ? (await receiptMap(db, [latest])).get(latest.id) ?? [] : [];
  return {
    id: conversation.id,
    type: conversation.type,
    name: conversation.name,
    createdAt: conversation.created_at,
    updatedAt: conversation.updated_at,
    unread: await countUnread(db, conversation.id, viewerId),
    members,
    lastMessage: latest ? toMessage(latest, receipts) : null,
  };
}

async function accountResponse(db: DB, row: UserRow) {
  const contact = await getAccountContact(db, row.id);
  return { user: await presentUser(db, row), phone: contact.phone, email: contact.email };
}

async function requireUser(db: DB, req: Request): Promise<UserRow> {
  const sessionId = req.cookies?.cn_session;
  if (typeof sessionId !== "string") throw new HttpError(401, "Unauthorized");
  const user = await getSessionUser(db, sessionId, Date.now());
  if (!user) throw new HttpError(401, "Unauthorized");
  return user;
}

function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

export function createApi(db: DB, hooks: RealtimeHooks): Router {
  const router = Router();
  const numberEnv = (name: string, fallback: number) => () => {
    const value = Number(process.env[name] || fallback);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const authIpLimit = rateLimit({
    name: "auth-ip",
    max: numberEnv("AUTH_RATE_IP_MAX", 40),
    windowMs: numberEnv("AUTH_RATE_WINDOW_MS", 15 * 60 * 1000),
    key: (req) => clientIp(req),
  });
  const authUserLimit = rateLimit({
    name: "auth-user",
    max: numberEnv("AUTH_RATE_USER_MAX", 8),
    windowMs: numberEnv("AUTH_RATE_WINDOW_MS", 15 * 60 * 1000),
    key: (req) => {
      const username = typeof req.body?.username === "string" ? req.body.username.toLowerCase().slice(0, 40) : "";
      return username || clientIp(req);
    },
  });
  const searchLimit = rateLimit({
    name: "search",
    max: () => 60,
    windowMs: () => 60_000,
    key: async (req) => {
      try {
        return (await requireUser(db, req)).id;
      } catch {
        return clientIp(req);
      }
    },
  });

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    ensureCsrfCookie(req, res);
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && !csrfOk(req)) {
      res.status(403).json({ error: "Invalid CSRF token" });
      return;
    }
    next();
  });

  router.get("/health", (_req, res) => {
    res.json({ ok: true, service: "chatnest" });
  });

  router.get("/csrf", (_req, res) => {
    res.json({ ok: true });
  });

  router.post("/auth/register", authIpLimit, authUserLimit, asyncRoute(async (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
    const publicKey = parsePublicKey(parsed.data.publicKey);
    const now = Date.now();
    const user = await createUser(db, {
      id: newId(),
      username: parsed.data.username,
      displayName: parsed.data.displayName,
      passwordHash: hashPassword(parsed.data.password),
      publicKeyJson: JSON.stringify(publicKey),
      createdAt: now,
    });
    if (!user) throw new HttpError(409, "That username is taken");
    const sessionId = newToken();
    await createSession(db, sessionId, user.id, sessionExpiry(now), now);
    setSessionCookie(res, req, sessionId);
    res.status(201).json(await accountResponse(db, user));
  }));

  router.post("/auth/login", authIpLimit, authUserLimit, asyncRoute(async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
    const authUser = await getAuthUser(db, parsed.data.username);
    const hash = authUser?.password_hash ?? dummyPasswordHash();
    const matches = verifyPassword(parsed.data.password, hash);
    if (!authUser || !matches) throw new HttpError(401, "Invalid username or password");
    const now = Date.now();
    const sessionId = newToken();
    await createSession(db, sessionId, authUser.id, sessionExpiry(now), now);
    setSessionCookie(res, req, sessionId);
    res.json(await accountResponse(db, authUser));
  }));

  router.post("/auth/logout", asyncRoute(async (req, res) => {
    const sessionId = req.cookies?.cn_session;
    if (typeof sessionId === "string") await deleteSession(db, sessionId);
    clearSessionCookie(res, req);
    res.json({ ok: true });
  }));

  router.get("/auth/me", asyncRoute(async (req, res) => {
    res.json(await accountResponse(db, await requireUser(db, req)));
  }));

  router.post("/auth/public-key", asyncRoute(async (req, res) => {
    const user = await requireUser(db, req);
    const parsed = publicKeyBodySchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Invalid public key");
    const publicKey = parsePublicKey(parsed.data.publicKey);
    await setPublicKey(db, user.id, JSON.stringify(publicKey));
    await hooks.identityChanged(user.id);
    const updated = await getUserById(db, user.id);
    if (!updated) throw new HttpError(401, "Unauthorized");
    res.json({ user: await presentUser(db, updated) });
  }));

  router.get("/users/search", searchLimit, asyncRoute(async (req, res) => {
    const user = await requireUser(db, req);
    const query = String(req.query.q || "")
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "");
    if (query.length < 2) {
      res.json({ users: [] satisfies UserSearchHit[] });
      return;
    }
    const rows = await searchUsers(db, query, user.id);
    const stamps = await avatarTimes(
      db,
      rows.map((row) => row.id),
    );
    const users: UserSearchHit[] = rows.map((row) => ({
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      avatarUpdatedAt: stamps.get(row.id) ?? null,
    }));
    res.json({ users });
  }));

  router.get("/ice-servers", asyncRoute(async (req, res) => {
    await requireUser(db, req);
    res.json({ iceServers: iceServersFromEnv() });
  }));

  router.put("/me/avatar", asyncRoute(async (req, res) => {
    const user = await requireUser(db, req);
    const avatar = parseAvatarUpload(req.body);
    const updatedAt = Date.now();
    await putAvatar(db, user.id, avatar.mime, avatar.bytes, updatedAt);
    await hooks.avatarChanged(user.id, updatedAt);
    res.json({ avatarUpdatedAt: updatedAt });
  }));

  router.delete("/me/avatar", asyncRoute(async (req, res) => {
    const user = await requireUser(db, req);
    await deleteAvatar(db, user.id);
    await hooks.avatarChanged(user.id, null);
    res.json({ avatarUpdatedAt: null });
  }));

  router.get("/users/:id/avatar", asyncRoute(async (req, res) => {
    await requireUser(db, req);
    if (!isId(req.params.id)) throw new HttpError(404, "No photo");
    const avatar = await getAvatar(db, req.params.id);
    if (!avatar) throw new HttpError(404, "No photo");
    const etag = `"${avatar.updatedAt.toString(36)}-${avatar.bytes.length}"`;
    res.set("ETag", etag);
    res.set("Cache-Control", "private, max-age=86400");
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Content-Type", avatar.contentType);
    const matches = (req.get("If-None-Match") || "")
      .split(",")
      .some((part) => part.trim() === etag);
    if (matches) {
      res.status(304).end();
      return;
    }
    res.send(avatar.bytes);
  }));

  router.get("/conversations", asyncRoute(async (req, res) => {
    const user = await requireUser(db, req);
    const conversations = await Promise.all(
      (await listConversationsFor(db, user.id)).map((row) => presentConversation(db, hooks, row.id, user.id)),
    );
    res.json({ conversations });
  }));

  router.post("/conversations/direct", asyncRoute(async (req, res) => {
    const user = await requireUser(db, req);
    const parsed = directSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
    if (parsed.data.username === user.username) throw new HttpError(400, "You can't start a chat with yourself");
    const other = await getUserByUsername(db, parsed.data.username);
    if (!other || !other.public_key_jwk) throw new HttpError(404, "No one with that username has a key yet");
    const conversation = await createDirect(db, newId(), user.id, other.id, Date.now());
    await hooks.conversationReady(conversation.id, [user.id, other.id]);
    res.json({ conversation: await presentConversation(db, hooks, conversation.id, user.id) });
  }));

  router.post("/conversations/group", asyncRoute(async (req, res) => {
    const user = await requireUser(db, req);
    const parsed = groupSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
    const usernames = [...new Set(parsed.data.usernames)].filter((username) => username !== user.username);
    if (usernames.length === 0) throw new HttpError(400, "Add at least one other person");
    const memberIds = [user.id];
    for (const username of usernames) {
      const member = await getUserByUsername(db, username);
      if (!member || !member.public_key_jwk) throw new HttpError(404, `No user named ${username}`);
      memberIds.push(member.id);
    }
    if (memberIds.length > 16) throw new HttpError(400, "Groups can have at most 16 people");
    const conversation = await createGroup(db, {
      id: newId(),
      name: parsed.data.name,
      creatorId: user.id,
      memberIds,
      now: Date.now(),
    });
    await hooks.conversationReady(conversation.id, memberIds);
    res.status(201).json({ conversation: await presentConversation(db, hooks, conversation.id, user.id) });
  }));

  router.post("/conversations/:id/members", asyncRoute(async (req, res) => {
    const user = await requireUser(db, req);
    if (!isId(req.params.id)) throw new HttpError(404, "Chat not found");
    const role = await memberRole(db, req.params.id, user.id);
    if (!role) throw new HttpError(404, "Chat not found");
    if (role !== "admin") throw new HttpError(403, "Only a group admin can add people");
    const conversation = await getConversation(db, req.params.id);
    if (!conversation || conversation.type !== "group") throw new HttpError(404, "Chat not found");
    const parsed = memberSchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
    const member = await getUserByUsername(db, parsed.data.username);
    if (!member || !member.public_key_jwk) throw new HttpError(404, "No one with that username has a key yet");
    if (await isMember(db, conversation.id, member.id)) throw new HttpError(409, "They're already in this group");
    const members = await listMembers(db, conversation.id);
    if (members.length >= 16) throw new HttpError(400, "Groups can have at most 16 people");
    await addMember(db, conversation.id, member.id, Date.now());
    const updatedMembers = await listMembers(db, conversation.id);
    await hooks.conversationReady(
      conversation.id,
      updatedMembers.map((row) => row.id),
    );
    res.json({ conversation: await presentConversation(db, hooks, conversation.id, user.id) });
  }));

  router.get("/conversations/:id/messages", asyncRoute(async (req, res) => {
    const user = await requireUser(db, req);
    if (!isId(req.params.id) || !(await isMember(db, req.params.id, user.id))) throw new HttpError(404, "Chat not found");
    const limitRaw = Number(req.query.limit ?? 100);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 200) : 100;
    const beforeRaw = req.query.beforeSeq == null ? null : Number(req.query.beforeSeq);
    const beforeSeq = beforeRaw != null && Number.isInteger(beforeRaw) && beforeRaw > 0 ? beforeRaw : null;
    const page = await listMessages(db, req.params.id, limit, beforeSeq);
    const receipts = await receiptMap(db, page.rows);
    res.json({
      messages: page.rows.map((row) => toMessage(row, receipts.get(row.id) ?? [])),
      hasMore: page.hasMore,
    });
  }));

  attachOtpRoutes(router, db, (row) => accountResponse(db, row), asyncRoute);

  router.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  return router;
}
