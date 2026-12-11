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
  receiptsFor,
  touchLastSeen,
  upsertReceipt,
  usingDatabase,
  type DB,
  type MessageRow,
} from "./db.ts";
import { createCallRelay } from "./calls.ts";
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
  const calls = createCallRelay(io, db);

  const isOnline = (userId: string) => (socketsByUser.get(userId)?.size ?? 0) > 0;

  function allowMessage(userId: string): boolean {
    const max = Number(process.env.MSG_RATE_MAX || 12);
    const windowMs = Number(process.env.MSG_RATE_WINDOW_MS || 10_000);
    return takeToken(`msg:${userId}`, Date.now(), Number.isFinite(max) ? max : 12, Number.isFinite(windowMs) ? windowMs : 10_000).ok;
  }

  async function broadcastPresence(userId: string): Promise<void> {
    const online = isOnline(userId);
    const payload = { userId, online, lastSeen: online ? null : Date.now() };
    for (const conversationId of await listConversationIds(db, userId)) {
      io.to(`conv:${conversationId}`).emit("presence", payload);
    }
  }

  async function emitMessage(row: MessageRow, exceptSocketId: string): Promise<void> {
    const receipts: Receipt[] = (await receiptsFor(db, [row.id])).map((receipt) => ({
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
    for (const member of await listMembers(db, row.conversation_id)) {
      const unread = member.id === row.sender_id ? 0 : await countUnread(db, row.conversation_id, member.id);
      io.to(`user:${member.id}`).except(exceptSocketId).emit("message", { message, unread });
    }
  }

  io.use((socket, next) => {
    void (async () => {
      try {
        if (!requestOriginAllowed(socket.handshake.headers)) {
          next(new Error("forbidden"));
          return;
        }
        const sessionId = readCookie(socket.request.headers.cookie, "cn_session");
        if (!sessionId) {
          next(new Error("unauthorized"));
          return;
        }
        const user = await getSessionUser(db, sessionId, Date.now());
        if (!user) {
          next(new Error("unauthorized"));
          return;
        }
        socket.data.userId = user.id;
        next();
      } catch (error) {
        console.error("socket auth failed", error instanceof Error ? error.message : error);
        next(new Error("unauthorized"));
      }
    })();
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

    const ready = usingDatabase(db, async () => {
      for (const conversationId of await listConversationIds(db, userId)) socket.join(`conv:${conversationId}`);
      await touchLastSeen(db, userId, Date.now());
      await broadcastPresence(userId);
    }).catch((error: unknown) => {
      console.error("socket setup failed", error instanceof Error ? error.message : error);
      socket.disconnect(true);
      throw error;
    });

    const afterReady = (fn: () => Promise<void>) => {
      void ready
        .then(() => usingDatabase(db, fn))
        .catch((error: unknown) => {
          console.error("realtime failed", error instanceof Error ? error.message : error);
        });
    };

    socket.on("typing", (payload: { conversationId?: string; active?: boolean }) => {
      afterReady(async () => {
        if (!isId(payload?.conversationId) || !(await isMember(db, payload.conversationId, userId))) return;
        socket.to(`conv:${payload.conversationId}`).emit("typing", {
          conversationId: payload.conversationId,
          userId,
          active: Boolean(payload.active),
        });
      });
    });

    socket.on("send_message", (payload: unknown, ack?: (response: unknown) => void) => {
      const reply = (response: unknown) => {
        if (typeof ack === "function") ack(response);
      };
      afterReady(async () => {
        try {
          if (!allowMessage(userId)) {
            reply({ ok: false, error: "Too many messages. Try again shortly." });
            return;
          }
          if (!payload || typeof payload !== "object") throw new HttpError(400, "Invalid message");
          const conversationId = (payload as { conversationId?: unknown }).conversationId;
          if (!isId(conversationId) || !(await isMember(db, conversationId, userId))) throw new HttpError(404, "Chat not found");
          const conversation = await getConversation(db, conversationId);
          if (!conversation) throw new HttpError(404, "Chat not found");
          const members = await listMembers(db, conversationId);
          const sealed = parseCipherBody(
            payload,
            conversation.type,
            members.map((member) => member.id),
          );
          const row = await insertMessage(db, {
            id: newId(),
            conversationId,
            senderId: userId,
            ciphertext: sealed.ciphertext,
            iv: sealed.iv,
            envelopes: sealed.envelopes,
            createdAt: Date.now(),
          });
          await emitMessage(row, socket.id);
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
    });

    const onReceipt = (status: "delivered" | "read") => (payload: { conversationId?: string; messageIds?: unknown }) => {
      afterReady(async () => {
        if (!isId(payload?.conversationId) || !(await isMember(db, payload.conversationId, userId))) return;
        const ids = Array.isArray(payload.messageIds) ? payload.messageIds.slice(0, 200) : [];
        for (const messageId of ids) {
          if (!isId(messageId)) continue;
          const message = await getMessage(db, messageId);
          if (!message || message.conversation_id !== payload.conversationId || message.sender_id === userId) continue;
          const changed = await upsertReceipt(db, messageId, userId, status, Date.now());
          if (!changed) continue;
          io.to(`user:${message.sender_id}`).emit("receipt", {
            conversationId: message.conversation_id,
            messageId,
            userId,
            status,
          });
        }
      });
    };

    socket.on("delivered", onReceipt("delivered"));
    socket.on("read", onReceipt("read"));

    socket.on("call:offer", (payload: unknown, ack?: unknown) => {
      afterReady(async () => {
        calls.onOffer(socket, userId, payload, ack);
      });
    });
    socket.on("call:answer", (payload: unknown, ack?: unknown) => {
      afterReady(async () => {
        calls.onAnswer(socket, userId, payload, ack);
      });
    });
    socket.on("call:ice", (payload: unknown) => {
      afterReady(async () => {
        calls.onIce(socket, userId, payload);
      });
    });
    socket.on("call:hangup", (payload: unknown, ack?: unknown) => {
      afterReady(async () => {
        calls.onHangup(socket, userId, payload, ack);
      });
    });
    socket.on("call:decline", (payload: unknown, ack?: unknown) => {
      afterReady(async () => {
        calls.onDecline(socket, userId, payload, ack);
      });
    });

    socket.on("disconnect", () => {
      calls.onDisconnect(socket.id);
      const current = socketsByUser.get(userId);
      current?.delete(socket.id);
      if (current && current.size === 0) socketsByUser.delete(userId);
      const now = Date.now();
      void usingDatabase(db, async () => {
        await touchLastSeen(db, userId, now);
        await broadcastPresence(userId);
      }).catch((error: unknown) => {
        console.error("presence update failed", error instanceof Error ? error.message : error);
      });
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
      return (async () => {
        for (const conversationId of await listConversationIds(db, userId)) {
          io.to(`conv:${conversationId}`).emit("identity:changed", { userId, conversationId });
        }
      })();
    },
    avatarChanged(userId, avatarUpdatedAt) {
      return (async () => {
        const payload = { userId, avatarUpdatedAt };
        const recipients = new Set<string>([userId]);
        for (const conversationId of await listConversationIds(db, userId)) {
          for (const member of await listMembers(db, conversationId)) recipients.add(member.id);
        }
        for (const recipient of recipients) io.to(`user:${recipient}`).emit("avatar", payload);
      })();
    },
  };
}
