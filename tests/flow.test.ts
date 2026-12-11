import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { io, type Socket } from "socket.io-client";
import { generateIdentity, openMessage, sealMessage, type MemberKey } from "../shared/crypto.ts";
import { clearAllData, storedText, type DB } from "../server/src/db.ts";
import { iceServersFromEnv } from "../server/src/calls.ts";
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

  async raw(pathname: string, extra: Record<string, string> = {}) {
    const headers = new Headers(extra);
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([key, value]) => `${key}=${value}`).join("; "));
    const response = await fetch(`${started.url}${pathname}`, { headers });
    const body = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, body };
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
  assert.deepEqual(Object.keys(users[0]).sort(), ["avatarUpdatedAt", "displayName", "id", "username"]);
  assert.equal(users[0].avatarUpdatedAt, null);

  const healthPolicy = health.headers.get("permissions-policy");
  assert.equal(healthPolicy, "microphone=(self), camera=()");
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

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

function tinyWebp(): Buffer {
  const bytes = Buffer.alloc(12);
  bytes.write("RIFF", 0, "ascii");
  bytes.writeUInt32LE(4, 4);
  bytes.write("WEBP", 8, "ascii");
  return bytes;
}

test("avatars are authenticated, validated, and readable by another user", async () => {
  const alice = await signup("alicepic", "Alice Pic");
  const bob = await signup("bobpic", "Bob Pic");
  const bobSocket = await bob.client.connect();
  const chat = await alice.client.request("/api/conversations/direct", { method: "POST", body: { username: "bobpic" } });
  assert.equal(chat.status, 200);

  const anon = await fetch(`${started.url}/api/users/${alice.user.id}/avatar`);
  assert.equal(anon.status, 401);

  const missingToken = await alice.client.request("/api/me/avatar", {
    method: "PUT",
    csrf: false,
    body: { mime: "image/png", data: PNG.toString("base64") },
  });
  assert.equal(missingToken.status, 403);

  const gif = await alice.client.request("/api/me/avatar", {
    method: "PUT",
    body: { mime: "image/gif", data: Buffer.from("GIF89a").toString("base64") },
  });
  assert.equal(gif.status, 400);

  const mismatch = await alice.client.request("/api/me/avatar", {
    method: "PUT",
    body: { mime: "image/png", data: JPEG.toString("base64") },
  });
  assert.equal(mismatch.status, 400);

  const oversized = Buffer.alloc(200 * 1024 + 1, 0);
  PNG.copy(oversized);
  const tooBig = await alice.client.request("/api/me/avatar", {
    method: "PUT",
    body: { mime: "image/png", data: oversized.toString("base64") },
  });
  assert.equal(tooBig.status, 413);

  const changed = once<{ userId: string; avatarUpdatedAt: number | null }>(bobSocket, "avatar");
  const saved = await alice.client.request("/api/me/avatar", {
    method: "PUT",
    body: { mime: "image/png", data: PNG.toString("base64") },
  });
  assert.equal(saved.status, 200);
  assert.equal(typeof saved.data.avatarUpdatedAt, "number");
  const event = await changed;
  assert.equal(event.userId, alice.user.id);
  assert.equal(event.avatarUpdatedAt, saved.data.avatarUpdatedAt);

  const own = await alice.client.raw(`/api/users/${alice.user.id}/avatar`);
  assert.equal(own.status, 200);
  assert.equal(own.headers.get("content-type"), "image/png");
  assert.equal(own.headers.get("x-content-type-options"), "nosniff");
  assert.match(own.headers.get("cache-control") || "", /private/);
  assert.equal((own.headers.get("cache-control") || "").includes("no-store"), false);
  assert.ok(own.headers.get("etag"));
  assert.deepEqual(own.body, PNG);

  const other = await bob.client.raw(`/api/users/${alice.user.id}/avatar`);
  assert.equal(other.status, 200);
  assert.deepEqual(other.body, PNG);

  const cached = await bob.client.raw(`/api/users/${alice.user.id}/avatar`, { "if-none-match": own.headers.get("etag") || "" });
  assert.equal(cached.status, 304);
  assert.equal(cached.body.length, 0);

  const webp = tinyWebp();
  const replaced = await alice.client.request("/api/me/avatar", {
    method: "PUT",
    body: { mime: "image/webp", data: webp.toString("base64") },
  });
  assert.equal(replaced.status, 200);
  const next = await bob.client.raw(`/api/users/${alice.user.id}/avatar`, { "if-none-match": own.headers.get("etag") || "" });
  assert.equal(next.status, 200);
  assert.equal(next.headers.get("content-type"), "image/webp");
  assert.deepEqual(next.body, webp);

  const removed = await alice.client.request("/api/me/avatar", { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.avatarUpdatedAt, null);
  const gone = await bob.client.raw(`/api/users/${alice.user.id}/avatar`);
  assert.equal(gone.status, 404);
  const unknown = await bob.client.raw(`/api/users/${"ab".repeat(16)}/avatar`);
  assert.equal(unknown.status, 404);

  const stranger = new Client();
  const iceDenied = await stranger.request("/api/ice-servers");
  assert.equal(iceDenied.status, 401);
  const ice = await alice.client.request("/api/ice-servers");
  assert.equal(ice.status, 200);
  assert.deepEqual(ice.data.iceServers, iceServersFromEnv(""));
  const previous = process.env.ICE_SERVERS;
  process.env.ICE_SERVERS = "not-json";
  const fallback = await alice.client.request("/api/ice-servers");
  assert.deepEqual(fallback.data.iceServers, iceServersFromEnv(""));
  process.env.ICE_SERVERS = JSON.stringify([{ urls: "stun:stun.example.com:19302" }]);
  const custom = await alice.client.request("/api/ice-servers");
  assert.deepEqual(custom.data.iceServers, [{ urls: "stun:stun.example.com:19302" }]);
  process.env.ICE_SERVERS = JSON.stringify([{ urls: "http://evil.example" }]);
  const rejected = await alice.client.request("/api/ice-servers");
  assert.deepEqual(rejected.data.iceServers, iceServersFromEnv(""));
  if (previous === undefined) delete process.env.ICE_SERVERS;
  else process.env.ICE_SERVERS = previous;
});

test("call signaling stays inside the direct conversation", async () => {
  const alice = await signup("alicecall", "Alice Call");
  const bob = await signup("bobcall", "Bob Call");
  const carol = await signup("carolcall", "Carol Call");
  const aliceSocket = await alice.client.connect();
  const bobSocket = await bob.client.connect();
  const carolSocket = await carol.client.connect();
  const aliceBob = (
    await alice.client.request("/api/conversations/direct", { method: "POST", body: { username: "bobcall" } })
  ).data.conversation as WireConversation;
  const aliceCarol = (
    await alice.client.request("/api/conversations/direct", { method: "POST", body: { username: "carolcall" } })
  ).data.conversation as WireConversation;
  const carolBob = (
    await carol.client.request("/api/conversations/direct", { method: "POST", body: { username: "bobcall" } })
  ).data.conversation as WireConversation;
  const offerSdp = {
    type: "offer" as const,
    sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
  };
  const answerSdp = { ...offerSdp, type: "answer" as const };

  let bobOffers = 0;
  bobSocket.on("call:offer", (payload: { peerId: string }) => {
    bobOffers += 1;
    assert.equal(payload.peerId, alice.user.id);
  });
  const outsider = await emit<{ ok: boolean; error?: string }>(carolSocket, "call:offer", {
    conversationId: aliceBob.id,
    sdp: offerSdp,
    fromUserId: alice.user.id,
    peerId: carol.user.id,
  });
  assert.equal(outsider.ok, false);
  assert.equal(outsider.error, "Chat not found");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(bobOffers, 0);

  const incoming = once<{ callId: string; peerId: string; conversationId: string }>(bobSocket, "call:offer");
  const ack = await emit<{ ok: boolean; callId: string; peerId: string }>(aliceSocket, "call:offer", {
    conversationId: aliceBob.id,
    sdp: offerSdp,
    fromUserId: carol.user.id,
    peerId: carol.user.id,
  });
  assert.equal(ack.ok, true);
  assert.equal(ack.peerId, bob.user.id);
  const offer = await incoming;
  assert.equal(offer.peerId, alice.user.id);
  assert.equal(offer.callId, ack.callId);
  assert.equal(offer.conversationId, aliceBob.id);

  let carolOffers = 0;
  carolSocket.on("call:offer", () => {
    carolOffers += 1;
  });
  const selfBusy = await emit<{ ok: boolean; error?: string; scope?: string }>(aliceSocket, "call:offer", {
    conversationId: aliceCarol.id,
    sdp: offerSdp,
  });
  assert.equal(selfBusy.ok, false);
  assert.equal(selfBusy.error, "busy");
  assert.equal(selfBusy.scope, "self");
  const peerBusy = await emit<{ ok: boolean; error?: string; scope?: string }>(carolSocket, "call:offer", {
    conversationId: carolBob.id,
    sdp: offerSdp,
  });
  assert.equal(peerBusy.ok, false);
  assert.equal(peerBusy.error, "busy");
  assert.equal(peerBusy.scope, "peer");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(carolOffers, 0);

  let bobIce = 0;
  bobSocket.on("call:ice", () => {
    bobIce += 1;
  });
  carolSocket.emit("call:ice", {
    conversationId: aliceBob.id,
    candidate: { candidate: "candidate:from-carol", sdpMid: "0", sdpMLineIndex: 0 },
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(bobIce, 0);
  const iceEvent = once<{ callId: string; candidate: { candidate: string } }>(bobSocket, "call:ice");
  aliceSocket.emit("call:ice", {
    conversationId: aliceBob.id,
    candidate: { candidate: "candidate:1 1 UDP 1 1.2.3.4 9 typ host", sdpMid: "0", sdpMLineIndex: 0 },
  });
  const ice = await iceEvent;
  assert.equal(ice.callId, ack.callId);
  assert.match(ice.candidate.candidate, /1\.2\.3\.4/);

  const notCallee = await emit<{ ok: boolean }>(carolSocket, "call:answer", {
    conversationId: aliceBob.id,
    sdp: answerSdp,
  });
  assert.equal(notCallee.ok, false);

  const hangup = once<{ reason: string; outcome: string; callId: string }>(aliceSocket, "call:hangup");
  const record = once<{ outcome: string; callId: string; durationSec: number }>(aliceSocket, "call:record");
  const declined = await emit<{ ok: boolean }>(bobSocket, "call:decline", { conversationId: aliceBob.id });
  assert.equal(declined.ok, true);
  const ended = await hangup;
  assert.equal(ended.reason, "decline");
  assert.equal(ended.outcome, "missed");
  assert.equal(ended.callId, ack.callId);
  const logged = await record;
  assert.equal(logged.outcome, "missed");
  assert.equal(logged.durationSec, 0);
  assert.equal(logged.callId, ack.callId);

  const previousRing = process.env.CALL_RING_MS;
  process.env.CALL_RING_MS = "400";
  try {
    const timedOut = once<{ reason: string; outcome: string }>(bobSocket, "call:hangup", 3000);
    const timedRecord = once<{ outcome: string }>(aliceSocket, "call:record", 3000);
    const again = await emit<{ ok: boolean }>(aliceSocket, "call:offer", { conversationId: aliceBob.id, sdp: offerSdp });
    assert.equal(again.ok, true);
    const timeout = await timedOut;
    assert.equal(timeout.reason, "timeout");
    assert.equal(timeout.outcome, "missed");
    assert.equal((await timedRecord).outcome, "missed");
  } finally {
    if (previousRing === undefined) delete process.env.CALL_RING_MS;
    else process.env.CALL_RING_MS = previousRing;
  }

  const video = await emit<{ ok: boolean; error?: string }>(aliceSocket, "call:offer", {
    conversationId: aliceBob.id,
    sdp: { type: "offer", sdp: `${offerSdp.sdp}m=video 9 UDP/TLS/RTP/SAVPF 96\r\n` },
  });
  assert.equal(video.ok, false);

  const group = await alice.client.request("/api/conversations/group", {
    method: "POST",
    body: { name: "No Calls", usernames: ["bobcall"] },
  });
  assert.equal(group.status, 201);
  const groupId = (group.data.conversation as WireConversation).id;
  const groupCall = await emit<{ ok: boolean; error?: string }>(aliceSocket, "call:offer", {
    conversationId: groupId,
    sdp: offerSdp,
  });
  assert.equal(groupCall.ok, false);
  assert.match(groupCall.error || "", /direct/);
});

async function sendWhenReady(
  client: Client,
  body: { channel: string; target: string; purpose: string },
) {
  let response = await client.request("/api/auth/otp/send", { method: "POST", body });
  if (response.status === 429) {
    const wait = Number(response.headers.get("retry-after") || 31);
    await new Promise((resolve) => setTimeout(resolve, (wait + 1) * 1000));
    response = await client.request("/api/auth/otp/send", { method: "POST", body });
  }
  return response;
}

test("phone and email codes sign up, log in, and do not reveal registration", async () => {
  const previous = {
    SMS_PROVIDER: process.env.SMS_PROVIDER,
    EMAIL_PROVIDER: process.env.EMAIL_PROVIDER,
    OTP_DEMO_MODE: process.env.OTP_DEMO_MODE,
    OTP_HMAC_SECRET: process.env.OTP_HMAC_SECRET,
  };
  process.env.SMS_PROVIDER = "console";
  process.env.EMAIL_PROVIDER = "console";
  process.env.OTP_DEMO_MODE = "1";
  process.env.OTP_HMAC_SECRET = "flow-test-otp-secret";
  const logs: string[] = [];
  const originalInfo = console.info;
  console.info = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    const phone = `+1415555${String(2600 + Math.floor(Math.random() * 800)).padStart(4, "0")}`;
    const email = `ada${Date.now().toString(36)}@example.com`;
    const identity = await generateIdentity();
    const guest = new Client();
    await guest.csrf();
    const missingCsrf = await guest.request("/api/auth/otp/send", {
      method: "POST",
      csrf: false,
      body: { channel: "phone", target: phone, purpose: "signup" },
    });
    assert.equal(missingCsrf.status, 403);

    const sent = await guest.request("/api/auth/otp/send", {
      method: "POST",
      body: { channel: "phone", target: phone, purpose: "signup" },
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.data.demo, true);
    const phoneCode = String(sent.data.demoCode);
    assert.match(phoneCode, /^\d{6}$/);
    assert.match(logs.join("\n"), new RegExp(phoneCode));
    const cooled = await guest.request("/api/auth/otp/send", {
      method: "POST",
      body: { channel: "phone", target: phone, purpose: "signup" },
    });
    assert.equal(cooled.status, 429);

    const bad = await guest.request("/api/auth/otp/verify", {
      method: "POST",
      body: {
        channel: "phone",
        target: phone,
        purpose: "signup",
        code: phoneCode === "000000" ? "000001" : "000000",
        username: "otpphone",
        displayName: "Otp Phone",
        publicKey: identity.publicJwk,
      },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.data.error, "That code is incorrect or expired.");

    const created = await guest.request("/api/auth/otp/verify", {
      method: "POST",
      body: {
        channel: "phone",
        target: phone,
        purpose: "signup",
        code: phoneCode,
        username: "otpphone",
        displayName: "Otp Phone",
        publicKey: identity.publicJwk,
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal((created.data.user as { username: string }).username, "otpphone");
    assert.equal(created.data.phone, phone);
    assert.equal(created.data.email, null);
    const again = await guest.request("/api/auth/otp/verify", {
      method: "POST",
      body: {
        channel: "phone",
        target: phone,
        purpose: "signup",
        code: phoneCode,
        username: "otpphone2",
        displayName: "Otp Phone",
        publicKey: identity.publicJwk,
      },
    });
    assert.equal(again.status, 400);

    await guest.request("/api/auth/logout", { method: "POST", body: {} });
    const loginSent = await sendWhenReady(guest, { channel: "phone", target: phone, purpose: "login" });
    assert.equal(loginSent.status, 200, JSON.stringify(loginSent.data));
    const loggedIn = await guest.request("/api/auth/otp/verify", {
      method: "POST",
      body: { channel: "phone", target: phone, purpose: "login", code: String(loginSent.data.demoCode) },
    });
    assert.equal(loggedIn.status, 200, JSON.stringify(loggedIn.data));
    assert.equal(loggedIn.data.phone, phone);
    await guest.request("/api/auth/logout", { method: "POST", body: {} });

    const unknownPhone = "+14155550199";
    const unknown = new Client();
    await unknown.csrf();
    const unknownSend = await unknown.request("/api/auth/otp/send", {
      method: "POST",
      body: { channel: "phone", target: unknownPhone, purpose: "login" },
    });
    assert.equal(unknownSend.status, 200);
    assert.equal(unknownSend.data.demo, true);
    const unknownVerify = await unknown.request("/api/auth/otp/verify", {
      method: "POST",
      body: { channel: "phone", target: unknownPhone, purpose: "login", code: String(unknownSend.data.demoCode) },
    });
    assert.equal(unknownVerify.status, 400);
    assert.equal(unknownVerify.data.error, "That code is incorrect or expired.");
    const stillOut = await unknown.request("/api/auth/me");
    assert.equal(stillOut.status, 401);

    const mail = new Client();
    await mail.csrf();
    const mailIdentity = await generateIdentity();
    const mailSent = await mail.request("/api/auth/otp/send", {
      method: "POST",
      body: { channel: "email", target: `  ${email.toUpperCase()} `, purpose: "signup" },
    });
    assert.equal(mailSent.status, 200);
    const mailCode = String(mailSent.data.demoCode);
    const mailCreated = await mail.request("/api/auth/otp/verify", {
      method: "POST",
      body: {
        channel: "email",
        target: email,
        purpose: "signup",
        code: mailCode,
        username: "otpmail",
        displayName: "Otp Mail",
        publicKey: mailIdentity.publicJwk,
      },
    });
    assert.equal(mailCreated.status, 201, JSON.stringify(mailCreated.data));
    assert.equal(mailCreated.data.email, email);
    await mail.request("/api/auth/logout", { method: "POST", body: {} });
    const mailLoginSent = await sendWhenReady(mail, { channel: "email", target: email, purpose: "login" });
    assert.equal(mailLoginSent.status, 200, JSON.stringify(mailLoginSent.data));
    const mailLogin = await mail.request("/api/auth/otp/verify", {
      method: "POST",
      body: { channel: "email", target: email, purpose: "login", code: String(mailLoginSent.data.demoCode) },
    });
    assert.equal(mailLogin.status, 200);
    const me = await mail.request("/api/auth/me");
    assert.equal((me.data.user as { username: string }).username, "otpmail");
    assert.equal(me.data.email, email);

    const passwordUser = await signup("otplink", "Otp Link");
    const linkEmail = `link${Date.now().toString(36)}@example.com`;
    const linkSent = await passwordUser.client.request("/api/auth/otp/send", {
      method: "POST",
      body: { channel: "email", target: linkEmail, purpose: "link" },
    });
    assert.equal(linkSent.status, 200, JSON.stringify(linkSent.data));
    const linked = await passwordUser.client.request("/api/auth/otp/verify", {
      method: "POST",
      body: { channel: "email", target: linkEmail, purpose: "link", code: String(linkSent.data.demoCode) },
    });
    assert.equal(linked.status, 200, JSON.stringify(linked.data));
    assert.equal(linked.data.email, linkEmail);
    const linkedMe = await passwordUser.client.request("/api/auth/me");
    assert.equal(linkedMe.data.email, linkEmail);
    assert.equal((linkedMe.data.user as { username: string }).username, "otplink");
  } finally {
    console.info = originalInfo;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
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
