import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import pg from "pg";
import type { Envelope } from "../../shared/crypto.ts";

/**
 * Persistence for ChatNest.
 *
 * DATABASE_URL selects Postgres (pooled `pg`, TLS required off localhost).
 * When it is unset, the original SQLite file is used so local dev and tests
 * stay synchronous-free of a database server. Callers always await: SQLite
 * work is serialized on one connection so a transaction is not interleaved
 * when the event loop turns, and Postgres uses a dedicated client per
 * transaction. CSRF tokens are cookies, not rows.
 */

export type DB = {
  kind: "sqlite" | "postgres";
  close(): Promise<void>;
};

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

type Executor = {
  get<T>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<void>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
};

const executors = new WeakMap<DB, Executor>();
const txContext = new AsyncLocalStorage<{ db: DB; executor: Executor }>();

const NUMERIC_KEYS = new Set([
  "created_at",
  "updated_at",
  "last_seen",
  "expires_at",
  "joined_at",
  "seq",
  "n",
  "attempts",
  "consumed_at",
]);

function normalizeRow<T>(row: T): T {
  if (!row || typeof row !== "object") return row;
  const record = row as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (value != null && NUMERIC_KEYS.has(key) && typeof value !== "number") record[key] = Number(value);
  }
  return row;
}

function bind(params?: unknown[]): unknown[] {
  return (params ?? []).map((value) => (value === undefined ? null : value));
}

function pgSql(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => {
    index += 1;
    return `$${index}`;
  });
}

function exec(db: DB): Executor {
  const current = txContext.getStore();
  if (current && current.db === db) return current.executor;
  const executor = executors.get(db);
  if (!executor) throw new Error("Database is closed");
  return executor;
}

type Inflight = { count: number; waiters: Array<() => void> };
const inflight = new WeakMap<DB, Inflight>();

function enter(db: DB): void {
  const state = inflight.get(db) ?? { count: 0, waiters: [] };
  inflight.set(db, state);
  state.count += 1;
}

function leave(db: DB): void {
  const state = inflight.get(db);
  if (!state) return;
  state.count -= 1;
  if (state.count === 0) {
    const waiters = state.waiters;
    state.waiters = [];
    for (const wake of waiters) wake();
  }
}

async function drain(db: DB): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  for (;;) {
    const state = inflight.get(db);
    if (!state || state.count === 0) return;
    await new Promise<void>((resolve) => state.waiters.push(resolve));
  }
}

export async function usingDatabase<T>(db: DB, fn: () => Promise<T>): Promise<T> {
  enter(db);
  try {
    return await fn();
  } finally {
    leave(db);
  }
}

async function get<T>(db: DB, sql: string, params?: unknown[]): Promise<T | undefined> {
  enter(db);
  try {
    return await exec(db).get<T>(sql, params);
  } finally {
    leave(db);
  }
}

async function all<T>(db: DB, sql: string, params?: unknown[]): Promise<T[]> {
  enter(db);
  try {
    return await exec(db).all<T>(sql, params);
  } finally {
    leave(db);
  }
}

async function run(db: DB, sql: string, params?: unknown[]): Promise<void> {
  enter(db);
  try {
    await exec(db).run(sql, params);
  } finally {
    leave(db);
  }
}

async function transaction<T>(db: DB, fn: () => Promise<T>): Promise<T> {
  enter(db);
  try {
    return await exec(db).transaction(fn);
  } finally {
    leave(db);
  }
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = String((error as { code?: string }).code ?? "");
  if (code === "23505" || code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY") return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("UNIQUE");
}

function isTransientConnectionError(error: unknown): boolean {
  const code = String((error as { code?: string })?.code ?? "");
  return (
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "ETIMEDOUT" ||
    code === "ECONNRESET" ||
    code === "EAI_AGAIN" ||
    code === "57P01" ||
    code === "08000" ||
    code === "08001" ||
    code === "08003" ||
    code === "08006" ||
    code === "53300"
  );
}

function postgresTarget(connectionString: string): { connectionString: string; ssl: false | { rejectUnauthorized: true } } {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("DATABASE_URL is not a valid Postgres connection string");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const local = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  url.searchParams.delete("sslmode");
  return {
    connectionString: url.toString(),
    ssl: local ? false : { rejectUnauthorized: true },
  };
}

function createQueue() {
  let tail: Promise<void> = Promise.resolve();
  return function enqueue<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = tail.then(fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

function openSqlite(file: string): DB {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const database = new Database(file);
  database.pragma("journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  database.pragma("busy_timeout = 5000");
  migrateSqlite(database);

  const db: DB = {
    kind: "sqlite",
    close: async () => {
      await drain(db);
      executors.delete(db);
      database.close();
    },
  };
  const enqueue = createQueue();
  const executor: Executor = {
    async get<T>(sql: string, params?: unknown[]): Promise<T | undefined> {
      const read = () => normalizeRow(database.prepare(sql).get(...bind(params)) as T | undefined);
      if (txContext.getStore()?.executor === executor) return read();
      return enqueue(read);
    },
    async all<T>(sql: string, params?: unknown[]): Promise<T[]> {
      const read = () => (database.prepare(sql).all(...bind(params)) as T[]).map((row) => normalizeRow(row));
      if (txContext.getStore()?.executor === executor) return read();
      return enqueue(read);
    },
    async run(sql: string, params?: unknown[]): Promise<void> {
      const write = () => {
        database.prepare(sql).run(...bind(params));
      };
      if (txContext.getStore()?.executor === executor) {
        write();
        return;
      }
      await enqueue(write);
    },
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      if (txContext.getStore()?.executor === executor) {
        database.exec("SAVEPOINT chatnest_sp");
        try {
          const result = await fn();
          database.exec("RELEASE SAVEPOINT chatnest_sp");
          return result;
        } catch (error) {
          database.exec("ROLLBACK TO SAVEPOINT chatnest_sp");
          throw error;
        }
      }
      return enqueue(async () => {
        database.exec("BEGIN IMMEDIATE");
        try {
          const result = await txContext.run({ db, executor }, fn);
          database.exec("COMMIT");
          return result;
        } catch (error) {
          try {
            database.exec("ROLLBACK");
          } catch {
            // The statement that failed may already have rolled the transaction back.
          }
          throw error;
        }
      });
    },
  };
  executors.set(db, executor);
  return db;
}

type PgQueryable = {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
};

function createPgExecutor(db: DB, pool: pg.Pool, client?: PgQueryable): Executor {
  const queryable = client ?? pool;
  const executor: Executor = {
    async get<T>(sql: string, params?: unknown[]): Promise<T | undefined> {
      const result = await queryable.query(pgSql(sql), bind(params));
      return result.rows[0] === undefined ? undefined : normalizeRow(result.rows[0] as T);
    },
    async all<T>(sql: string, params?: unknown[]): Promise<T[]> {
      const result = await queryable.query(pgSql(sql), bind(params));
      return result.rows.map((row) => normalizeRow(row) as T);
    },
    async run(sql: string, params?: unknown[]): Promise<void> {
      await queryable.query(pgSql(sql), bind(params));
    },
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      if (client || txContext.getStore()?.executor === executor) {
        await queryable.query("SAVEPOINT chatnest_sp");
        try {
          const result = await fn();
          await queryable.query("RELEASE SAVEPOINT chatnest_sp");
          return result;
        } catch (error) {
          await queryable.query("ROLLBACK TO SAVEPOINT chatnest_sp");
          throw error;
        }
      }
      const held = await pool.connect();
      const inner = createPgExecutor(db, pool, held);
      try {
        await held.query("BEGIN");
        const result = await txContext.run({ db, executor: inner }, fn);
        await held.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await held.query("ROLLBACK");
        } catch {
          // Ignore a rollback failure after the connection already failed.
        }
        throw error;
      } finally {
        held.release();
      }
    },
  };
  return executor;
}

async function openPostgres(connectionString: string): Promise<DB> {
  pg.types.setTypeParser(20, (value) => Number(value));
  const target = postgresTarget(connectionString);
  const pool = new pg.Pool({
    connectionString: target.connectionString,
    ssl: target.ssl,
    max: 10,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    application_name: "chatnest",
  });
  pool.on("error", (error) => {
    console.error("postgres pool error", error.message);
  });
  const db: DB = {
    kind: "postgres",
    close: async () => {
      await drain(db);
      executors.delete(db);
      await pool.end();
    },
  };
  executors.set(db, createPgExecutor(db, pool));
  try {
    await connectPostgres(db);
    await migratePostgres(db);
  } catch (error) {
    await db.close();
    throw error;
  }
  return db;
}

async function connectPostgres(db: DB): Promise<void> {
  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await get(db, "SELECT 1 AS n");
      return;
    } catch (error) {
      last = error;
      if (!isTransientConnectionError(error) || attempt === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
  const message = last instanceof Error ? last.message : String(last);
  throw new Error(`Could not connect to Postgres: ${message}`);
}

export async function openDatabase(sqliteFile: string): Promise<DB> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (databaseUrl) return openPostgres(databaseUrl);
  return openSqlite(sqliteFile);
}

function migrateSqlite(database: Database.Database): void {
  const version = database.pragma("user_version", { simple: true }) as number;
  if (version >= 1) {
    ensureAvatarTableSqlite(database);
    ensureOtpSchemaSqlite(database);
    return;
  }
  database.exec(`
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
  database.pragma("user_version = 1");
  ensureAvatarTableSqlite(database);
  ensureOtpSchemaSqlite(database);
}

function ensureOtpSchemaSqlite(database: Database.Database): void {
  const columns = database.prepare("PRAGMA table_info(users)").all() as { name: string }[];
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("phone_e164")) database.exec("ALTER TABLE users ADD COLUMN phone_e164 TEXT");
  if (!names.has("email")) database.exec("ALTER TABLE users ADD COLUMN email TEXT");
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone_e164) WHERE phone_e164 IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL;
    CREATE TABLE IF NOT EXISTS otp_challenges (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL CHECK (channel IN ('phone', 'email')),
      target TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('signup', 'login', 'link')),
      attempts INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      consumed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_otp_target ON otp_challenges(channel, target, created_at);
  `);
}

function ensureAvatarTableSqlite(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS avatars (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      content_type TEXT NOT NULL,
      bytes BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

const POSTGRES_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      public_key_jwk TEXT,
      created_at BIGINT NOT NULL,
      last_seen BIGINT
    )`,
  `CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at BIGINT NOT NULL,
      created_at BIGINT NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK (type IN ('direct', 'group')),
      name TEXT,
      direct_key TEXT UNIQUE,
      created_by TEXT REFERENCES users(id),
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS members (
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      joined_at BIGINT NOT NULL,
      PRIMARY KEY (conversation_id, user_id)
    )`,
  `CREATE INDEX IF NOT EXISTS idx_members_user ON members(user_id)`,
  `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id TEXT NOT NULL REFERENCES users(id),
      seq BIGINT NOT NULL UNIQUE,
      ciphertext TEXT NOT NULL,
      iv TEXT NOT NULL,
      envelopes TEXT,
      created_at BIGINT NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_conv_seq ON messages(conversation_id, seq)`,
  `CREATE SEQUENCE IF NOT EXISTS messages_seq AS BIGINT`,
  `CREATE TABLE IF NOT EXISTS receipts (
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('delivered', 'read')),
      updated_at BIGINT NOT NULL,
      PRIMARY KEY (message_id, user_id)
    )`,
  `CREATE TABLE IF NOT EXISTS avatars (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      content_type TEXT NOT NULL,
      bytes BYTEA NOT NULL,
      updated_at BIGINT NOT NULL
    )`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_e164 TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users (phone_e164) WHERE phone_e164 IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (email) WHERE email IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS otp_challenges (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL CHECK (channel IN ('phone', 'email')),
      target TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('signup', 'login', 'link')),
      attempts INTEGER NOT NULL,
      expires_at BIGINT NOT NULL,
      created_at BIGINT NOT NULL,
      consumed_at BIGINT
    )`,
  `CREATE INDEX IF NOT EXISTS idx_otp_target ON otp_challenges(channel, target, created_at)`,
];

async function migratePostgres(db: DB): Promise<void> {
  for (const statement of POSTGRES_SCHEMA) await run(db, statement);
}

const PUBLIC_USER = "id, username, display_name, public_key_jwk, last_seen, created_at";

export async function createUser(
  db: DB,
  input: {
    id: string;
    username: string;
    displayName: string;
    passwordHash: string;
    publicKeyJson: string;
    createdAt: number;
    phone?: string | null;
    email?: string | null;
  },
): Promise<UserRow | null> {
  try {
    await run(
      db,
      `INSERT INTO users (id, username, display_name, password_hash, public_key_jwk, created_at, last_seen, phone_e164, email)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      [
        input.id,
        input.username,
        input.displayName,
        input.passwordHash,
        input.publicKeyJson,
        input.createdAt,
        input.phone ?? null,
        input.email ?? null,
      ],
    );
  } catch (error) {
    if (isUniqueViolation(error)) return null;
    throw error;
  }
  return getUserById(db, input.id);
}

export async function getUserById(db: DB, id: string): Promise<UserRow | null> {
  return (await get<UserRow>(db, `SELECT ${PUBLIC_USER} FROM users WHERE id = ?`, [id])) ?? null;
}

export async function getUserByUsername(db: DB, username: string): Promise<UserRow | null> {
  return (await get<UserRow>(db, `SELECT ${PUBLIC_USER} FROM users WHERE username = ?`, [username])) ?? null;
}

export async function getAuthUser(db: DB, username: string): Promise<AuthUserRow | null> {
  return (
    (await get<AuthUserRow>(db, `SELECT ${PUBLIC_USER}, password_hash FROM users WHERE username = ?`, [username])) ?? null
  );
}

export async function setPublicKey(db: DB, userId: string, publicKeyJson: string): Promise<void> {
  await run(db, "UPDATE users SET public_key_jwk = ? WHERE id = ?", [publicKeyJson, userId]);
}

export async function touchLastSeen(db: DB, userId: string, when: number): Promise<void> {
  await run(db, "UPDATE users SET last_seen = ? WHERE id = ?", [when, userId]);
}

export async function searchUsers(db: DB, query: string, selfId: string): Promise<UserRow[]> {
  return all<UserRow>(
    db,
    `SELECT ${PUBLIC_USER} FROM users
     WHERE username LIKE ? ESCAPE '\\' AND id != ?
     ORDER BY username LIMIT 20`,
    [`${query.replace(/[\\%_]/g, "\\$&")}%`, selfId],
  );
}

export async function createSession(db: DB, id: string, userId: string, expiresAt: number, createdAt: number): Promise<void> {
  await run(db, "INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", [
    id,
    userId,
    expiresAt,
    createdAt,
  ]);
}

export async function getSessionUser(db: DB, sessionId: string, now: number): Promise<UserRow | null> {
  const row = await get<UserRow & { expires_at: number }>(
    db,
    `SELECT u.id, u.username, u.display_name, u.public_key_jwk, u.last_seen, u.created_at, s.expires_at
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`,
    [sessionId],
  );
  if (!row) return null;
  if (row.expires_at < now) {
    await run(db, "DELETE FROM sessions WHERE id = ?", [sessionId]);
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

export async function deleteSession(db: DB, sessionId: string): Promise<void> {
  await run(db, "DELETE FROM sessions WHERE id = ?", [sessionId]);
}

export async function deleteExpiredSessions(db: DB, now: number): Promise<void> {
  await run(db, "DELETE FROM sessions WHERE expires_at < ?", [now]);
}

export async function getConversation(db: DB, id: string): Promise<ConversationRow | null> {
  return (await get<ConversationRow>(db, "SELECT * FROM conversations WHERE id = ?", [id])) ?? null;
}

export async function isMember(db: DB, conversationId: string, userId: string): Promise<boolean> {
  const row = await get<{ ok: number }>(db, "SELECT 1 AS ok FROM members WHERE conversation_id = ? AND user_id = ?", [
    conversationId,
    userId,
  ]);
  return Boolean(row);
}

export async function memberRole(db: DB, conversationId: string, userId: string): Promise<"admin" | "member" | null> {
  const row = await get<{ role: "admin" | "member" }>(
    db,
    "SELECT role FROM members WHERE conversation_id = ? AND user_id = ?",
    [conversationId, userId],
  );
  return row?.role ?? null;
}

export async function listMembers(db: DB, conversationId: string): Promise<MemberRow[]> {
  return all<MemberRow>(
    db,
    `SELECT u.id, u.username, u.display_name, u.public_key_jwk, u.last_seen, u.created_at, m.role
     FROM members m JOIN users u ON u.id = m.user_id
     WHERE m.conversation_id = ?
     ORDER BY m.joined_at ASC, u.username ASC`,
    [conversationId],
  );
}

export async function listConversationIds(db: DB, userId: string): Promise<string[]> {
  const rows = await all<{ conversation_id: string }>(db, "SELECT conversation_id FROM members WHERE user_id = ?", [userId]);
  return rows.map((row) => row.conversation_id);
}

export async function findDirect(db: DB, userA: string, userB: string): Promise<ConversationRow | null> {
  const key = directKey(userA, userB);
  return (await get<ConversationRow>(db, "SELECT * FROM conversations WHERE direct_key = ?", [key])) ?? null;
}

export function directKey(userA: string, userB: string): string {
  return [userA, userB].sort().join(":");
}

export async function createDirect(db: DB, id: string, userA: string, userB: string, now: number): Promise<ConversationRow> {
  const existing = await findDirect(db, userA, userB);
  if (existing) return existing;
  const key = directKey(userA, userB);
  try {
    await transaction(db, async () => {
      await run(
        db,
        `INSERT INTO conversations (id, type, name, direct_key, created_by, created_at, updated_at)
         VALUES (?, 'direct', NULL, ?, ?, ?, ?)`,
        [id, key, userA, now, now],
      );
      await run(db, "INSERT INTO members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)", [
        id,
        userA,
        now,
      ]);
      await run(db, "INSERT INTO members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)", [
        id,
        userB,
        now,
      ]);
    });
  } catch (error) {
    const raced = await findDirect(db, userA, userB);
    if (raced && isUniqueViolation(error)) return raced;
    throw error;
  }
  const created = await getConversation(db, id);
  if (!created) throw new Error("Conversation missing after insert");
  return created;
}

export async function createGroup(
  db: DB,
  input: { id: string; name: string; creatorId: string; memberIds: string[]; now: number },
): Promise<ConversationRow> {
  await transaction(db, async () => {
    await run(
      db,
      `INSERT INTO conversations (id, type, name, direct_key, created_by, created_at, updated_at)
       VALUES (?, 'group', ?, NULL, ?, ?, ?)`,
      [input.id, input.name, input.creatorId, input.now, input.now],
    );
    for (const memberId of input.memberIds) {
      await run(db, "INSERT INTO members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)", [
        input.id,
        memberId,
        memberId === input.creatorId ? "admin" : "member",
        input.now,
      ]);
    }
  });
  const created = await getConversation(db, input.id);
  if (!created) throw new Error("Conversation missing after insert");
  return created;
}

export async function addMember(db: DB, conversationId: string, userId: string, now: number): Promise<void> {
  await transaction(db, async () => {
    await run(db, "INSERT INTO members (conversation_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)", [
      conversationId,
      userId,
      now,
    ]);
    await run(db, "UPDATE conversations SET updated_at = ? WHERE id = ?", [now, conversationId]);
  });
}

export async function listConversationsFor(db: DB, userId: string): Promise<ConversationRow[]> {
  return all<ConversationRow>(
    db,
    `SELECT c.* FROM conversations c
     JOIN members m ON m.conversation_id = c.id
     WHERE m.user_id = ?
     ORDER BY c.updated_at DESC`,
    [userId],
  );
}

export async function countUnread(db: DB, conversationId: string, userId: string): Promise<number> {
  const row = await get<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM messages msg
     WHERE msg.conversation_id = ?
       AND msg.sender_id != ?
       AND NOT EXISTS (
         SELECT 1 FROM receipts r
         WHERE r.message_id = msg.id AND r.user_id = ? AND r.status = 'read'
       )`,
    [conversationId, userId, userId],
  );
  return Number(row?.n ?? 0);
}

export async function insertMessage(
  db: DB,
  input: {
    id: string;
    conversationId: string;
    senderId: string;
    ciphertext: string;
    iv: string;
    envelopes: Envelope[] | null;
    createdAt: number;
  },
): Promise<MessageRow> {
  await transaction(db, async () => {
    const seqSql =
      db.kind === "postgres"
        ? "SELECT nextval('messages_seq') AS n"
        : "SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM messages";
    const seqRow = await get<{ n: number }>(db, seqSql);
    const seq = Number(seqRow?.n);
    await run(
      db,
      `INSERT INTO messages (id, conversation_id, sender_id, seq, ciphertext, iv, envelopes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id,
        input.conversationId,
        input.senderId,
        seq,
        input.ciphertext,
        input.iv,
        input.envelopes ? JSON.stringify(input.envelopes) : null,
        input.createdAt,
      ],
    );
    await run(db, "UPDATE conversations SET updated_at = ? WHERE id = ?", [input.createdAt, input.conversationId]);
  });
  const row = await getMessage(db, input.id);
  if (!row) throw new Error("Message missing after insert");
  return row;
}

export async function getMessage(db: DB, id: string): Promise<MessageRow | null> {
  return (await get<MessageRow>(db, "SELECT * FROM messages WHERE id = ?", [id])) ?? null;
}

export async function lastMessage(db: DB, conversationId: string): Promise<MessageRow | null> {
  return (
    (await get<MessageRow>(db, "SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1", [
      conversationId,
    ])) ?? null
  );
}

export async function listMessages(
  db: DB,
  conversationId: string,
  limit: number,
  beforeSeq: number | null,
): Promise<{ rows: MessageRow[]; hasMore: boolean }> {
  const rows =
    beforeSeq == null
      ? await all<MessageRow>(db, "SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?", [
          conversationId,
          limit + 1,
        ])
      : await all<MessageRow>(
          db,
          "SELECT * FROM messages WHERE conversation_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
          [conversationId, beforeSeq, limit + 1],
        );
  const hasMore = rows.length > limit;
  return { rows: rows.slice(0, limit).reverse(), hasMore };
}

export async function receiptsFor(db: DB, messageIds: string[]): Promise<ReceiptRow[]> {
  if (messageIds.length === 0) return [];
  const marks = messageIds.map(() => "?").join(",");
  return all<ReceiptRow>(db, `SELECT * FROM receipts WHERE message_id IN (${marks})`, messageIds);
}

export async function upsertReceipt(
  db: DB,
  messageId: string,
  userId: string,
  status: "delivered" | "read",
  now: number,
): Promise<boolean> {
  const row = await get<{ message_id: string }>(
    db,
    `INSERT INTO receipts (message_id, user_id, status, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (message_id, user_id) DO UPDATE
     SET status = excluded.status, updated_at = excluded.updated_at
     WHERE receipts.status != 'read' AND receipts.status != excluded.status
     RETURNING message_id`,
    [messageId, userId, status, now],
  );
  return Boolean(row);
}

export type AvatarRecord = {
  contentType: string;
  bytes: Buffer;
  updatedAt: number;
};

function avatarBytes(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === "string") {
    if (value.startsWith("\\x")) return Buffer.from(value.slice(2), "hex");
    return Buffer.from(value, "binary");
  }
  throw new Error("Avatar bytes missing");
}

export async function avatarTimes(db: DB, userIds: string[]): Promise<Map<string, number>> {
  if (userIds.length === 0) return new Map();
  const marks = userIds.map(() => "?").join(",");
  const rows = await all<{ user_id: string; updated_at: number }>(
    db,
    `SELECT user_id, updated_at FROM avatars WHERE user_id IN (${marks})`,
    userIds,
  );
  return new Map(rows.map((row) => [row.user_id, row.updated_at]));
}

export async function getAvatar(db: DB, userId: string): Promise<AvatarRecord | null> {
  const row = await get<{ content_type: string; bytes: unknown; updated_at: number }>(
    db,
    "SELECT content_type, bytes, updated_at FROM avatars WHERE user_id = ?",
    [userId],
  );
  if (!row) return null;
  return { contentType: row.content_type, bytes: avatarBytes(row.bytes), updatedAt: row.updated_at };
}

export async function putAvatar(db: DB, userId: string, contentType: string, bytes: Buffer, updatedAt: number): Promise<void> {
  await run(
    db,
    `INSERT INTO avatars (user_id, content_type, bytes, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE
     SET content_type = excluded.content_type, bytes = excluded.bytes, updated_at = excluded.updated_at`,
    [userId, contentType, bytes, updatedAt],
  );
}

export async function deleteAvatar(db: DB, userId: string): Promise<void> {
  await run(db, "DELETE FROM avatars WHERE user_id = ?", [userId]);
}

export type AccountContact = { phone: string | null; email: string | null };

export async function getAccountContact(db: DB, userId: string): Promise<AccountContact> {
  const row = await get<{ phone_e164: string | null; email: string | null }>(
    db,
    "SELECT phone_e164, email FROM users WHERE id = ?",
    [userId],
  );
  return { phone: row?.phone_e164 ?? null, email: row?.email ?? null };
}

export async function getUserByPhone(db: DB, phone: string): Promise<UserRow | null> {
  return (await get<UserRow>(db, `SELECT ${PUBLIC_USER} FROM users WHERE phone_e164 = ?`, [phone])) ?? null;
}

export async function getUserByEmail(db: DB, email: string): Promise<UserRow | null> {
  return (await get<UserRow>(db, `SELECT ${PUBLIC_USER} FROM users WHERE email = ?`, [email])) ?? null;
}

export async function userIdForContact(db: DB, channel: "phone" | "email", target: string): Promise<string | null> {
  const column = channel === "phone" ? "phone_e164" : "email";
  const row = await get<{ id: string }>(db, `SELECT id FROM users WHERE ${column} = ?`, [target]);
  return row?.id ?? null;
}

export async function setUserContact(
  db: DB,
  userId: string,
  channel: "phone" | "email",
  target: string,
): Promise<"ok" | "taken"> {
  const column = channel === "phone" ? "phone_e164" : "email";
  try {
    await run(db, `UPDATE users SET ${column} = ? WHERE id = ?`, [target, userId]);
    return "ok";
  } catch (error) {
    if (isUniqueViolation(error)) return "taken";
    throw error;
  }
}

export type OtpChallengeRow = {
  id: string;
  channel: "phone" | "email";
  target: string;
  code_hash: string;
  purpose: "signup" | "login" | "link";
  attempts: number;
  expires_at: number;
  created_at: number;
  consumed_at: number | null;
};

export async function latestOtp(db: DB, channel: string, target: string): Promise<OtpChallengeRow | null> {
  return (
    (await get<OtpChallengeRow>(
      db,
      "SELECT * FROM otp_challenges WHERE channel = ? AND target = ? ORDER BY created_at DESC LIMIT 1",
      [channel, target],
    )) ?? null
  );
}

export async function activeOtp(
  db: DB,
  channel: string,
  target: string,
  purpose: string,
): Promise<OtpChallengeRow | null> {
  return (
    (await get<OtpChallengeRow>(
      db,
      `SELECT * FROM otp_challenges
       WHERE channel = ? AND target = ? AND purpose = ? AND consumed_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [channel, target, purpose],
    )) ?? null
  );
}

export async function insertOtp(
  db: DB,
  input: { id: string; channel: string; target: string; codeHash: string; purpose: string; expiresAt: number; createdAt: number },
): Promise<void> {
  await run(db, "UPDATE otp_challenges SET consumed_at = ? WHERE channel = ? AND target = ? AND consumed_at IS NULL", [
    input.createdAt,
    input.channel,
    input.target,
  ]);
  await run(
    db,
    `INSERT INTO otp_challenges (id, channel, target, code_hash, purpose, attempts, expires_at, created_at, consumed_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL)`,
    [input.id, input.channel, input.target, input.codeHash, input.purpose, input.expiresAt, input.createdAt],
  );
}

export async function consumeOtp(db: DB, id: string, now: number): Promise<void> {
  await run(db, "UPDATE otp_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL", [now, id]);
}

export async function bumpOtpAttempts(db: DB, id: string): Promise<number> {
  const row = await get<{ attempts: number }>(
    db,
    "UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ? RETURNING attempts",
    [id],
  );
  return Number(row?.attempts ?? OTP_ATTEMPT_FALLBACK);
}

const OTP_ATTEMPT_FALLBACK = 5;

export async function clearAllData(db: DB): Promise<void> {
  if (db.kind === "postgres") {
    const row = await get<{ current_database: string }>(db, "SELECT current_database() AS current_database");
    const name = row?.current_database ?? "";
    if (!name.toLowerCase().includes("test")) {
      throw new Error(`Refusing to erase Postgres database "${name}". The database name must contain "test".`);
    }
    await run(
      db,
      "TRUNCATE otp_challenges, avatars, receipts, messages, members, conversations, sessions, users RESTART IDENTITY CASCADE",
    );
    await run(db, "SELECT setval('messages_seq', 1, false)");
    return;
  }
  await transaction(db, async () => {
    for (const sql of [
      "DELETE FROM otp_challenges",
      "DELETE FROM avatars",
      "DELETE FROM receipts",
      "DELETE FROM messages",
      "DELETE FROM members",
      "DELETE FROM conversations",
      "DELETE FROM sessions",
      "DELETE FROM users",
    ]) {
      await run(db, sql);
    }
  });
}

export async function storedText(db: DB): Promise<string> {
  const queries = [
    `SELECT coalesce(id, '') || coalesce(username, '') || coalesce(display_name, '') || coalesce(password_hash, '') || coalesce(public_key_jwk, '') || coalesce(phone_e164, '') || coalesce(email, '') AS t FROM users`,
    `SELECT coalesce(id, '') || coalesce(user_id, '') AS t FROM sessions`,
    `SELECT coalesce(id, '') || coalesce(type, '') || coalesce(name, '') || coalesce(direct_key, '') || coalesce(created_by, '') AS t FROM conversations`,
    `SELECT coalesce(conversation_id, '') || coalesce(user_id, '') || coalesce(role, '') AS t FROM members`,
    `SELECT coalesce(id, '') || coalesce(conversation_id, '') || coalesce(sender_id, '') || coalesce(ciphertext, '') || coalesce(iv, '') || coalesce(envelopes, '') AS t FROM messages`,
    `SELECT coalesce(message_id, '') || coalesce(user_id, '') || coalesce(status, '') AS t FROM receipts`,
    `SELECT coalesce(user_id, '') || coalesce(content_type, '') AS t FROM avatars`,
    `SELECT coalesce(id, '') || coalesce(channel, '') || coalesce(target, '') || coalesce(code_hash, '') || coalesce(purpose, '') AS t FROM otp_challenges`,
  ];
  const parts: string[] = [];
  for (const sql of queries) {
    const rows = await all<{ t: string | null }>(db, sql);
    for (const row of rows) parts.push(row.t ?? "");
  }
  return parts.join("\n");
}
