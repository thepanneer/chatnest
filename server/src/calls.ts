import type { Server, Socket } from "socket.io";
import { getConversation, isMember, listMembers, type DB } from "./db.ts";
import { isId, newId } from "./security.ts";

export type IceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

const DEFAULT_ICE: IceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

const MAX_SDP = 32_000;
const MAX_ICE = 80;

export type CallEndReason = "hangup" | "decline" | "timeout" | "disconnect";

type LiveCall = {
  id: string;
  conversationId: string;
  callerId: string;
  calleeId: string;
  callerSocketId: string;
  calleeSocketId: string | null;
  state: "ringing" | "active";
  answeredAt: number | null;
  iceCount: number;
  timer: ReturnType<typeof setTimeout>;
};

type Sdp = { type: "offer" | "answer"; sdp: string };

/**
 * ICE servers for the browser. ICE_SERVERS is a JSON array of RTCIceServer
 * objects. Invalid values fall back to public STUN. Add a TURN entry when
 * callers are behind networks that block direct UDP.
 */
export function iceServersFromEnv(raw = process.env.ICE_SERVERS): IceServer[] {
  if (!raw?.trim()) return DEFAULT_ICE.map((server) => ({ ...server }));
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 8) return DEFAULT_ICE.map((server) => ({ ...server }));
    const servers: IceServer[] = [];
    for (const item of parsed) {
      const server = readIceServer(item);
      if (!server) return DEFAULT_ICE.map((server) => ({ ...server }));
      servers.push(server);
    }
    return servers;
  } catch {
    return DEFAULT_ICE.map((server) => ({ ...server }));
  }
}

function readIceServer(item: unknown): IceServer | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Record<string, unknown>;
  const urlOk = (value: string) => /^(stun|stuns|turn|turns):[^\s]{3,200}$/.test(value);
  let urls: string | string[];
  if (typeof record.urls === "string") {
    if (!urlOk(record.urls)) return null;
    urls = record.urls;
  } else if (Array.isArray(record.urls) && record.urls.length > 0 && record.urls.length <= 4 && record.urls.every((value) => typeof value === "string" && urlOk(value))) {
    urls = record.urls as string[];
  } else {
    return null;
  }
  const server: IceServer = { urls };
  if (record.username != null) {
    if (typeof record.username !== "string" || record.username.length > 256) return null;
    server.username = record.username;
  }
  if (record.credential != null) {
    if (typeof record.credential !== "string" || record.credential.length > 512) return null;
    server.credential = record.credential;
  }
  return server;
}

export function ringTimeoutMs(): number {
  const raw = Number(process.env.CALL_RING_MS || 30_000);
  const fallback = 30_000;
  if (!Number.isFinite(raw)) return fallback;
  const min = process.env.NODE_ENV === "test" ? 200 : 5_000;
  return Math.min(Math.max(Math.floor(raw), min), 120_000);
}

function readSdp(value: unknown, expected: "offer" | "answer"): Sdp | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.type !== expected || typeof record.sdp !== "string") return null;
  const sdp = record.sdp;
  if (sdp.length < 10 || sdp.length > MAX_SDP || sdp.includes("\u0000")) return null;
  if (!sdp.includes("m=audio")) return null;
  if (/^m=video /m.test(sdp)) return null;
  return { type: expected, sdp };
}

function readCandidate(value: unknown): Record<string, unknown> | null | "bad" {
  if (value == null) return null;
  if (typeof value !== "object") return "bad";
  const record = value as Record<string, unknown>;
  if (typeof record.candidate !== "string" || record.candidate.length > 2000) return "bad";
  const candidate: Record<string, unknown> = { candidate: record.candidate };
  if (record.sdpMid != null) {
    if (typeof record.sdpMid !== "string" || record.sdpMid.length > 32) return "bad";
    candidate.sdpMid = record.sdpMid;
  }
  if (record.sdpMLineIndex != null) {
    if (typeof record.sdpMLineIndex !== "number" || !Number.isInteger(record.sdpMLineIndex) || record.sdpMLineIndex < 0 || record.sdpMLineIndex > 64) {
      return "bad";
    }
    candidate.sdpMLineIndex = record.sdpMLineIndex;
  }
  if (record.usernameFragment != null) {
    if (typeof record.usernameFragment !== "string" || record.usernameFragment.length > 256) return "bad";
    candidate.usernameFragment = record.usernameFragment;
  }
  return candidate;
}

function reply(ack: unknown, body: unknown): void {
  if (typeof ack === "function") (ack as (value: unknown) => void)(body);
}

/**
 * Relays WebRTC signaling for one direct conversation. The authenticated socket
 * user is the only sender id that is ever forwarded. Client-supplied user ids
 * are ignored. Group conversations are rejected.
 */
export function createCallRelay(io: Server, db: DB) {
  const calls = new Map<string, LiveCall>();
  const byUser = new Map<string, string>();
  const byConversation = new Map<string, string>();
  let chain: Promise<void> = Promise.resolve();

  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function end(call: LiveCall, reason: CallEndReason, goneSocketId?: string): void {
    if (!calls.has(call.id)) return;
    clearTimeout(call.timer);
    calls.delete(call.id);
    if (byUser.get(call.callerId) === call.id) byUser.delete(call.callerId);
    if (byUser.get(call.calleeId) === call.id) byUser.delete(call.calleeId);
    if (byConversation.get(call.conversationId) === call.id) byConversation.delete(call.conversationId);
    const durationSec = call.answeredAt ? Math.max(0, Math.round((Date.now() - call.answeredAt) / 1000)) : 0;
    const outcome = call.state === "active" ? "completed" : "missed";
    const event = {
      conversationId: call.conversationId,
      callId: call.id,
      reason,
      outcome,
      durationSec: outcome === "completed" ? durationSec : 0,
    };
    io.to(`user:${call.callerId}`).emit("call:hangup", event);
    io.to(`user:${call.calleeId}`).emit("call:hangup", event);
    const callerSocket = io.sockets.sockets.get(call.callerSocketId);
    const calleeSocket = call.calleeSocketId ? io.sockets.sockets.get(call.calleeSocketId) : undefined;
    let writer = callerSocket ?? calleeSocket;
    if (reason === "disconnect" && goneSocketId === call.callerSocketId) writer = calleeSocket ?? callerSocket;
    writer?.emit("call:record", {
      conversationId: event.conversationId,
      callId: event.callId,
      outcome: event.outcome,
      durationSec: event.durationSec,
    });
  }

  async function directPeer(conversationId: string, userId: string): Promise<{ peerId: string } | { error: string }> {
    if (!isId(conversationId)) return { error: "Chat not found" };
    const conversation = await getConversation(db, conversationId);
    if (!conversation || !(await isMember(db, conversationId, userId))) return { error: "Chat not found" };
    if (conversation.type !== "direct") return { error: "Voice calls are only available in direct chats" };
    const members = await listMembers(db, conversationId);
    const peer = members.find((member) => member.id !== userId);
    if (!peer || members.length !== 2) return { error: "Chat not found" };
    return { peerId: peer.id };
  }

  return {
    onOffer(socket: Socket, userId: string, payload: unknown, ack?: unknown) {
      void exclusive(async () => {
        try {
          const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
          const conversationId = typeof record.conversationId === "string" ? record.conversationId : "";
          const peer = await directPeer(conversationId, userId);
          if ("error" in peer) {
            reply(ack, { ok: false, error: peer.error });
            return;
          }
          const sdp = readSdp(record.sdp, "offer");
          if (!sdp) {
            reply(ack, { ok: false, error: "Invalid call" });
            return;
          }
          if (byUser.has(userId)) {
            reply(ack, { ok: false, error: "busy", scope: "self" });
            return;
          }
          if (byUser.has(peer.peerId)) {
            socket.emit("call:busy", { conversationId });
            reply(ack, { ok: false, error: "busy", scope: "peer" });
            return;
          }
          if (!socket.connected) {
            reply(ack, { ok: false, error: "Invalid call" });
            return;
          }
          const callId = newId();
          const timer = setTimeout(() => {
            void exclusive(async () => {
              const current = calls.get(callId);
              if (!current || current.state !== "ringing") return;
              end(current, "timeout");
            });
          }, ringTimeoutMs());
          const unref = timer as { unref?: () => void };
          unref.unref?.();
          const call: LiveCall = {
            id: callId,
            conversationId,
            callerId: userId,
            calleeId: peer.peerId,
            callerSocketId: socket.id,
            calleeSocketId: null,
            state: "ringing",
            answeredAt: null,
            iceCount: 0,
            timer,
          };
          calls.set(call.id, call);
          byUser.set(userId, call.id);
          byUser.set(peer.peerId, call.id);
          byConversation.set(conversationId, call.id);
          io.to(`user:${peer.peerId}`).emit("call:offer", {
            conversationId,
            callId: call.id,
            sdp,
            peerId: userId,
          });
          reply(ack, { ok: true, callId: call.id, peerId: peer.peerId });
        } catch (error) {
          console.error("call offer failed", error instanceof Error ? error.message : error);
          reply(ack, { ok: false, error: "Could not start the call" });
        }
      });
    },

    onAnswer(socket: Socket, userId: string, payload: unknown, ack?: unknown) {
      void exclusive(async () => {
        const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
        const conversationId = typeof record.conversationId === "string" ? record.conversationId : "";
        const call = byConversation.get(conversationId) ? calls.get(byConversation.get(conversationId) as string) : undefined;
        if (!call || call.calleeId !== userId || call.state !== "ringing") {
          reply(ack, { ok: false, error: "No incoming call" });
          return;
        }
        const sdp = readSdp(record.sdp, "answer");
        if (!sdp) {
          reply(ack, { ok: false, error: "Invalid call" });
          return;
        }
        clearTimeout(call.timer);
        call.state = "active";
        call.answeredAt = Date.now();
        call.calleeSocketId = socket.id;
        io.to(`user:${call.callerId}`).emit("call:answer", { conversationId, callId: call.id, sdp });
        socket.to(`user:${userId}`).emit("call:dismiss", { conversationId, callId: call.id });
        reply(ack, { ok: true });
      });
    },

    onIce(socket: Socket, userId: string, payload: unknown) {
      const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const conversationId = typeof record.conversationId === "string" ? record.conversationId : "";
      const callId = byConversation.get(conversationId);
      const call = callId ? calls.get(callId) : undefined;
      if (!call || (call.callerId !== userId && call.calleeId !== userId)) return;
      if (userId === call.callerId && socket.id !== call.callerSocketId) return;
      if (userId === call.calleeId && call.state === "active" && socket.id !== call.calleeSocketId) return;
      if (call.iceCount >= MAX_ICE) return;
      const candidate = readCandidate(record.candidate);
      if (candidate === "bad") return;
      call.iceCount += 1;
      const other = userId === call.callerId ? call.calleeId : call.callerId;
      io.to(`user:${other}`).emit("call:ice", { conversationId, callId: call.id, candidate });
    },

    onHangup(socket: Socket, userId: string, payload: unknown, ack?: unknown) {
      void exclusive(async () => {
        const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
        const conversationId = typeof record.conversationId === "string" ? record.conversationId : "";
        const callId = byConversation.get(conversationId);
        const call = callId ? calls.get(callId) : undefined;
        if (!call || (call.callerId !== userId && call.calleeId !== userId)) {
          reply(ack, { ok: false, error: "No call" });
          return;
        }
        if (userId === call.callerId && socket.id !== call.callerSocketId) {
          reply(ack, { ok: false, error: "No call" });
          return;
        }
        if (userId === call.calleeId && call.calleeSocketId && socket.id !== call.calleeSocketId && call.state === "active") {
          reply(ack, { ok: false, error: "No call" });
          return;
        }
        end(call, "hangup");
        reply(ack, { ok: true });
      });
    },

    onDecline(socket: Socket, userId: string, payload: unknown, ack?: unknown) {
      void exclusive(async () => {
        const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
        const conversationId = typeof record.conversationId === "string" ? record.conversationId : "";
        const callId = byConversation.get(conversationId);
        const call = callId ? calls.get(callId) : undefined;
        if (!call || call.calleeId !== userId || call.state !== "ringing") {
          reply(ack, { ok: false, error: "No incoming call" });
          return;
        }
        void socket;
        end(call, "decline");
        reply(ack, { ok: true });
      });
    },

    onDisconnect(socketId: string) {
      void exclusive(async () => {
        for (const call of [...calls.values()]) {
          if (call.callerSocketId === socketId || call.calleeSocketId === socketId) end(call, "disconnect", socketId);
        }
      });
    },
  };
}
