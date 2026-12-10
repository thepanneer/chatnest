import type { Server } from "socket.io";
import type { Receipt, WireMessage } from "../../shared/types.ts";
import {
  countUnread,
  getConversation,
  getMessage,
  getSessionUser,
  insertMessage,
  isMember,
  listConversationIds,
  listMembers,
  nextSeq,
  receiptsFor,
  touchLastSeen,
  upsertReceipt,
  type DB,
  type MessageRow,
} from "./db.ts";
import { HttpError, isId, newId, parseCipherBody, requestOriginAllowed, takeToken } from "./security.ts";
import type { RealtimeHooks } from "./routes.ts";

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim();
    if (key === name) return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return null;
}

export function attachRealtime(io: Server, db: DB): RealtimeHooks {
  const socketsByUser = new Map<string, Set<string>>();

  const isOnline = (userId: string) => (socketsByUser.get(userId)?.size ?? 0) > 0;

  function allowMessage(userId: string): boolean {
    const max = Number(process.env.MSG_RATE_MAX || 12);
    const windowMs = Number(process.env.MSG_RATE_WINDOW_MS || 10_000);
    return takeToken(`msg:${userId}`, Date.now(), Number.isFinite(max) ? max : 12, Number.isFinite(windowMs) ? windowMs : 10_000).ok;
  }

  function broadcastPresence(userId: string): void {
    const online = isOnline(userId);
    const payload = { userId, online, lastSeen: online ? null : Date.now() };
    for (const conversationId of listConversationIds(db, userId)) {
      io.to(`conv:${conversationId}`).emit("presence", payload);
    }
  }

  function emitMessage(row: MessageRow, exceptSocketId: string): void {
    const receipts: Receipt[] = receiptsFor(db, [row.id]).map((receipt) => ({
      userId: receipt.user_id,
      status: receipt.status,
    }));
    const message: WireMessage = {
      id: row.id,
      conversationId: row.conversation_id,
      senderId: row.sender_id,
      seq: row.seq,
      ciphertext: row.ciphertext,
      iv: row.iv,
      envelopes: row.envelopes ? (JSON.parse(row.envelopes) as WireMessage["envelopes"]) : null,
      createdAt: row.created_at,
      receipts,
    };
    for (const member of listMembers(db, row.conversation_id)) {
      const unread = member.id === row.sender_id ? 0 : countUnread(db, row.conversation_id, member.id);
      io.to(`user:${member.id}`).except(exceptSocketId).emit("message", { message, unread });
    }
  }

  io.use((socket, next) => {
    if (!requestOriginAllowed(socket.handshake.headers)) {
      next(new Error("forbidden"));
      return;
    }
    const sessionId = readCookie(socket.request.headers.cookie, "cn_session");
    if (!sessionId) {
      next(new Error("unauthorized"));
      return;
    }
    const user = getSessionUser(db, sessionId, Date.now());
    if (!user) {
      next(new Error("unauthorized"));
      return;
    }
    socket.data.userId = user.id;
    next();
  });

  io.on("connection", (socket) => {
    const userId = socket.data.userId as string;
    if (!userId) {
      socket.disconnect(true);
      return;
    }
    const set = socketsByUser.get(userId) ?? new Set<string>();
    set.add(socket.id);
    socketsByUser.set(userId, set);
    socket.join(`user:${userId}`);
    for (const conversationId of listConversationIds(db, userId)) socket.join(`conv:${conversationId}`);
    touchLastSeen(db, userId, Date.now());
    broadcastPresence(userId);

    socket.on("typing", (payload: { conversationId?: string; active?: boolean }) => {
      if (!isId(payload?.conversationId) || !isMember(db, payload.conversationId, userId)) return;
      socket.to(`conv:${payload.conversationId}`).emit("typing", {
        conversationId: payload.conversationId,
        userId,
        active: Boolean(payload.active),
      });
    });

    socket.on("send_message", (payload: unknown, ack?: (response: unknown) => void) => {
      const reply = (response: unknown) => {
        if (typeof ack === "function") ack(response);
      };
      try {
        if (!allowMessage(userId)) {
          reply({ ok: false, error: "Too many messages. Try again shortly." });
          return;
        }
        if (!payload || typeof payload !== "object") throw new HttpError(400, "Invalid message");
        const conversationId = (payload as { conversationId?: unknown }).conversationId;
        if (!isId(conversationId) || !isMember(db, conversationId, userId)) throw new HttpError(404, "Chat not found");
        const conversation = getConversation(db, conversationId);
        if (!conversation) throw new HttpError(404, "Chat not found");
        const members = listMembers(db, conversationId);
        const sealed = parseCipherBody(payload, conversation.type, members.map((member) => member.id));
        const row = insertMessage(db, {
          id: newId(),
          conversationId,
          senderId: userId,
          seq: nextSeq(db),
          ciphertext: sealed.ciphertext,
          iv: sealed.iv,
          envelopes: sealed.envelopes,
          createdAt: Date.now(),
        });
        emitMessage(row, socket.id);
        reply({
          ok: true,
          message: {
            id: row.id,
            conversationId: row.conversation_id,
            senderId: row.sender_id,
            seq: row.seq,
            createdAt: row.created_at,
            receipts: [] as Receipt[],
          },
        });
      } catch (error) {
        if (error instanceof HttpError) {
          reply({ ok: false, error: error.message });
          return;
        }
        console.error("send_message failed", error instanceof Error ? error.message : error);
        reply({ ok: false, error: "Could not send" });
      }
    });

    const onReceipt = (status: "delivered" | "read") => (payload: { conversationId?: string; messageIds?: unknown }) => {
      if (!isId(payload?.conversationId) || !isMember(db, payload.conversationId, userId)) return;
      const ids = Array.isArray(payload.messageIds) ? payload.messageIds.slice(0, 200) : [];
      for (const messageId of ids) {
        if (!isId(messageId)) continue;
        const message = getMessage(db, messageId);
        if (!message || message.conversation_id !== payload.conversationId || message.sender_id === userId) continue;
        const changed = upsertReceipt(db, messageId, userId, status, Date.now());
        if (!changed) continue;
        io.to(`user:${message.sender_id}`).emit("receipt", {
          conversationId: message.conversation_id,
          messageId,
          userId,
          status,
        });
      }
    };

    socket.on("delivered", onReceipt("delivered"));
    socket.on("read", onReceipt("read"));

    socket.on("disconnect", () => {
      const current = socketsByUser.get(userId);
      current?.delete(socket.id);
      if (current && current.size === 0) socketsByUser.delete(userId);
      const now = Date.now();
      touchLastSeen(db, userId, now);
      broadcastPresence(userId);
    });
  });

  return {
    isOnline,
    conversationReady(conversationId, memberIds) {
      for (const memberId of memberIds) {
        io.in(`user:${memberId}`).socketsJoin(`conv:${conversationId}`);
        io.to(`user:${memberId}`).emit("conversation:changed", { conversationId });
      }
    },
    identityChanged(userId) {
      for (const conversationId of listConversationIds(db, userId)) {
        io.to(`conv:${conversationId}`).emit("identity:changed", { userId, conversationId });
      }
    },
  };
}
