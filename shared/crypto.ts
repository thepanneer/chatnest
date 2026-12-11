/**
 * ChatNest message encryption.
 *
 * Identity keys are P-256 ECDH key pairs created in the browser. The private
 * key stays on the device. A pairwise AES-256-GCM key is derived with HKDF
 * from the ECDH shared secret. Direct messages are encrypted with that key.
 * Group messages use a fresh AES-256-GCM key that is wrapped for every member
 * with the pairwise key. This is not a ratchet: there is no forward secrecy.
 */

export type PublicJwk = {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
};

export type Envelope = {
  userId: string;
  iv: string;
  wrappedKey: string;
};

export type TextPayload = {
  v: 1;
  type: "text";
  text: string;
  senderId: string;
  conversationId: string;
  nonce: string;
};

export type ImagePayload = {
  v: 1;
  type: "image";
  name: string;
  mime: string;
  data: string;
  caption: string;
  senderId: string;
  conversationId: string;
  nonce: string;
};

/** Call log written into the chat. The audio itself is not in this payload. */
export type CallPayload = {
  v: 1;
  type: "call";
  callId: string;
  outcome: "completed" | "missed";
  durationSec: number;
  text: string;
  senderId: string;
  conversationId: string;
  nonce: string;
};

export type PlainPayload = TextPayload | ImagePayload | CallPayload;

export type MemberKey = {
  id: string;
  publicKey: PublicJwk;
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const pairCache = new Map<string, CryptoKey>();

function subtle(): SubtleCrypto {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle) {
    throw new Error("Web Crypto is unavailable. Open ChatNest on localhost or HTTPS.");
  }
  return cryptoApi.subtle;
}

function copyBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
  copy.set(data);
  return copy;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function utf8(value: string): Uint8Array {
  return textEncoder.encode(value);
}

export function b64encode(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

export function b64decode(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

function b64urlDecode(value: string): Uint8Array {
  const pad = value.length % 4 === 0 ? "" : "=".repeat(4 - (value.length % 4));
  return b64decode(value.replace(/-/g, "+").replace(/_/g, "/") + pad);
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return left.length - right.length;
}

export function canonicalPublicJwk(input: unknown): PublicJwk {
  if (!input || typeof input !== "object") throw new Error("Invalid public key");
  const record = input as Record<string, unknown>;
  if ("d" in record) throw new Error("Refusing a private key");
  const allowed = new Set(["kty", "crv", "x", "y", "ext", "key_ops"]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error("Invalid public key");
  }
  if (record.kty !== "EC" || record.crv !== "P-256") throw new Error("Invalid public key");
  if (typeof record.x !== "string" || typeof record.y !== "string") throw new Error("Invalid public key");
  if (!/^[A-Za-z0-9_-]{43}$/.test(record.x) || !/^[A-Za-z0-9_-]{43}$/.test(record.y)) {
    throw new Error("Invalid public key");
  }
  return { kty: "EC", crv: "P-256", x: record.x, y: record.y };
}

export function canonicalBytes(jwk: PublicJwk): Uint8Array {
  const x = b64urlDecode(jwk.x);
  const y = b64urlDecode(jwk.y);
  if (x.length !== 32 || y.length !== 32) throw new Error("Invalid public key");
  return concatBytes(x, y);
}

export function clearKeyCache(): void {
  pairCache.clear();
}

export async function generateIdentity(): Promise<{ privateKey: CryptoKey; publicJwk: PublicJwk }> {
  const pair = await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const publicJwk = canonicalPublicJwk(await subtle().exportKey("jwk", pair.publicKey));
  const privateJwk = await subtle().exportKey("jwk", pair.privateKey);
  const privateKey = await subtle().importKey(
    "jwk",
    privateJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  return { privateKey, publicJwk };
}

async function importPublicKey(jwk: PublicJwk): Promise<CryptoKey> {
  const canonical = canonicalPublicJwk(jwk);
  return subtle().importKey("jwk", canonical, { name: "ECDH", namedCurve: "P-256" }, true, []);
}

export async function derivePairwiseKey(
  privateKey: CryptoKey,
  myPublic: PublicJwk,
  theirPublic: PublicJwk,
): Promise<CryptoKey> {
  const mine = canonicalPublicJwk(myPublic);
  const theirs = canonicalPublicJwk(theirPublic);
  const cacheKey = `${mine.x}.${mine.y}|${theirs.x}.${theirs.y}`;
  const cached = pairCache.get(cacheKey);
  if (cached) return cached;
  const theirKey = await importPublicKey(theirs);
  const bits = await subtle().deriveBits({ name: "ECDH", public: theirKey }, privateKey, 256);
  const baseKey = await subtle().importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const left = canonicalBytes(mine);
  const right = canonicalBytes(theirs);
  const [first, second] = compareBytes(left, right) <= 0 ? [left, right] : [right, left];
  const info = concatBytes(utf8("ChatNest-pairwise-v1|"), first, second);
  const aesKey = await subtle().deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: copyBytes(utf8("ChatNest-HKDF-salt-v1")),
      info: copyBytes(info),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  pairCache.set(cacheKey, aesKey);
  return aesKey;
}

export function messageAad(conversationId: string, senderId: string): Uint8Array {
  return utf8(`ChatNest-msg-v1|${conversationId}|${senderId}`);
}

export function wrapAad(conversationId: string, senderId: string, recipientId: string): Uint8Array {
  return utf8(`ChatNest-wrap-v1|${conversationId}|${senderId}|${recipientId}`);
}

export async function encryptBytes(
  key: CryptoKey,
  data: Uint8Array,
  aad: Uint8Array,
): Promise<{ iv: string; ciphertext: string }> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await subtle().encrypt(
    { name: "AES-GCM", iv, additionalData: copyBytes(aad) },
    key,
    copyBytes(data),
  );
  return { iv: b64encode(iv), ciphertext: b64encode(new Uint8Array(ciphertext)) };
}

export async function decryptBytes(
  key: CryptoKey,
  iv: string,
  ciphertext: string,
  aad: Uint8Array,
): Promise<Uint8Array> {
  const ivBytes = b64decode(iv);
  const body = b64decode(ciphertext);
  const plain = await subtle().decrypt(
    { name: "AES-GCM", iv: copyBytes(ivBytes), additionalData: copyBytes(aad) },
    key,
    copyBytes(body),
  );
  return new Uint8Array(plain);
}

export function randomNonce(): string {
  return b64encode(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

export function encodePayload(payload: PlainPayload): Uint8Array {
  return utf8(JSON.stringify(payload));
}

export function decodePayload(bytes: Uint8Array): PlainPayload {
  const value = JSON.parse(textDecoder.decode(bytes)) as Partial<PlainPayload>;
  if (!value || value.v !== 1) throw new Error("Unsupported message version");
  if (typeof value.senderId !== "string" || typeof value.conversationId !== "string" || typeof value.nonce !== "string") {
    throw new Error("Message binding mismatch");
  }
  if (value.nonce.length < 16 || value.nonce.length > 64) throw new Error("Message binding mismatch");
  if (value.type === "text") {
    if (typeof value.text !== "string" || value.text.length > 4000) throw new Error("Invalid message");
    return {
      v: 1,
      type: "text",
      text: value.text,
      senderId: value.senderId,
      conversationId: value.conversationId,
      nonce: value.nonce,
    };
  }
  if (value.type === "image") {
    if (typeof value.data !== "string" || typeof value.mime !== "string" || typeof value.name !== "string") {
      throw new Error("Invalid attachment");
    }
    if (typeof value.caption !== "string" || value.caption.length > 4000) throw new Error("Invalid attachment");
    if (value.name.length > 80 || value.data.length > 2_000_000) throw new Error("Invalid attachment");
    return {
      v: 1,
      type: "image",
      name: value.name,
      mime: value.mime,
      data: value.data,
      caption: value.caption,
      senderId: value.senderId,
      conversationId: value.conversationId,
      nonce: value.nonce,
    };
  }
  if (value.type === "call") {
    const call = value as Partial<CallPayload>;
    if (typeof call.callId !== "string" || !/^[a-f0-9]{32}$/.test(call.callId)) throw new Error("Invalid message");
    if (call.outcome !== "completed" && call.outcome !== "missed") throw new Error("Invalid message");
    if (typeof call.durationSec !== "number" || !Number.isInteger(call.durationSec) || call.durationSec < 0 || call.durationSec > 86_400) {
      throw new Error("Invalid message");
    }
    if (typeof call.text !== "string" || call.text.length === 0 || call.text.length > 80) throw new Error("Invalid message");
    return {
      v: 1,
      type: "call",
      callId: call.callId,
      outcome: call.outcome,
      durationSec: call.durationSec,
      text: call.text,
      senderId: value.senderId,
      conversationId: value.conversationId,
      nonce: value.nonce,
    };
  }
  throw new Error("Invalid message");
}

export async function sealMessage(opts: {
  type: "direct" | "group";
  conversationId: string;
  senderId: string;
  myPrivate: CryptoKey;
  myPublic: PublicJwk;
  members: MemberKey[];
  payload: PlainPayload;
}): Promise<{ ciphertext: string; iv: string; envelopes: Envelope[] | null }> {
  if (opts.payload.senderId !== opts.senderId || opts.payload.conversationId !== opts.conversationId) {
    throw new Error("Message binding mismatch");
  }
  const plaintext = encodePayload(opts.payload);
  const aad = messageAad(opts.conversationId, opts.senderId);
  if (opts.type === "direct") {
    const peer = opts.members.find((member) => member.id !== opts.senderId);
    if (!peer || opts.members.length !== 2) throw new Error("Direct chat is missing a member");
    const key = await derivePairwiseKey(opts.myPrivate, opts.myPublic, peer.publicKey);
    const sealed = await encryptBytes(key, plaintext, aad);
    return { ...sealed, envelopes: null };
  }
  if (opts.members.length < 2) throw new Error("Group is missing members");
  const messageKey = await subtle().generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  const sealed = await encryptBytes(messageKey, plaintext, aad);
  const raw = new Uint8Array(await subtle().exportKey("raw", messageKey));
  const envelopes: Envelope[] = [];
  for (const member of opts.members) {
    const theirPublic = member.id === opts.senderId ? opts.myPublic : member.publicKey;
    const wrapKey = await derivePairwiseKey(opts.myPrivate, opts.myPublic, theirPublic);
    const wrapped = await encryptBytes(wrapKey, raw, wrapAad(opts.conversationId, opts.senderId, member.id));
    envelopes.push({ userId: member.id, iv: wrapped.iv, wrappedKey: wrapped.ciphertext });
  }
  return { ciphertext: sealed.ciphertext, iv: sealed.iv, envelopes };
}

export async function openMessage(opts: {
  type: "direct" | "group";
  conversationId: string;
  senderId: string;
  myId: string;
  myPrivate: CryptoKey;
  myPublic: PublicJwk;
  members: MemberKey[];
  iv: string;
  ciphertext: string;
  envelopes: Envelope[] | null;
}): Promise<PlainPayload> {
  const aad = messageAad(opts.conversationId, opts.senderId);
  let plain: Uint8Array;
  if (opts.type === "direct") {
    const peer = opts.members.find((member) => member.id !== opts.myId);
    if (!peer) throw new Error("Direct chat is missing a member");
    const key = await derivePairwiseKey(opts.myPrivate, opts.myPublic, peer.publicKey);
    plain = await decryptBytes(key, opts.iv, opts.ciphertext, aad);
  } else {
    const envelope = opts.envelopes?.find((item) => item.userId === opts.myId);
    if (!envelope) throw new Error("No envelope for this member");
    const sender = opts.members.find((member) => member.id === opts.senderId);
    if (!sender) throw new Error("Unknown sender");
    const senderJwk = opts.senderId === opts.myId ? opts.myPublic : sender.publicKey;
    const wrapKey = await derivePairwiseKey(opts.myPrivate, opts.myPublic, senderJwk);
    const raw = await decryptBytes(
      wrapKey,
      envelope.iv,
      envelope.wrappedKey,
      wrapAad(opts.conversationId, opts.senderId, opts.myId),
    );
    const messageKey = await subtle().importKey("raw", copyBytes(raw), { name: "AES-GCM" }, false, ["decrypt"]);
    plain = await decryptBytes(messageKey, opts.iv, opts.ciphertext, aad);
  }
  const payload = decodePayload(plain);
  if (payload.senderId !== opts.senderId || payload.conversationId !== opts.conversationId) {
    throw new Error("Message binding mismatch");
  }
  return payload;
}

export async function safetyNumber(first: PublicJwk, second: PublicJwk): Promise<string> {
  const left = canonicalBytes(canonicalPublicJwk(first));
  const right = canonicalBytes(canonicalPublicJwk(second));
  const [x, y] = compareBytes(left, right) <= 0 ? [left, right] : [right, left];
  const material = concatBytes(utf8("ChatNest-safety-v1|"), x, y);
  const h1 = new Uint8Array(await subtle().digest("SHA-256", copyBytes(material)));
  const h2 = new Uint8Array(await subtle().digest("SHA-256", copyBytes(concatBytes(h1, material))));
  let numeric = 0n;
  for (const byte of concatBytes(h1, h2)) numeric = (numeric << 8n) + BigInt(byte);
  const digits = (numeric % (10n ** 60n)).toString(10).padStart(60, "0");
  return digits.replace(/(.{5})/g, "$1 ").trim();
}

export async function keyFingerprint(jwk: PublicJwk): Promise<string> {
  const hash = new Uint8Array(
    await subtle().digest("SHA-256", copyBytes(concatBytes(utf8("ChatNest-fp-v1|"), canonicalBytes(jwk)))),
  );
  const hex = [...hash.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return hex.replace(/(.{4})/g, "$1 ").trim().toUpperCase();
}

export function sniffImage(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function imageFileName(name: string): string {
  const base = name.split(/[/\\]/).pop() || "image";
  const cleaned = base.replace(/[^\w.\- ()]+/g, "").slice(0, 80);
  return cleaned || "image";
}
