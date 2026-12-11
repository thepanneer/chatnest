import assert from "node:assert/strict";
import test from "node:test";
import {
  b64decode,
  b64encode,
  canonicalPublicJwk,
  clearKeyCache,
  derivePairwiseKey,
  decodePayload,
  decryptBytes,
  encodePayload,
  encryptBytes,
  generateIdentity,
  keyFingerprint,
  messageAad,
  openMessage,
  randomNonce,
  safetyNumber,
  sealMessage,
  sniffImage,
  type MemberKey,
  type PlainPayload,
} from "../shared/crypto.ts";

const aliceId = "a".repeat(32);
const bobId = "b".repeat(32);
const carolId = "c".repeat(32);
const conversationId = "d".repeat(32);

function textPayload(senderId: string, text: string, conv = conversationId): PlainPayload {
  return { v: 1, type: "text", text, senderId, conversationId: conv, nonce: randomNonce() };
}

// Editing the base64 characters can decode to the same bytes when the text ends in padding such as "A=".
function tamperCiphertext(ciphertext: string): string {
  const bytes = b64decode(ciphertext);
  if (bytes.length < 2) throw new Error("ciphertext too short to tamper");
  const index = Math.floor(bytes.length / 2);
  bytes[index] ^= 0x01;
  return b64encode(bytes);
}

test("identity keys stay on the device and both sides share one AES key", async () => {
  clearKeyCache();
  const alice = await generateIdentity();
  const bob = await generateIdentity();
  await assert.rejects(() => crypto.subtle.exportKey("jwk", alice.privateKey));
  assert.equal("d" in alice.publicJwk, false);
  const fromAlice = await derivePairwiseKey(alice.privateKey, alice.publicJwk, bob.publicJwk);
  const fromBob = await derivePairwiseKey(bob.privateKey, bob.publicJwk, alice.publicJwk);
  const aad = messageAad(conversationId, aliceId);
  const sealed = await encryptBytes(fromAlice, encodePayload(textPayload(aliceId, "shared-secret")), aad);
  const opened = decodePayload(await decryptBytes(fromBob, sealed.iv, sealed.ciphertext, aad));
  assert.equal(opened.type === "text" && opened.text, "shared-secret");
  const again = await encryptBytes(fromAlice, encodePayload(textPayload(aliceId, "shared-secret")), aad);
  assert.notEqual(sealed.ciphertext, again.ciphertext);
});

test("direct messages round-trip, reject tampering, and bind sender and chat", async () => {
  clearKeyCache();
  const alice = await generateIdentity();
  const bob = await generateIdentity();
  const carol = await generateIdentity();
  const members: MemberKey[] = [
    { id: aliceId, publicKey: alice.publicJwk },
    { id: bobId, publicKey: bob.publicJwk },
  ];
  const payload = textPayload(aliceId, "pinecone-secret-9f3a");
  const sealed = await sealMessage({
    type: "direct",
    conversationId,
    senderId: aliceId,
    myPrivate: alice.privateKey,
    myPublic: alice.publicJwk,
    members,
    payload,
  });
  assert.equal(sealed.envelopes, null);
  const opened = await openMessage({
    type: "direct",
    conversationId,
    senderId: aliceId,
    myId: bobId,
    myPrivate: bob.privateKey,
    myPublic: bob.publicJwk,
    members,
    iv: sealed.iv,
    ciphertext: sealed.ciphertext,
    envelopes: null,
  });
  assert.equal(opened.type === "text" && opened.text, "pinecone-secret-9f3a");

  const tampered = tamperCiphertext(sealed.ciphertext);
  assert.notEqual(tampered, sealed.ciphertext);
  await assert.rejects(() =>
    openMessage({
      type: "direct",
      conversationId,
      senderId: aliceId,
      myId: bobId,
      myPrivate: bob.privateKey,
      myPublic: bob.publicJwk,
      members,
      iv: sealed.iv,
      ciphertext: tampered,
      envelopes: null,
    }),
  );

  await assert.rejects(
    () =>
      openMessage({
        type: "direct",
        conversationId,
        senderId: carolId,
        myId: bobId,
        myPrivate: bob.privateKey,
        myPublic: bob.publicJwk,
        members,
        iv: sealed.iv,
        ciphertext: sealed.ciphertext,
        envelopes: null,
      }),
    /operation|decrypt|binding/i,
  );

  const mismatched = encodePayload(textPayload(bobId, "forged"));
  const key = await derivePairwiseKey(alice.privateKey, alice.publicJwk, bob.publicJwk);
  const forged = await encryptBytes(key, mismatched, messageAad(conversationId, aliceId));
  await assert.rejects(
    () =>
      openMessage({
        type: "direct",
        conversationId,
        senderId: aliceId,
        myId: bobId,
        myPrivate: bob.privateKey,
        myPublic: bob.publicJwk,
        members,
        iv: forged.iv,
        ciphertext: forged.ciphertext,
        envelopes: null,
      }),
    /binding/,
  );

  await assert.rejects(() =>
    openMessage({
      type: "direct",
      conversationId,
      senderId: aliceId,
      myId: carolId,
      myPrivate: carol.privateKey,
      myPublic: carol.publicJwk,
      members: [
        { id: aliceId, publicKey: alice.publicJwk },
        { id: carolId, publicKey: carol.publicJwk },
      ],
      iv: sealed.iv,
      ciphertext: sealed.ciphertext,
      envelopes: null,
    }),
  );
});

test("group messages wrap a fresh key for every member, including the sender", async () => {
  clearKeyCache();
  const alice = await generateIdentity();
  const bob = await generateIdentity();
  const carol = await generateIdentity();
  const people = [
    { id: aliceId, identity: alice },
    { id: bobId, identity: bob },
    { id: carolId, identity: carol },
  ];
  const members: MemberKey[] = people.map((person) => ({ id: person.id, publicKey: person.identity.publicJwk }));
  const payload = textPayload(aliceId, "hello nest");
  const sealed = await sealMessage({
    type: "group",
    conversationId,
    senderId: aliceId,
    myPrivate: alice.privateKey,
    myPublic: alice.publicJwk,
    members,
    payload,
  });
  assert.ok(sealed.envelopes);
  assert.deepEqual(sealed.envelopes.map((item) => item.userId).sort(), [aliceId, bobId, carolId].sort());
  const firstCipher = sealed.ciphertext;
  const second = await sealMessage({
    type: "group",
    conversationId,
    senderId: aliceId,
    myPrivate: alice.privateKey,
    myPublic: alice.publicJwk,
    members,
    payload: textPayload(aliceId, "hello nest"),
  });
  assert.notEqual(firstCipher, second.ciphertext);
  assert.notEqual(sealed.envelopes[0].wrappedKey, second.envelopes?.[0].wrappedKey);

  for (const person of people) {
    const opened = await openMessage({
      type: "group",
      conversationId,
      senderId: aliceId,
      myId: person.id,
      myPrivate: person.identity.privateKey,
      myPublic: person.identity.publicJwk,
      members,
      iv: sealed.iv,
      ciphertext: sealed.ciphertext,
      envelopes: sealed.envelopes,
    });
    assert.equal(opened.type === "text" && opened.text, "hello nest");
  }

  const swapped = sealed.envelopes.map((envelope) => {
    if (envelope.userId !== bobId) return envelope;
    const carolEnvelope = sealed.envelopes?.find((item) => item.userId === carolId);
    return { ...envelope, iv: carolEnvelope!.iv, wrappedKey: carolEnvelope!.wrappedKey };
  });
  await assert.rejects(() =>
    openMessage({
      type: "group",
      conversationId,
      senderId: aliceId,
      myId: bobId,
      myPrivate: bob.privateKey,
      myPublic: bob.publicJwk,
      members,
      iv: sealed.iv,
      ciphertext: sealed.ciphertext,
      envelopes: swapped,
    }),
  );
  await assert.rejects(
    () =>
      openMessage({
        type: "group",
        conversationId,
        senderId: aliceId,
        myId: "e".repeat(32),
        myPrivate: bob.privateKey,
        myPublic: bob.publicJwk,
        members,
        iv: sealed.iv,
        ciphertext: sealed.ciphertext,
        envelopes: sealed.envelopes,
      }),
    /envelope/,
  );
});

test("safety numbers are stable, order-independent, and key fingerprints group cleanly", async () => {
  clearKeyCache();
  const alice = await generateIdentity();
  const bob = await generateIdentity();
  const carol = await generateIdentity();
  const forward = await safetyNumber(alice.publicJwk, bob.publicJwk);
  const backward = await safetyNumber(bob.publicJwk, alice.publicJwk);
  assert.equal(forward, backward);
  assert.match(forward, /^(?:\d{5} ){11}\d{5}$/);
  assert.notEqual(forward, await safetyNumber(alice.publicJwk, carol.publicJwk));
  const print = await keyFingerprint(alice.publicJwk);
  assert.equal(print, await keyFingerprint(alice.publicJwk));
  assert.match(print, /^(?:[0-9A-F]{4} ){7}[0-9A-F]{4}$/);
  assert.throws(() => canonicalPublicJwk({ ...alice.publicJwk, d: "abcd" }), /private/);
});

test("call logs round-trip inside the same encrypted envelope as text", async () => {
  clearKeyCache();
  const alice = await generateIdentity();
  const bob = await generateIdentity();
  const members: MemberKey[] = [
    { id: aliceId, publicKey: alice.publicJwk },
    { id: bobId, publicKey: bob.publicJwk },
  ];
  const payload: PlainPayload = {
    v: 1,
    type: "call",
    callId: "a".repeat(32),
    outcome: "completed",
    durationSec: 133,
    text: "Voice call, 2:13",
    senderId: aliceId,
    conversationId,
    nonce: randomNonce(),
  };
  const sealed = await sealMessage({
    type: "direct",
    conversationId,
    senderId: aliceId,
    myPrivate: alice.privateKey,
    myPublic: alice.publicJwk,
    members,
    payload,
  });
  const opened = await openMessage({
    type: "direct",
    conversationId,
    senderId: aliceId,
    myId: bobId,
    myPrivate: bob.privateKey,
    myPublic: bob.publicJwk,
    members,
    iv: sealed.iv,
    ciphertext: sealed.ciphertext,
    envelopes: sealed.envelopes,
  });
  assert.equal(opened.type === "call" && opened.text, "Voice call, 2:13");
  assert.equal(JSON.stringify(sealed).includes("Voice call"), false);
});

test("image bytes are recognized only for the formats the client will render", () => {
  assert.equal(sniffImage(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png");
  assert.equal(sniffImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xdb])), "image/jpeg");
  assert.equal(sniffImage(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), "image/gif");
  assert.equal(sniffImage(Uint8Array.from([0x3c, 0x73, 0x76, 0x67])), null);
});
