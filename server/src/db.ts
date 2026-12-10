import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { Envelope } from "../../shared/crypto.ts";

export type DB = Database.Database;

export type UserRow = {
  id: string;
  username: string;
  display_name: string;
  public_key_jwk: string | null;
  last_seen: number | null;
  created_at: number;
};

export type AuthUserRow = UserRow & { password_hash: string };

export type MemberRow = UserRow & { role: "admin" | "member" };

export type ConversationRow = {
  id: string;
  type: "direct" | "group";
  name: string | null;
  direct_key: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
};

export type MessageRow = {
  id: string;
  conversation_id: string;
  sender_id: string;
  seq: number;
  ciphertext: string;
  iv: string;
  envelopes: string | null;
  created_at: number;
};

export type ReceiptRow = {
  message_id: string;
  user_id: string;
  status: "delivered" | "read";
  updated_at: number;
};

export function openDatabase(file: string): DB {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  migrate(db);
  return db;
}

function migrate(db: DB): void {
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version >= 1) return;
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      public_key_jwk TEXT,
      created_at INTEGER NOT NULL,
      last_seen INTEGER
    );

    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK (type IN ('direct', 'group')),
      name TEXT,
      direct_key TEXT UNIQUE,
      created_by TEXT REFERENCES users(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE members (
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      joined_at INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, user_id)
    );

    CREATE INDEX idx_members_user ON members(user_id);

    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id TEXT NOT NULL REFERENCES users(id),
      seq INTEGER NOT NULL UNIQUE,
      ciphertext TEXT NOT NULL,
      iv TEXT NOT NULL,
      envelopes TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX idx_messages_conv_seq ON messages(conversation_id, seq);

    CREATE TABLE receipts (
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('delivered', 'read')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (message_id, user_id)
    );
  `);
  db.pragma("user_version = 1");
}

const PUBLIC_USER = "id, username, display_name, public_key_jwk, last_seen, created_at";

export function createUser(
  db: DB,
  input: { id: string; username: string; displayName: string; passwordHash: string; publicKeyJson: string; createdAt: number },
): UserRow | null {
  try {
    db.prepare(
      `INSERT INTO users (id, username, display_name, password_hash, public_key_jwk, created_at, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    ).run(input.id, input.username, input.displayName, input.passwordHash, input.publicKeyJson, input.createdAt);
  } catch (error) {
    if (String(error).includes("UNIQUE")) return null;
    throw error;
  }
  return getUserById(db, input.id);
}

export function getUserById(db: DB, id: string): UserRow | null {
  return (db.prepare(`SELECT ${PUBLIC_USER} FROM users WHERE id = ?`).get(id) as UserRow | undefined) ?? null;
}

export function getUserByUsername(db: DB, username: string): UserRow | null {
  return (
    (db.prepare(`SELECT ${PUBLIC_USER} FROM users WHERE username = ?`).get(username) as UserRow | undefined) ?? null
  );
}

export function getAuthUser(db: DB, username: string): AuthUserRow | null {
  return (
    (db.prepare(`SELECT ${PUBLIC_USER}, password_hash FROM users WHERE username = ?`).get(username) as
      | AuthUserRow
      | undefined) ?? null
  );
}

export function setPublicKey(db: DB, userId: string, publicKeyJson: string): void {
  db.prepare("UPDATE users SET public_key_jwk = ? WHERE id = ?").run(publicKeyJson, userId);
}

export function touchLastSeen(db: DB, userId: string, when: number): void {
  db.prepare("UPDATE users SET last_seen = ? WHERE id = ?").run(when, userId);
}

export function searchUsers(db: DB, query: string, selfId: string): UserRow[] {
  return db
    .prepare(
      `SELECT ${PUBLIC_USER} FROM users
       WHERE username LIKE ? ESCAPE '\\' AND id != ?
       ORDER BY username LIMIT 20`,
    )
    .all(`${query.replace(/[\\%_]/g, "\\$&")}%`, selfId) as UserRow[];
}

export function createSession(db: DB, id: string, userId: string, expiresAt: number, createdAt: number): void {
  db.prepare("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)").run(
    id,
    userId,
    expiresAt,
    createdAt,
  );
}

export function getSessionUser(db: DB, sessionId: string, now: number): UserRow | null {
  const row = db
    .prepare(
      `SELECT u.id, u.username, u.display_name, u.public_key_jwk, u.last_seen, u.created_at, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`,
    )
    .get(sessionId) as (UserRow & { expires_at: number }) | undefined;
  if (!row) return null;
  if (row.expires_at < now) {
    db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
    return null;
  }
  return {
    id: row.id,
    username: row.username,
    display_name: row.display_name,
    public_key_jwk: row.public_key_jwk,
    last_seen: row.last_seen,
    created_at: row.created_at,
  };
}

export function deleteSession(db: DB, sessionId: string): void {
  db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
}

export function deleteExpiredSessions(db: DB, now: number): void {
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
}

export function getConversation(db: DB, id: string): ConversationRow | null {
  return (db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow | undefined) ?? null;
}

export function isMember(db: DB, conversationId: string, userId: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM members WHERE conversation_id = ? AND user_id = ?")
    .get(conversationId, userId) as { ok: number } | undefined;
  return Boolean(row);
}

export function memberRole(db: DB, conversationId: string, userId: string): "admin" | "member" | null {
  const row = db
    .prepare("SELECT role FROM members WHERE conversation_id = ? AND user_id = ?")
    .get(conversationId, userId) as { role: "admin" | "member" } | undefined;
  return row?.role ?? null;
}

export function listMembers(db: DB, conversationId: string): MemberRow[] {
  return db
    .prepare(
      `SELECT u.id, u.username, u.display_name, u.public_key_jwk, u.last_seen, u.created_at, m.role
       FROM members m JOIN users u ON u.id = m.user_id
       WHERE m.conversation_id = ?
       ORDER BY m.joined_at ASC, u.username ASC`,
    )
    .all(conversationId) as MemberRow[];
}

export function listConversationIds(db: DB, userId: string): string[] {
  return (
    db.prepare("SELECT conversation_id FROM members WHERE user_id = ?").all(userId) as { conversation_id: string }[]
  ).map((row) => row.conversation_id);
}

export function findDirect(db: DB, userA: string, userB: string): ConversationRow | null {
  const key = directKey(userA, userB);
  return (db.prepare("SELECT * FROM conversations WHERE direct_key = ?").get(key) as ConversationRow | undefined) ?? null;
}

export function directKey(userA: string, userB: string): string {
  return [userA, userB].sort().join(":");
}

export function createDirect(db: DB, id: string, userA: string, userB: string, now: number): ConversationRow {
  const existing = findDirect(db, userA, userB);
  if (existing) return existing;
  const key = directKey(userA, userB);
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO conversations (id, type, name, direct_key, created_by, created_at, updated_at)
       VALUES (?, 'direct', NULL, ?, ?, ?, ?)`,
    ).run(id, key, userA, now, now);
    const insertMember = db.prepare(
      "INSERT INTO members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)",
    );
    insertMember.run(id, userA, now);
    insertMember.run(id, userB, now);
  });
  try {
    tx();
  } catch (error) {
    const raced = findDirect(db, userA, userB);
    if (raced && String(error).includes("UNIQUE")) return raced;
    throw error;
  }
  const created = getConversation(db, id);
  if (!created) throw new Error("Conversation missing after insert");
  return created;
}

export function createGroup(
  db: DB,
  input: { id: string; name: string; creatorId: string; memberIds: string[]; now: number },
): ConversationRow {
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO conversations (id, type, name, direct_key, created_by, created_at, updated_at)
       VALUES (?, 'group', ?, NULL, ?, ?, ?)`,
    ).run(input.id, input.name, input.creatorId, input.now, input.now);
    const insertMember = db.prepare(
      "INSERT INTO members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)",
    );
    for (const memberId of input.memberIds) {
      insertMember.run(input.id, memberId, memberId === input.creatorId ? "admin" : "member", input.now);
    }
  });
  tx();
  const created = getConversation(db, input.id);
  if (!created) throw new Error("Conversation missing after insert");
  return created;
}

export function addMember(db: DB, conversationId: string, userId: string, now: number): void {
  db.prepare("INSERT INTO members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)").run(
    conversationId,
    userId,
    now,
  );
  db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(now, conversationId);
}

export function listConversationsFor(db: DB, userId: string): ConversationRow[] {
  return db
    .prepare(
      `SELECT c.* FROM conversations c
       JOIN members m ON m.conversation_id = c.id
       WHERE m.user_id = ?
       ORDER BY c.updated_at DESC`,
    )
    .all(userId) as ConversationRow[];
}

export function countUnread(db: DB, conversationId: string, userId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages msg
       WHERE msg.conversation_id = ?
         AND msg.sender_id != ?
         AND NOT EXISTS (
           SELECT 1 FROM receipts r
           WHERE r.message_id = msg.id AND r.user_id = ? AND r.status = 'read'
         )`,
    )
    .get(conversationId, userId, userId) as { n: number };
  return row.n;
}

export function nextSeq(db: DB): number {
  const row = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM messages").get() as { n: number };
  return row.n;
}

export function insertMessage(
  db: DB,
  input: {
    id: string;
    conversationId: string;
    senderId: string;
    seq: number;
    ciphertext: string;
    iv: string;
    envelopes: Envelope[] | null;
    createdAt: number;
  },
): MessageRow {
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO messages (id, conversation_id, sender_id, seq, ciphertext, iv, envelopes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.id,
      input.conversationId,
      input.senderId,
      input.seq,
      input.ciphertext,
      input.iv,
      input.envelopes ? JSON.stringify(input.envelopes) : null,
      input.createdAt,
    );
    db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(input.createdAt, input.conversationId);
  });
  tx();
  const row = getMessage(db, input.id);
  if (!row) throw new Error("Message missing after insert");
  return row;
}

export function getMessage(db: DB, id: string): MessageRow | null {
  return (db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | undefined) ?? null;
}

export function lastMessage(db: DB, conversationId: string): MessageRow | null {
  return (
    (db
      .prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1")
      .get(conversationId) as MessageRow | undefined) ?? null
  );
}

export function listMessages(
  db: DB,
  conversationId: string,
  limit: number,
  beforeSeq: number | null,
): { rows: MessageRow[]; hasMore: boolean } {
  const rows = (
    beforeSeq == null
      ? db
          .prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?")
          .all(conversationId, limit + 1)
      : db
          .prepare("SELECT * FROM messages WHERE conversation_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?")
          .all(conversationId, beforeSeq, limit + 1)
  ) as MessageRow[];
  const hasMore = rows.length > limit;
  return { rows: rows.slice(0, limit).reverse(), hasMore };
}

export function receiptsFor(db: DB, messageIds: string[]): ReceiptRow[] {
  if (messageIds.length === 0) return [];
  const marks = messageIds.map(() => "?").join(",");
  return db.prepare(`SELECT * FROM receipts WHERE message_id IN (${marks})`).all(...messageIds) as ReceiptRow[];
}

export function upsertReceipt(
  db: DB,
  messageId: string,
  userId: string,
  status: "delivered" | "read",
  now: number,
): boolean {
  const existing = db
    .prepare("SELECT status FROM receipts WHERE message_id = ? AND user_id = ?")
    .get(messageId, userId) as { status: "delivered" | "read" } | undefined;
  if (existing?.status === "read") return false;
  if (existing?.status === status) return false;
  if (!existing) {
    db.prepare("INSERT INTO receipts (message_id, user_id, status, updated_at) VALUES (?, ?, ?, ?)").run(
      messageId,
      userId,
      status,
      now,
    );
    return true;
  }
  db.prepare("UPDATE receipts SET status = ?, updated_at = ? WHERE message_id = ? AND user_id = ?").run(
    status,
    now,
    messageId,
    userId,
  );
  return true;
}
