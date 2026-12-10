import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { io, type Socket } from "socket.io-client";
import { generateIdentity, openMessage, sealMessage, type MemberKey } from "../shared/crypto.ts";
import { clearAllData, storedText, type DB } from "../server/src/db.ts";
import { originAllowed, resetRateLimits, takeToken } from "../server/src/security.ts";
import type { PublicJwk } from "../shared/crypto.ts";
import type { WireConversation, WireMessage } from "../shared/types.ts";

process.env.BCRYPT_ROUNDS = "6";
process.env.AUTH_RATE_IP_MAX = "200";
process.env.AUTH_RATE_USER_MAX = "30";
process.env.NODE_ENV = "test";

type Started = {
  url: string;
  dataDir: string;
  db: DB;
  close: () => Promise<void>;
};

let started: Started;
const sockets: Socket[] = [];

test.before(async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "chatnest-"));
  const { start } = await import("../server/src/index.ts");
  started = await start({ port: 0, host: "127.0.0.1", dataDir, silent: true });
  if (started.db.kind === "postgres") await clearAllData(started.db);
  console.log(`flow tests using ${started.db.kind}`);
});

test.after(async () => {
  for (const socket of sockets) socket.close();
  if (started) {
    await started.close();
    await rm(started.dataDir, { recursive: true, force: true });
  }
});

class Client {
  jar = new Map<string, string>();

  async request(pathname: string, options: { method?: string; body?: unknown; csrf?: boolean } = {}) {
    const headers = new Headers();
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([key, value]) => `${key}=${value}`).join("; "));
    const method = options.method || "GET";
    if (options.body !== undefined) headers.set("content-type", "application/json");
    if (method !== "GET" && options.csrf !== false) headers.set("x-csrf-token", this.jar.get("cn_csrf") || "");
    const response = await fetch(`${started.url}${pathname}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair.indexOf("=");
      this.jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: response.status, data, setCookie: response.headers.getSetCookie(), headers: response.headers };
  }

  async csrf() {
    await this.request("/api/csrf");
  }

  connect(): Promise<Socket> {
    const socket = io(started.url, {
      transports: ["websocket"],
      extraHeaders: { cookie: `cn_session=${this.jar.get("cn_session") || ""}` },
    });
    sockets.push(socket);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("socket timeout")), 5000);
      socket.on("connect", () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.on("connect_error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }
}

function once<T>(socket: Socket, event: string, timeoutMs = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
    socket.once(event, (data: T) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function emit<T>(socket: Socket, event: string, payload: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    socket.timeout(5000).emit(event, payload, (error: Error | null, response: T) => {
      if (error) reject(error);
      else resolve(response);
    });
  });
}

async function signup(username: string, displayName: string, password = "s3cret-Passphrase-92") {
  const client = new Client();
  await client.csrf();
  const identity = await generateIdentity();
  const response = await client.request("/api/auth/register", {
    method: "POST",
    body: { username, displayName, password, publicKey: identity.publicJwk },
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  const user = response.data.user as { id: string; username: string; displayName: string; publicKey: PublicJwk };
  assert.equal(user.username, username);
  assert.equal("passwordHash" in user, false);
  assert.equal("password_hash" in user, false);
  return { client, identity, user, password };
}

test("auth cookies, csrf, headers, and search stay tight", async () => {
  const health = await fetch(`${started.url}/api/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("x-content-type-options"), "nosniff");
  assert.equal(health.headers.get("referrer-policy"), "no-referrer");
  assert.equal(health.headers.get("access-control-allow-origin"), null);

  const alice = await signup("aliceflow", "Alice Flow");
  const registered = await alice.client.request("/api/auth/me");
  assert.equal(registered.status, 200);
  const cookieClient = new Client();
  const csrfResponse = await cookieClient.request("/api/csrf");
  const created = await cookieClient.request("/api/auth/register", {
    method: "POST",
    body: {
      username: "cookieflow",
      displayName: "Cookie Flow",
      password: "s3cret-Passphrase-92",
      publicKey: (await generateIdentity()).publicJwk,
    },
  });
  const sessionCookie = created.setCookie.find((line) => line.startsWith("cn_session="));
  const csrfCookie = csrfResponse.setCookie.find((line) => line.startsWith("cn_csrf="));
  assert.ok(sessionCookie);
  assert.match(sessionCookie, /HttpOnly/i);
  assert.match(sessionCookie, /SameSite=Lax/i);
  assert.doesNotMatch(sessionCookie, /Secure/i);
  assert.ok(csrfCookie);
  assert.doesNotMatch(csrfCookie, /HttpOnly/i);

  const missing = new Client();
  const forbidden = await missing.request("/api/auth/login", {
    method: "POST",
    csrf: false,
    body: { username: "aliceflow", password: "s3cret-Passphrase-92" },
  });
  assert.equal(forbidden.status, 403);

  const bad = new Client();
  await bad.csrf();
  const wrong = await bad.request("/api/auth/login", {
    method: "POST",
    body: { username: "aliceflow", password: "not-the-password" },
  });
  const unknown = await bad.request("/api/auth/login", {
    method: "POST",
    body: { username: "nobodyhere", password: "not-the-password" },
  });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.data.error, unknown.data.error);

  const duplicate = await bad.request("/api/auth/register", {
    method: "POST",
    body: {
      username: "aliceflow",
      displayName: "Other",
      password: "s3cret-Passphrase-92",
      publicKey: alice.identity.publicJwk,
    },
  });
  assert.equal(duplicate.status, 409);

  const sneaky = await bad.request("/api/auth/register", {
    method: "POST",
    body: {
      username: "sneakykey",
      displayName: "Sneaky",
      password: "s3cret-Passphrase-92",
      publicKey: { ...alice.identity.publicJwk, d: "a".repeat(43) },
    },
  });
  assert.equal(sneaky.status, 400);

  const found = await alice.client.request("/api/users/search?q=cookie");
  const users = found.data.users as Record<string, unknown>[];
  assert.equal(users.length, 1);
  assert.deepEqual(Object.keys(users[0]).sort(), ["displayName", "id", "username"]);
});

test("direct messages are ciphertext on the server and receipts move to read", async () => {
  const phrase = "pinecone-secret-9f3a";
  const alice = await signup("alicemsg", "Alice Msg");
  const bob = await signup("bobmsg", "Bob Msg");
  const aliceSocket = await alice.client.connect();
  const bobSocket = await bob.client.connect();
  const created = await alice.client.request("/api/conversations/direct", {
    method: "POST",
    body: { username: "bobmsg" },
  });
  assert.equal(created.status, 200);
  const conversation = created.data.conversation as WireConversation;
  const members: MemberKey[] = conversation.members.map((member) => ({
    id: member.id,
    publicKey: member.publicKey!,
  }));
  const payload = {
    v: 1 as const,
    type: "text" as const,
    text: phrase,
    senderId: alice.user.id,
    conversationId: conversation.id,
    nonce: "direct-nonce-0123456789",
  };
  const sealed = await sealMessage({
    type: "direct",
    conversationId: conversation.id,
    senderId: alice.user.id,
    myPrivate: alice.identity.privateKey,
    myPublic: alice.identity.publicJwk,
    members,
    payload,
  });
  const incoming = once<{ message: WireMessage; unread: number }>(bobSocket, "message");
  const typing = once<{ active: boolean; userId: string }>(bobSocket, "typing");
  aliceSocket.emit("typing", { conversationId: conversation.id, active: true });
  const typed = await typing;
  assert.equal(typed.active, true);
  assert.equal(typed.userId, alice.user.id);
  const ack = await emit<{ ok: boolean; message: { id: string } }>(aliceSocket, "send_message", {
    conversationId: conversation.id,
    ciphertext: sealed.ciphertext,
    iv: sealed.iv,
    envelopes: sealed.envelopes,
  });
  assert.equal(ack.ok, true);
  const event = await incoming;
  assert.equal(event.unread, 1);
  assert.equal(JSON.stringify(event).includes(phrase), false);
  const opened = await openMessage({
    type: "direct",
    conversationId: conversation.id,
    senderId: alice.user.id,
    myId: bob.user.id,
    myPrivate: bob.identity.privateKey,
    myPublic: bob.identity.publicJwk,
    members,
    iv: event.message.iv,
    ciphertext: event.message.ciphertext,
    envelopes: event.message.envelopes,
  });
  assert.equal(opened.type === "text" && opened.text, phrase);

  const receiptPromise = once<{ status: string; userId: string }>(aliceSocket, "receipt");
  bobSocket.emit("read", { conversationId: conversation.id, messageIds: [ack.message.id] });
  const receipt = await receiptPromise;
  assert.equal(receipt.status, "read");
  assert.equal(receipt.userId, bob.user.id);

  const outsider = await signup("outmsg", "Out Msg");
  const denied = await outsider.client.request(`/api/conversations/${conversation.id}/messages`);
  assert.equal(denied.status, 404);

  if (started.db.kind === "postgres") {
    const stored = await storedText(started.db);
    assert.equal(stored.includes(phrase), false);
    assert.equal(stored.includes("s3cret-Passphrase-92"), false);
  } else {
    const names = await readdir(started.dataDir);
    assert.ok(names.some((name) => name.startsWith("chatnest.sqlite")));
    const dumped = Buffer.concat(await Promise.all(names.map((name) => readFile(path.join(started.dataDir, name)))));
    assert.equal(dumped.includes(phrase), false);
    assert.equal(dumped.includes("s3cret-Passphrase-92"), false);
  }
});

test("group fan-out hides history from a member added later", async () => {
  const alice = await signup("alicegrp", "Alice Grp");
  const bob = await signup("bobgrp", "Bob Grp");
  const carol = await signup("carolgrp", "Carol Grp");
  const dave = await signup("davegrp", "Dave Grp");
  const aliceSocket = await alice.client.connect();
  const bobSocket = await bob.client.connect();
  const created = await alice.client.request("/api/conversations/group", {
    method: "POST",
    body: { name: "Nest Circle", usernames: ["bobgrp"] },
  });
  assert.equal(created.status, 201);
  const conversation = created.data.conversation as WireConversation;
  const earlyMembers: MemberKey[] = conversation.members.map((member) => ({ id: member.id, publicKey: member.publicKey! }));
  const early = await sealMessage({
    type: "group",
    conversationId: conversation.id,
    senderId: alice.user.id,
    myPrivate: alice.identity.privateKey,
    myPublic: alice.identity.publicJwk,
    members: earlyMembers,
    payload: {
      v: 1,
      type: "text",
      text: "before carol joined",
      senderId: alice.user.id,
      conversationId: conversation.id,
      nonce: "group-early-nonce-012345",
    },
  });
  const bobIncoming = once<{ message: WireMessage }>(bobSocket, "message");
  const ack = await emit<{ ok: boolean; error?: string }>(aliceSocket, "send_message", {
    conversationId: conversation.id,
    ...early,
  });
  assert.equal(ack.ok, true, ack.error);
  const seen = await bobIncoming;
  const bobRead = await openMessage({
    type: "group",
    conversationId: conversation.id,
    senderId: alice.user.id,
    myId: bob.user.id,
    myPrivate: bob.identity.privateKey,
    myPublic: bob.identity.publicJwk,
    members: earlyMembers,
    iv: seen.message.iv,
    ciphertext: seen.message.ciphertext,
    envelopes: seen.message.envelopes,
  });
  assert.equal(bobRead.type === "text" && bobRead.text, "before carol joined");
  assert.equal(seen.message.envelopes?.some((item) => item.userId === carol.user.id), false);

  const added = await alice.client.request(`/api/conversations/${conversation.id}/members`, {
    method: "POST",
    body: { username: "carolgrp" },
  });
  assert.equal(added.status, 200);
  const withCarol = added.data.conversation as WireConversation;
  await assert.rejects(() =>
    openMessage({
      type: "group",
      conversationId: conversation.id,
      senderId: alice.user.id,
      myId: carol.user.id,
      myPrivate: carol.identity.privateKey,
      myPublic: carol.identity.publicJwk,
      members: withCarol.members.map((member) => ({ id: member.id, publicKey: member.publicKey! })),
      iv: seen.message.iv,
      ciphertext: seen.message.ciphertext,
      envelopes: seen.message.envelopes,
    }),
  );

  const laterMembers: MemberKey[] = withCarol.members.map((member) => ({ id: member.id, publicKey: member.publicKey! }));
  const later = await sealMessage({
    type: "group",
    conversationId: conversation.id,
    senderId: alice.user.id,
    myPrivate: alice.identity.privateKey,
    myPublic: alice.identity.publicJwk,
    members: laterMembers,
    payload: {
      v: 1,
      type: "text",
      text: "after carol joined",
      senderId: alice.user.id,
      conversationId: conversation.id,
      nonce: "group-late-nonce-0123456",
    },
  });
  const ackLater = await emit<{ ok: boolean; error?: string }>(aliceSocket, "send_message", {
    conversationId: conversation.id,
    ...later,
  });
  assert.equal(ackLater.ok, true, ackLater.error);
  const history = await carol.client.request(`/api/conversations/${conversation.id}/messages`);
  assert.equal(history.status, 200);
  const messages = history.data.messages as WireMessage[];
  const fresh = messages.find((message) => message.envelopes?.some((item) => item.userId === carol.user.id));
  assert.ok(fresh);
  const carolRead = await openMessage({
    type: "group",
    conversationId: conversation.id,
    senderId: alice.user.id,
    myId: carol.user.id,
    myPrivate: carol.identity.privateKey,
    myPublic: carol.identity.publicJwk,
    members: laterMembers,
    iv: fresh.iv,
    ciphertext: fresh.ciphertext,
    envelopes: fresh.envelopes,
  });
  assert.equal(carolRead.type === "text" && carolRead.text, "after carol joined");

  const notAdmin = await bob.client.request(`/api/conversations/${conversation.id}/members`, {
    method: "POST",
    body: { username: "davegrp" },
  });
  assert.equal(notAdmin.status, 403);
  const missing = await dave.client.request(`/api/conversations/${conversation.id}/messages`);
  assert.equal(missing.status, 404);
  const plaintext = await emit<{ ok: boolean }>(aliceSocket, "send_message", {
    conversationId: conversation.id,
    text: "this should never be stored",
  });
  assert.equal(plaintext.ok, false);
});

test("login attempts are rate limited per username", async () => {
  resetRateLimits();
  process.env.AUTH_RATE_USER_MAX = "3";
  const client = new Client();
  await client.csrf();
  let last = 0;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await client.request("/api/auth/login", {
      method: "POST",
      body: { username: "ratelimituser", password: "s3cret-Passphrase-92" },
    });
    last = response.status;
  }
  assert.equal(last, 429);
  process.env.AUTH_RATE_USER_MAX = "30";
});

test("public origin is allowed when the proxy rewrites Host", () => {
  const previousOrigin = process.env.PUBLIC_ORIGIN;
  const previousTrust = process.env.TRUST_PROXY;
  delete process.env.PUBLIC_ORIGIN;
  assert.equal(originAllowed(undefined, []), true);
  assert.equal(originAllowed("http://127.0.0.1:5173", ["127.0.0.1:5173"]), true);
  assert.equal(originAllowed("https://chat.example.com", ["127.0.0.1:3001"]), false);
  assert.equal(originAllowed("https://chat.example.com", ["127.0.0.1:3001", "chat.example.com"]), true);
  process.env.PUBLIC_ORIGIN = "https://chat.example.com/";
  assert.equal(originAllowed("https://chat.example.com", ["127.0.0.1:3001"]), true);
  assert.equal(originAllowed("https://evil.example", ["evil.example"]), false);
  assert.equal(originAllowed("not a url", ["chat.example.com"]), false);
  if (previousOrigin === undefined) delete process.env.PUBLIC_ORIGIN;
  else process.env.PUBLIC_ORIGIN = previousOrigin;
  if (previousTrust === undefined) delete process.env.TRUST_PROXY;
  else process.env.TRUST_PROXY = previousTrust;
});

test("token bucket blocks once the window is full", () => {
  resetRateLimits();
  assert.equal(takeToken("unit", 1_000, 2, 5_000).ok, true);
  assert.equal(takeToken("unit", 1_100, 2, 5_000).ok, true);
  const blocked = takeToken("unit", 1_200, 2, 5_000);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfter > 0);
  assert.equal(takeToken("unit", 7_000, 2, 5_000).ok, true);
});
