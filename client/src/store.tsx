import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { io, type Socket } from "socket.io-client";
import {
  b64decode,
  b64encode,
  clearKeyCache,
  generateIdentity,
  imageFileName,
  openMessage,
  randomNonce,
  sealMessage,
  sniffImage,
  type MemberKey,
  type PlainPayload,
  type PublicJwk,
} from "@shared/crypto";
import type { PublicUser, Receipt, WireConversation, WireMessage } from "@shared/types";
import { api, ApiError, ensureCsrf } from "./api";
import { callLogText } from "./format";
import { loadIdentity, loadNonces, saveIdentity, saveNonces } from "./idb";

export type Me = {
  id: string;
  username: string;
  displayName: string;
  publicKey: PublicJwk;
  phone: string | null;
  email: string | null;
};

export type Msg = {
  id: string;
  conversationId: string;
  senderId: string;
  seq: number;
  createdAt: number;
  pending: boolean;
  failed: boolean;
  failedDecrypt: boolean;
  type: "text" | "image" | "call" | "unknown";
  text: string;
  caption: string;
  imageUrl?: string;
  fileName?: string;
  nonce?: string;
  callId?: string;
  receipts: Receipt[];
};

export type Conv = WireConversation & { preview: string };

export type ThemeName = "light" | "dark";

export type State = {
  booting: boolean;
  me: Me | null;
  serverKey: PublicJwk | null;
  keyStatus: "unknown" | "ready" | "missing" | "mismatch";
  conversations: Conv[];
  activeId: string | null;
  mobilePane: "list" | "chat";
  messages: Record<string, Msg[]>;
  hasMore: Record<string, boolean>;
  typing: Record<string, { userId: string; until: number }[]>;
  theme: ThemeName;
  notice: string | null;
  connected: boolean;
  loadingMessages: boolean;
  authError: string | null;
  busy: boolean;
  avatarRev: Record<string, number | null>;
};

type Identity = { privateKey: CryptoKey; publicJwk: PublicJwk };

function readTheme(): ThemeName {
  const current = document.documentElement.dataset.theme;
  if (current === "dark" || current === "light") return current;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function sortConv(a: Conv, b: Conv): number {
  return b.updatedAt - a.updatedAt || (b.lastMessage?.seq ?? 0) - (a.lastMessage?.seq ?? 0);
}

function memberKeys(conv: WireConversation, myPublic: PublicJwk, myId: string): MemberKey[] {
  const keys: MemberKey[] = [];
  for (const member of conv.members) {
    if (member.id === myId) keys.push({ id: myId, publicKey: myPublic });
    else if (member.publicKey) keys.push({ id: member.id, publicKey: member.publicKey });
  }
  return keys;
}

function previewFrom(message: Msg, mine: boolean): string {
  if (message.type === "call") return message.text;
  const prefix = mine ? "You: " : "";
  if (message.failedDecrypt) return `${prefix}Encrypted message`;
  if (message.type === "image") return `${prefix}${message.caption || "Photo"}`;
  return `${prefix}${message.text.replace(/\s+/g, " ").slice(0, 80)}`;
}

function durationFromLabel(text: string): number {
  const long = /^Voice call, (\d+):(\d{2}):(\d{2})$/.exec(text);
  if (long) return Number(long[1]) * 3600 + Number(long[2]) * 60 + Number(long[3]);
  const short = /^Voice call, (\d+):(\d{2})$/.exec(text);
  if (short) return Number(short[1]) * 60 + Number(short[2]);
  return 0;
}

function friendly(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  const message = error instanceof Error ? error.message : "Something went wrong";
  if (/timeout/i.test(message)) return "The message didn't leave this device. Try again.";
  return message.length > 160 ? "Something went wrong" : message;
}

function createChatStore() {
  let identity: Identity | null = null;
  let socket: Socket | null = null;
  let dead = false;
  let started = false;
  let refreshGen = 0;
  const epochs = new Map<string, number>();
  const cleared = new Set<string>();
  const nonceMap = new Map<string, string>();
  const deliveredSent = new Set<string>();
  const readSent = new Set<string>();
  const imageBytes = new Map<string, Uint8Array>();
  const loggedCalls = new Set<string>();
  const typingTimers = new Map<string, number>();
  let noticeTimer = 0;
  let nonceTimer = 0;
  let sendQueue = Promise.resolve();
  let typingOn: string | null = null;
  let stopTypingTimer = 0;
  const listeners = new Set<() => void>();

  let state: State = {
    booting: true,
    me: null,
    serverKey: null,
    keyStatus: "unknown",
    conversations: [],
    activeId: null,
    mobilePane: "list",
    messages: {},
    hasMore: {},
    typing: {},
    theme: readTheme(),
    notice: null,
    connected: false,
    loadingMessages: false,
    authError: null,
    busy: false,
    avatarRev: {},
  };

  const getState = () => state;
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  function emit() {
    for (const listener of listeners) listener();
  }
  function update(patch: (current: State) => State) {
    state = patch(state);
    emit();
  }
  function bump(conversationId: string) {
    epochs.set(conversationId, (epochs.get(conversationId) ?? 0) + 1);
  }
  function notify(text: string | null) {
    update((current) => ({ ...current, notice: text }));
    window.clearTimeout(noticeTimer);
    if (text) noticeTimer = window.setTimeout(() => update((current) => ({ ...current, notice: null })), 4600);
  }
  function rememberNonce(nonce: string, messageId: string, replaceId?: string): "ok" | "duplicate" {
    const previous = nonceMap.get(nonce);
    if (previous && previous !== messageId && previous !== replaceId) return "duplicate";
    nonceMap.set(nonce, messageId);
    if (nonceMap.size > 5000) {
      const extra = nonceMap.size - 5000;
      for (const key of [...nonceMap.keys()].slice(0, extra)) nonceMap.delete(key);
    }
    window.clearTimeout(nonceTimer);
    nonceTimer = window.setTimeout(() => {
      void saveNonces([...nonceMap.entries()]).catch(() => undefined);
    }, 400);
    return "ok";
  }

  function revokeGone(previous: Msg[], next: Msg[]) {
    const keep = new Set(next.map((message) => message.imageUrl).filter(Boolean));
    for (const message of previous) {
      if (message.imageUrl && !keep.has(message.imageUrl)) URL.revokeObjectURL(message.imageUrl);
    }
  }

  function messageFrom(wire: WireMessage, payload: PlainPayload | null): Msg {
    const base: Msg = {
      id: wire.id,
      conversationId: wire.conversationId,
      senderId: wire.senderId,
      seq: wire.seq,
      createdAt: wire.createdAt,
      pending: false,
      failed: false,
      failedDecrypt: !payload,
      type: "unknown",
      text: payload ? "" : "Unable to decrypt this message",
      caption: "",
      nonce: payload?.nonce,
      receipts: wire.receipts,
    };
    if (!payload) return base;
    if (payload.type === "text") return { ...base, type: "text", text: payload.text };
    if (payload.type === "call") {
      return { ...base, type: "call", text: callLogText(payload.outcome, payload.durationSec), callId: payload.callId };
    }
    const bytes = b64decode(payload.data);
    const mime = sniffImage(bytes);
    if (!mime) return { ...base, failedDecrypt: true, text: "This attachment isn't a supported image" };
    const copy = bytes.slice();
    const imageUrl = URL.createObjectURL(new Blob([copy.buffer], { type: mime }));
    return {
      ...base,
      type: "image",
      text: payload.caption,
      caption: payload.caption,
      fileName: imageFileName(payload.name),
      imageUrl,
    };
  }

  async function openWire(conv: WireConversation, message: WireMessage): Promise<PlainPayload> {
    if (!identity || !state.me) throw new Error("Locked");
    return openMessage({
      type: conv.type,
      conversationId: conv.id,
      senderId: message.senderId,
      myId: state.me.id,
      myPrivate: identity.privateKey,
      myPublic: identity.publicJwk,
      members: memberKeys(conv, identity.publicJwk, state.me.id),
      iv: message.iv,
      ciphertext: message.ciphertext,
      envelopes: message.envelopes,
    });
  }

  async function decryptPreview(conversationId: string) {
    const conv = state.conversations.find((item) => item.id === conversationId);
    if (!conv?.lastMessage || !identity || !state.me) return;
    const lastId = conv.lastMessage.id;
    const mine = conv.lastMessage.senderId === state.me.id;
    try {
      const payload = await openWire(conv, conv.lastMessage);
      const text =
        payload.type === "text"
          ? payload.text
          : payload.type === "call"
            ? callLogText(payload.outcome, payload.durationSec)
            : payload.caption || "Photo";
      const preview =
        payload.type === "call" ? text : `${mine ? "You: " : ""}${text.replace(/\s+/g, " ").slice(0, 80)}`;
      if (dead) return;
      update((current) => ({
        ...current,
        conversations: current.conversations.map((item) =>
          item.id === conversationId && item.lastMessage?.id === lastId ? { ...item, preview } : item,
        ),
      }));
    } catch {
      if (dead) return;
      update((current) => ({
        ...current,
        conversations: current.conversations.map((item) =>
          item.id === conversationId && item.lastMessage?.id === lastId ? { ...item, preview: "Encrypted message" } : item,
        ),
      }));
    }
  }

  function ackDelivered(conversationId: string, ids: string[]) {
    const fresh = ids.filter((id) => !deliveredSent.has(id));
    if (!fresh.length || !socket) return;
    for (const id of fresh) deliveredSent.add(id);
    socket.emit("delivered", { conversationId, messageIds: fresh });
  }

  function markIncoming(conversationId: string) {
    const me = state.me;
    if (!me || !socket) return;
    const viewing = state.activeId === conversationId && document.visibilityState === "visible";
    const delivered: string[] = [];
    const read: string[] = [];
    for (const message of state.messages[conversationId] || []) {
      if (message.senderId === me.id || message.pending || message.id.startsWith("local-")) continue;
      const mine = message.receipts.find((receipt) => receipt.userId === me.id);
      if (!mine && !deliveredSent.has(message.id)) delivered.push(message.id);
      if (viewing && mine?.status !== "read" && !readSent.has(message.id)) read.push(message.id);
    }
    ackDelivered(conversationId, delivered);
    if (read.length) {
      for (const id of read) readSent.add(id);
      socket.emit("read", { conversationId, messageIds: read });
    }
    if (viewing) {
      cleared.add(conversationId);
      update((current) => ({
        ...current,
        conversations: current.conversations.map((conv) => (conv.id === conversationId ? { ...conv, unread: 0 } : conv)),
      }));
    }
  }

  function ackListedDeliveries() {
    const me = state.me;
    if (!me) return;
    for (const conv of state.conversations) {
      const last = conv.lastMessage;
      if (!last || last.senderId === me.id) continue;
      if (last.receipts.some((receipt) => receipt.userId === me.id)) continue;
      ackDelivered(conv.id, [last.id]);
    }
  }

  async function refreshConversations() {
    const startedEpochs = new Map(epochs);
    const gen = ++refreshGen;
    const { conversations } = await api<{ conversations: WireConversation[] }>("/api/conversations");
    if (dead || gen !== refreshGen) return;
    update((current) => {
      const previous = new Map(current.conversations.map((conv) => [conv.id, conv]));
      const remoteIds = new Set(conversations.map((conv) => conv.id));
      const merged = conversations.map((remote) => {
        const local = previous.get(remote.id);
        const changed = (epochs.get(remote.id) ?? 0) !== (startedEpochs.get(remote.id) ?? 0);
        const viewing = current.activeId === remote.id && document.visibilityState === "visible";
        const lastMessage = changed ? preferLast(local?.lastMessage, remote.lastMessage) : remote.lastMessage;
        let unread = remote.unread;
        if (viewing || cleared.has(remote.id)) unread = 0;
        else if (changed) unread = Math.max(local?.unread ?? 0, remote.unread);
        const sameLast = local?.lastMessage?.id && local.lastMessage.id === lastMessage?.id;
        return {
          ...remote,
          lastMessage,
          unread,
          updatedAt: Math.max(local?.updatedAt ?? 0, remote.updatedAt),
          preview: sameLast && local?.preview ? local.preview : lastMessage ? "Encrypted message" : "",
        } satisfies Conv;
      });
      for (const local of current.conversations) {
        if (remoteIds.has(local.id)) continue;
        if ((epochs.get(local.id) ?? 0) !== (startedEpochs.get(local.id) ?? 0)) merged.push(local);
      }
        const avatarRev = { ...current.avatarRev };
        for (const remote of conversations) {
          for (const member of remote.members) {
            if (typeof member.avatarUpdatedAt === "number") {
              const currentRev = avatarRev[member.id];
              if (typeof currentRev !== "number" || member.avatarUpdatedAt > currentRev) avatarRev[member.id] = member.avatarUpdatedAt;
            } else if (!(member.id in avatarRev)) avatarRev[member.id] = null;
          }
        }
        return { ...current, conversations: merged.sort(sortConv), avatarRev };
      });
    for (const conv of state.conversations) {
      if (conv.lastMessage && (conv.preview === "Encrypted message" || conv.preview === "")) void decryptPreview(conv.id);
    }
    ackListedDeliveries();
  }

  function preferLast(local?: WireMessage | null, remote?: WireMessage | null): WireMessage | null {
    if (!local) return remote ?? null;
    if (!remote) return local;
    if (local.id !== remote.id) return local.seq >= remote.seq ? local : remote;
    const byUser = new Map<string, Receipt>();
    for (const receipt of remote.receipts) byUser.set(receipt.userId, receipt);
    for (const receipt of local.receipts) {
      const existing = byUser.get(receipt.userId);
      if (!existing || (existing.status !== "read" && receipt.status === "read")) byUser.set(receipt.userId, receipt);
      else if (!existing) byUser.set(receipt.userId, receipt);
    }
    return { ...local, receipts: [...byUser.values()] };
  }

  async function decryptNew(conv: WireConversation, wires: WireMessage[]): Promise<Msg[]> {
    const existing = state.messages[conv.id] || [];
    const known = new Set(existing.map((message) => message.id));
    const knownCalls = new Set(existing.map((message) => message.callId).filter((id): id is string => Boolean(id)));
    const fresh = wires.filter((wire) => !known.has(wire.id));
    const decoded = await Promise.all(
      fresh.map(async (wire) => {
        try {
          return { wire, payload: await openWire(conv, wire) };
        } catch {
          return { wire, payload: null as PlainPayload | null };
        }
      }),
    );
    decoded.sort((a, b) => a.wire.seq - b.wire.seq);
    const messages: Msg[] = [];
    for (const item of decoded) {
      if (item.payload && rememberNonce(item.payload.nonce, item.wire.id) === "duplicate") continue;
      if (item.payload?.type === "call" && knownCalls.has(item.payload.callId)) continue;
      messages.push(messageFrom(item.wire, item.payload));
    }
    return messages;
  }

  function installSocket() {
    if (socket || !state.me || state.keyStatus !== "ready") return;
    const next = io({ path: "/socket.io", withCredentials: true, transports: ["websocket", "polling"] });
    socket = next;
    next.on("connect", () => {
      update((current) => ({ ...current, connected: true }));
      void refreshConversations().catch(() => undefined);
      if (state.activeId) markIncoming(state.activeId);
    });
    next.on("disconnect", () => update((current) => ({ ...current, connected: false })));
    next.on("message", (payload: { message: WireMessage; unread: number }) => {
      void onMessage(payload);
    });
    next.on("receipt", onReceipt);
    next.on("typing", onTyping);
    next.on("presence", onPresence);
    next.on("conversation:changed", () => {
      void refreshConversations().catch(() => undefined);
    });
    next.on("identity:changed", () => {
      clearKeyCache();
      void refreshConversations().catch(() => undefined);
    });
    next.on("avatar", (payload: { userId?: string; avatarUpdatedAt?: number | null }) => {
      if (!payload?.userId) return;
      const avatarUpdatedAt = typeof payload.avatarUpdatedAt === "number" ? payload.avatarUpdatedAt : null;
      const userId = payload.userId;
      update((current) => ({
        ...current,
        avatarRev: { ...current.avatarRev, [userId]: avatarUpdatedAt },
        conversations: current.conversations.map((conv) => ({
          ...conv,
          members: conv.members.map((member) => (member.id === userId ? { ...member, avatarUpdatedAt } : member)),
        })),
      }));
    });
  }

  async function onMessage(payload: { message: WireMessage; unread: number }) {
    const { message } = payload;
    if (!state.conversations.some((conv) => conv.id === message.conversationId)) {
      try {
        await refreshConversations();
      } catch {
        return;
      }
    }
    const conv = state.conversations.find((item) => item.id === message.conversationId);
    const me = state.me;
    if (!conv || !me || !identity) return;
    if ((state.messages[message.conversationId] || []).some((item) => item.id === message.id)) return;
    let msg: Msg;
    try {
      const opened = await openWire(conv, message);
      if (rememberNonce(opened.nonce, message.id) === "duplicate") {
        notify("Blocked a duplicate encrypted message.");
        return;
      }
      msg = messageFrom(message, opened);
    } catch {
      msg = messageFrom(message, null);
    }
    if (dead) return;
    const mine = message.senderId === me.id;
    const viewing = state.activeId === message.conversationId && document.visibilityState === "visible";
    if (!mine && !viewing) cleared.delete(message.conversationId);
    bump(message.conversationId);
    update((current) => {
      const list = current.messages[message.conversationId] || [];
      if (
        list.some(
          (item) =>
            item.id === msg.id ||
            (msg.nonce && item.nonce === msg.nonce && !item.pending) ||
            (msg.callId && item.callId === msg.callId),
        )
      ) {
        return current;
      }
      const pending = list.find((item) => item.pending && item.nonce === msg.nonce);
      const withoutPending = pending ? list.filter((item) => item.id !== pending.id) : list;
      const nextMessages = [...withoutPending, msg].sort((a, b) => a.seq - b.seq);
      revokeGone(list, nextMessages);
      return {
        ...current,
        messages: { ...current.messages, [message.conversationId]: nextMessages },
        conversations: current.conversations
          .map((item) =>
            item.id === message.conversationId
              ? {
                  ...item,
                  lastMessage: message,
                  updatedAt: Math.max(item.updatedAt, message.createdAt),
                  unread: mine || viewing ? 0 : payload.unread,
                  preview: previewFrom(msg, mine),
                }
              : item,
          )
          .sort(sortConv),
      };
    });
    if (!mine) {
      ackDelivered(message.conversationId, [message.id]);
      if (viewing) markIncoming(message.conversationId);
    }
  }

  function onReceipt(payload: { conversationId: string; messageId: string; userId: string; status: "delivered" | "read" }) {
    bump(payload.conversationId);
    update((current) => ({
      ...current,
      messages: {
        ...current.messages,
        [payload.conversationId]: (current.messages[payload.conversationId] || []).map((message) => {
          if (message.id !== payload.messageId) return message;
          const existing = message.receipts.find((receipt) => receipt.userId === payload.userId);
          if (existing?.status === "read") return message;
          const receipts = message.receipts.filter((receipt) => receipt.userId !== payload.userId);
          receipts.push({ userId: payload.userId, status: payload.status });
          return { ...message, receipts };
        }),
      },
      conversations: current.conversations.map((conv) => {
        if (conv.id !== payload.conversationId || conv.lastMessage?.id !== payload.messageId || !conv.lastMessage) return conv;
        const existing = conv.lastMessage.receipts.find((receipt) => receipt.userId === payload.userId);
        if (existing?.status === "read") return conv;
        const receipts = conv.lastMessage.receipts.filter((receipt) => receipt.userId !== payload.userId);
        receipts.push({ userId: payload.userId, status: payload.status });
        return { ...conv, lastMessage: { ...conv.lastMessage, receipts } };
      }),
    }));
  }

  function onTyping(payload: { conversationId: string; userId: string; active: boolean }) {
    if (!payload?.conversationId || payload.userId === state.me?.id) return;
    const key = `${payload.conversationId}:${payload.userId}`;
    window.clearTimeout(typingTimers.get(key));
    update((current) => {
      const list = (current.typing[payload.conversationId] || []).filter((item) => item.userId !== payload.userId);
      const typing = payload.active ? [...list, { userId: payload.userId, until: Date.now() + 3200 }] : list;
      return { ...current, typing: { ...current.typing, [payload.conversationId]: typing } };
    });
    if (payload.active) {
      typingTimers.set(
        key,
        window.setTimeout(() => {
          update((current) => ({
            ...current,
            typing: {
              ...current.typing,
              [payload.conversationId]: (current.typing[payload.conversationId] || []).filter(
                (item) => item.userId !== payload.userId,
              ),
            },
          }));
        }, 3200),
      );
    }
  }

  function onPresence(payload: { userId: string; online: boolean; lastSeen: number | null }) {
    update((current) => ({
      ...current,
      conversations: current.conversations.map((conv) => ({
        ...conv,
        members: conv.members.map((member) =>
          member.id === payload.userId ? { ...member, online: payload.online, lastSeen: payload.lastSeen } : member,
        ),
      })),
    }));
  }

  async function loadThread(conversationId: string, beforeSeq?: number) {
    const query = beforeSeq ? `?limit=100&beforeSeq=${beforeSeq}` : "?limit=100";
    const page = await api<{ messages: WireMessage[]; hasMore: boolean }>(`/api/conversations/${conversationId}/messages${query}`);
    const conv = state.conversations.find((item) => item.id === conversationId);
    if (!conv) return;
    const incoming = await decryptNew(conv, page.messages);
    if (dead) return;
    update((current) => {
      const previous = current.messages[conversationId] || [];
      const map = new Map(previous.map((message) => [message.id, message]));
      for (const message of incoming) if (!map.has(message.id)) map.set(message.id, message);
      const next = [...map.values()].sort((a, b) => a.seq - b.seq);
      return {
        ...current,
        messages: { ...current.messages, [conversationId]: next },
        hasMore: { ...current.hasMore, [conversationId]: page.hasMore },
        loadingMessages: false,
      };
    });
    markIncoming(conversationId);
  }

  async function enter(user: PublicUser, contact?: { phone?: string | null; email?: string | null }) {
    state = { ...state, me: null, serverKey: user.publicKey, keyStatus: "unknown" };
    const phone = contact?.phone ?? null;
    const email = contact?.email ?? null;
    const local = await loadIdentity(user.username);
    if (!local) {
      update((current) => ({
        ...current,
        me: {
          id: user.id,
          username: user.username,
          displayName: user.displayName,
          publicKey: user.publicKey ?? { kty: "EC", crv: "P-256", x: "", y: "" },
          phone,
          email,
        },
        serverKey: user.publicKey,
        keyStatus: "missing",
        avatarRev: { ...current.avatarRev, [user.id]: user.avatarUpdatedAt },
      }));
      return;
    }
    identity = local;
    const mismatch =
      !user.publicKey || user.publicKey.x !== local.publicJwk.x || user.publicKey.y !== local.publicJwk.y;
    const me: Me = {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      publicKey: local.publicJwk,
      phone,
      email,
    };
    if (mismatch) {
      update((current) => ({
        ...current,
        me,
        serverKey: user.publicKey,
        keyStatus: "mismatch",
        avatarRev: { ...current.avatarRev, [user.id]: user.avatarUpdatedAt },
      }));
      return;
    }
    const stored = await loadNonces();
    nonceMap.clear();
    for (const [nonce, id] of stored) nonceMap.set(nonce, id);
    update((current) => ({
      ...current,
      me,
      serverKey: user.publicKey,
      keyStatus: "ready",
      avatarRev: { ...current.avatarRev, [user.id]: user.avatarUpdatedAt },
    }));
    installSocket();
    await refreshConversations();
  }

  function emitAck<T>(event: string, payload: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!socket?.connected) {
        reject(new Error("Reconnecting…"));
        return;
      }
      socket.timeout(10_000).emit(event, payload, (error: Error | null, response: T) => {
        if (error) reject(error);
        else resolve(response);
      });
    });
  }

  async function doSend(conversationId: string, payload: PlainPayload, optimistic: Msg) {
    const me = state.me;
    const conv = state.conversations.find((item) => item.id === conversationId);
    if (!me || !identity || !conv) return;
    if (conv.members.some((member) => member.id !== me.id && !member.publicKey)) {
      notify("Someone in this chat is missing an encryption key.");
      return;
    }
    if (payload.nonce) rememberNonce(payload.nonce, optimistic.id);
    bump(conversationId);
    update((current) => {
      const list = [...(current.messages[conversationId] || []), optimistic].sort((a, b) => a.seq - b.seq);
      return {
        ...current,
        messages: { ...current.messages, [conversationId]: list },
        conversations: current.conversations
          .map((item) =>
            item.id === conversationId
              ? { ...item, preview: previewFrom(optimistic, true), updatedAt: optimistic.createdAt, unread: 0 }
              : item,
          )
          .sort(sortConv),
      };
    });
    try {
      const sealed = await sealMessage({
        type: conv.type,
        conversationId,
        senderId: me.id,
        myPrivate: identity.privateKey,
        myPublic: identity.publicJwk,
        members: memberKeys(conv, identity.publicJwk, me.id),
        payload,
      });
      const ack = await emitAck<{ ok: boolean; error?: string; message?: { id: string; seq: number; createdAt: number } }>(
        "send_message",
        { conversationId, ciphertext: sealed.ciphertext, iv: sealed.iv, envelopes: sealed.envelopes },
      );
      if (!ack.ok || !ack.message) throw new Error(ack.error || "Could not send");
      if (payload.nonce) rememberNonce(payload.nonce, ack.message.id, optimistic.id);
      const bytes = imageBytes.get(optimistic.id);
      if (bytes) {
        imageBytes.delete(optimistic.id);
        imageBytes.set(ack.message.id, bytes);
      }
      bump(conversationId);
      update((current) => {
        const list = current.messages[conversationId] || [];
        const next = list
          .map((message) =>
            message.id === optimistic.id
              ? { ...message, id: ack.message!.id, seq: ack.message!.seq, createdAt: ack.message!.createdAt, pending: false, failed: false }
              : message,
          )
          .filter((message) => message.nonce !== payload.nonce || message.id === ack.message!.id)
          .sort((a, b) => a.seq - b.seq);
        return { ...current, messages: { ...current.messages, [conversationId]: next } };
      });
    } catch (error) {
      update((current) => ({
        ...current,
        messages: {
          ...current.messages,
          [conversationId]: (current.messages[conversationId] || []).map((message) =>
            message.id === optimistic.id ? { ...message, pending: false, failed: true } : message,
          ),
        },
      }));
      notify(friendly(error));
    }
  }

  function enqueue(task: () => Promise<void>) {
    sendQueue = sendQueue.then(task, task);
  }

  const onVisible = () => {
    if (document.visibilityState === "visible" && state.activeId) markIncoming(state.activeId);
  };

  return {
    getState,
    subscribe,
    async init() {
      if (started) return;
      started = true;
      document.addEventListener("visibilitychange", onVisible);
      try {
        await ensureCsrf();
        const session = await api<{ user: PublicUser; phone?: string | null; email?: string | null }>("/api/auth/me");
        await enter(session.user, { phone: session.phone, email: session.email });
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 401) notify(friendly(error));
      } finally {
        if (!dead) update((current) => ({ ...current, booting: false }));
      }
    },
    dispose() {
      dead = true;
      document.removeEventListener("visibilitychange", onVisible);
      socket?.disconnect();
      socket = null;
    },
    dismissNotice() {
      notify(null);
    },
    clearAuth() {
      update((current) => ({ ...current, authError: null }));
    },
    toggleTheme() {
      const theme = state.theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = theme;
      localStorage.setItem("chatnest-theme", theme);
      update((current) => ({ ...current, theme }));
    },
    async register(input: { username: string; displayName: string; password: string }) {
      update((current) => ({ ...current, busy: true, authError: null }));
      try {
        const created = await generateIdentity();
        const session = await api<{ user: PublicUser; phone?: string | null; email?: string | null }>("/api/auth/register", {
          method: "POST",
          body: JSON.stringify({ ...input, publicKey: created.publicJwk }),
        });
        await saveIdentity(session.user.username, created.privateKey, created.publicJwk);
        identity = created;
        clearKeyCache();
        await enter({ ...session.user, publicKey: created.publicJwk }, session);
      } catch (error) {
        update((current) => ({ ...current, authError: friendly(error) }));
      } finally {
        update((current) => ({ ...current, busy: false, booting: false }));
      }
    },
    async login(input: { username: string; password: string }) {
      update((current) => ({ ...current, busy: true, authError: null }));
      try {
        const session = await api<{ user: PublicUser; phone?: string | null; email?: string | null }>("/api/auth/login", {
          method: "POST",
          body: JSON.stringify(input),
        });
        await enter(session.user, session);
      } catch (error) {
        update((current) => ({ ...current, authError: friendly(error) }));
      } finally {
        update((current) => ({ ...current, busy: false }));
      }
    },
    sendOtp(input: { channel: "phone" | "email"; target: string; purpose: "signup" | "login" | "link" }) {
      return api<{ ok: boolean; retryAfterMs: number; demo: boolean; demoCode?: string; alreadyVerified?: boolean }>("/api/auth/otp/send", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    async registerWithOtp(input: { channel: "phone" | "email"; target: string; code: string; username: string; displayName: string }) {
      update((current) => ({ ...current, busy: true, authError: null }));
      try {
        const created = await generateIdentity();
        const session = await api<{ user: PublicUser; phone?: string | null; email?: string | null }>("/api/auth/otp/verify", {
          method: "POST",
          body: JSON.stringify({ ...input, purpose: "signup", publicKey: created.publicJwk }),
        });
        await saveIdentity(session.user.username, created.privateKey, created.publicJwk);
        identity = created;
        clearKeyCache();
        await enter({ ...session.user, publicKey: created.publicJwk }, session);
      } catch (error) {
        update((current) => ({ ...current, authError: friendly(error) }));
        throw error;
      } finally {
        update((current) => ({ ...current, busy: false, booting: false }));
      }
    },
    async loginWithOtp(input: { channel: "phone" | "email"; target: string; code: string }) {
      update((current) => ({ ...current, busy: true, authError: null }));
      try {
        const session = await api<{ user: PublicUser; phone?: string | null; email?: string | null }>("/api/auth/otp/verify", {
          method: "POST",
          body: JSON.stringify({ ...input, purpose: "login" }),
        });
        await enter(session.user, session);
      } catch (error) {
        update((current) => ({ ...current, authError: friendly(error) }));
        throw error;
      } finally {
        update((current) => ({ ...current, busy: false }));
      }
    },
    async linkWithOtp(input: { channel: "phone" | "email"; target: string; code: string }) {
      const session = await api<{ phone: string | null; email: string | null }>("/api/auth/otp/verify", {
        method: "POST",
        body: JSON.stringify({ ...input, purpose: "link" }),
      });
      update((current) => ({
        ...current,
        me: current.me ? { ...current.me, phone: session.phone, email: session.email } : current.me,
      }));
    },
    async logout() {
      try {
        await api("/api/auth/logout", { method: "POST", body: "{}" });
      } catch {
        // The local session is cleared either way.
      }
      socket?.disconnect();
      socket = null;
      identity = null;
      clearKeyCache();
      nonceMap.clear();
      cleared.clear();
      loggedCalls.clear();
      for (const list of Object.values(state.messages)) {
        for (const message of list) if (message.imageUrl) URL.revokeObjectURL(message.imageUrl);
      }
      update((current) => ({
        ...current,
        me: null,
        serverKey: null,
        keyStatus: "unknown",
        conversations: [],
        activeId: null,
        mobilePane: "list",
        messages: {},
        hasMore: {},
        typing: {},
        connected: false,
        authError: null,
        notice: null,
        avatarRev: {},
      }));
    },
    async publishLocalKey() {
      if (!identity || !state.me) return;
      update((current) => ({ ...current, busy: true }));
      try {
        clearKeyCache();
        const { user } = await api<{ user: PublicUser }>("/api/auth/public-key", {
          method: "POST",
          body: JSON.stringify({ publicKey: identity.publicJwk }),
        });
        update((current) => ({
          ...current,
          me: current.me ? { ...current.me, publicKey: identity!.publicJwk } : current.me,
          serverKey: user.publicKey,
          keyStatus: "ready",
        }));
        installSocket();
        await refreshConversations();
        notify("This browser's key is now the published one. Compare safety numbers before you trust the chat.");
      } catch (error) {
        notify(friendly(error));
      } finally {
        update((current) => ({ ...current, busy: false }));
      }
    },
    async generateNewKey() {
      if (!state.me) return;
      update((current) => ({ ...current, busy: true }));
      try {
        const created = await generateIdentity();
        await saveIdentity(state.me.username, created.privateKey, created.publicJwk);
        identity = created;
        clearKeyCache();
        nonceMap.clear();
        await saveNonces([]);
        const { user } = await api<{ user: PublicUser }>("/api/auth/public-key", {
          method: "POST",
          body: JSON.stringify({ publicKey: created.publicJwk }),
        });
        update((current) => ({
          ...current,
          me: current.me ? { ...current.me, publicKey: created.publicJwk } : current.me,
          serverKey: user.publicKey,
          keyStatus: "ready",
          messages: {},
        }));
        installSocket();
        await refreshConversations();
        notify("A new key was created on this device. Older messages can't be read here.");
      } catch (error) {
        notify(friendly(error));
      } finally {
        update((current) => ({ ...current, busy: false }));
      }
    },
    showList() {
      stopTyping();
      update((current) => ({ ...current, mobilePane: "list" }));
    },
    async openConversation(id: string) {
      stopTyping();
      cleared.add(id);
      update((current) => ({
        ...current,
        activeId: id,
        mobilePane: "chat",
        loadingMessages: !(current.messages[id]?.length),
        conversations: current.conversations.map((conv) => (conv.id === id ? { ...conv, unread: 0 } : conv)),
      }));
      try {
        await loadThread(id);
      } catch (error) {
        notify(friendly(error));
        update((current) => ({ ...current, loadingMessages: false }));
      }
    },
    async loadOlder() {
      const id = state.activeId;
      const list = id ? state.messages[id] : undefined;
      if (!id || !list?.length || !state.hasMore[id]) return;
      const oldest = list[0];
      try {
        await loadThread(id, oldest.seq);
      } catch (error) {
        notify(friendly(error));
      }
    },
    sendText(text: string) {
      const conversationId = state.activeId;
      const trimmed = text.trim();
      if (!conversationId || !trimmed || !state.me) return;
      if (trimmed.length > 4000) {
        notify("Messages can be at most 4000 characters.");
        return;
      }
      const nonce = randomNonce();
      const payload: PlainPayload = {
        v: 1,
        type: "text",
        text: trimmed,
        senderId: state.me.id,
        conversationId,
        nonce,
      };
      const optimistic: Msg = {
        id: `local-${nonce.slice(0, 12)}`,
        conversationId,
        senderId: state.me.id,
        seq: Date.now() * 1000,
        createdAt: Date.now(),
        pending: true,
        failed: false,
        failedDecrypt: false,
        type: "text",
        text: trimmed,
        caption: "",
        nonce,
        receipts: [],
      };
      enqueue(() => doSend(conversationId, payload, optimistic));
    },
    sendImage(bytes: Uint8Array, name: string, caption: string) {
      const conversationId = state.activeId;
      if (!conversationId || !state.me) return;
      if (bytes.byteLength > 900_000) {
        notify("Images need to be under 900 KB.");
        return;
      }
      const mime = sniffImage(bytes);
      if (!mime) {
        notify("Use a PNG, JPEG, GIF, or WebP image.");
        return;
      }
      const nonce = randomNonce();
      const safeName = imageFileName(name);
      const cleanCaption = caption.trim().slice(0, 4000);
      const payload: PlainPayload = {
        v: 1,
        type: "image",
        name: safeName,
        mime,
        data: b64encode(bytes),
        caption: cleanCaption,
        senderId: state.me.id,
        conversationId,
        nonce,
      };
      const copy = bytes.slice();
      const localId = `local-${nonce.slice(0, 12)}`;
      imageBytes.set(localId, copy);
      const optimistic: Msg = {
        id: localId,
        conversationId,
        senderId: state.me.id,
        seq: Date.now() * 1000,
        createdAt: Date.now(),
        pending: true,
        failed: false,
        failedDecrypt: false,
        type: "image",
        text: cleanCaption,
        caption: cleanCaption,
        fileName: safeName,
        imageUrl: URL.createObjectURL(new Blob([copy.buffer], { type: mime })),
        nonce,
        receipts: [],
      };
      enqueue(() => doSend(conversationId, payload, optimistic));
    },
    retryMessage(id: string) {
      const conversationId = state.activeId;
      if (!conversationId) return;
      const message = (state.messages[conversationId] || []).find((item) => item.id === id);
      if (!message?.failed) return;
      update((current) => ({
        ...current,
        messages: {
          ...current.messages,
          [conversationId]: (current.messages[conversationId] || []).filter((item) => item.id !== id),
        },
      }));
      if (message.type === "image") {
        const bytes = imageBytes.get(id);
        imageBytes.delete(id);
        if (bytes) this.sendImage(bytes, message.fileName || "image", message.caption);
      } else if (message.type === "call" && message.callId) {
        loggedCalls.delete(message.callId);
        const outcome = message.text.startsWith("Voice call") ? "completed" : "missed";
        this.sendCallLog(conversationId, message.callId, outcome, outcome === "completed" ? durationFromLabel(message.text) : 0);
      } else {
        this.sendText(message.text);
      }
    },
    setTyping(active: boolean) {
      const conversationId = state.activeId;
      if (!conversationId || !socket?.connected) return;
      if (active) {
        if (typingOn !== conversationId) {
          if (typingOn) socket.emit("typing", { conversationId: typingOn, active: false });
          typingOn = conversationId;
          socket.emit("typing", { conversationId, active: true });
        }
        window.clearTimeout(stopTypingTimer);
        stopTypingTimer = window.setTimeout(() => this.setTyping(false), 1600);
        return;
      }
      if (typingOn) {
        socket.emit("typing", { conversationId: typingOn, active: false });
        typingOn = null;
      }
    },
    async startDirect(username: string) {
      try {
        const { conversation } = await api<{ conversation: WireConversation }>("/api/conversations/direct", {
          method: "POST",
          body: JSON.stringify({ username }),
        });
        upsert(conversation);
        await this.openConversation(conversation.id);
      } catch (error) {
        notify(friendly(error));
      }
    },
    async createGroup(name: string, usernames: string[]) {
      const { conversation } = await api<{ conversation: WireConversation }>("/api/conversations/group", {
        method: "POST",
        body: JSON.stringify({ name, usernames }),
      });
      upsert(conversation);
      await this.openConversation(conversation.id);
    },
    async addMember(conversationId: string, username: string) {
      const { conversation } = await api<{ conversation: WireConversation }>(`/api/conversations/${conversationId}/members`, {
        method: "POST",
        body: JSON.stringify({ username }),
      });
      upsert(conversation);
      notify(`${conversation.members.find((member) => member.username === username)?.displayName || username} joined. They can read new messages only.`);
    },
    getSocket() {
      return socket;
    },
    flash(text: string) {
      notify(text);
    },
    rememberAvatars(people: { id: string; avatarUpdatedAt: number | null }[]) {
      update((current) => {
        const avatarRev = { ...current.avatarRev };
        for (const person of people) {
          if (!(person.id in avatarRev)) avatarRev[person.id] = person.avatarUpdatedAt;
        }
        return { ...current, avatarRev };
      });
    },
    async setAvatar(bytes: Uint8Array, mime: "image/webp" | "image/jpeg" | "image/png") {
      const { avatarUpdatedAt } = await api<{ avatarUpdatedAt: number }>("/api/me/avatar", {
        method: "PUT",
        body: JSON.stringify({ mime, data: b64encode(bytes) }),
      });
      const id = state.me?.id;
      if (!id) return;
      update((current) => ({ ...current, avatarRev: { ...current.avatarRev, [id]: avatarUpdatedAt } }));
    },
    async clearAvatar() {
      await api("/api/me/avatar", { method: "DELETE" });
      const id = state.me?.id;
      if (!id) return;
      update((current) => ({ ...current, avatarRev: { ...current.avatarRev, [id]: null } }));
    },
    sendCallLog(conversationId: string, callId: string, outcome: "completed" | "missed", durationSec: number) {
      if (!/^[a-f0-9]{32}$/.test(callId) || loggedCalls.has(callId)) return;
      const me = state.me;
      const conv = state.conversations.find((item) => item.id === conversationId);
      if (!me || !conv || conv.type !== "direct") return;
      loggedCalls.add(callId);
      const safeDuration = outcome === "completed" ? Math.max(0, Math.min(86_400, Math.floor(durationSec))) : 0;
      const text = callLogText(outcome, safeDuration);
      const nonce = randomNonce();
      const payload: PlainPayload = {
        v: 1,
        type: "call",
        callId,
        outcome,
        durationSec: safeDuration,
        text,
        senderId: me.id,
        conversationId,
        nonce,
      };
      const optimistic: Msg = {
        id: `local-${nonce.slice(0, 12)}`,
        conversationId,
        senderId: me.id,
        seq: Date.now() * 1000,
        createdAt: Date.now(),
        pending: true,
        failed: false,
        failedDecrypt: false,
        type: "call",
        text,
        caption: "",
        nonce,
        callId,
        receipts: [],
      };
      enqueue(() => doSend(conversationId, payload, optimistic));
    },
  };

  function stopTyping() {
    if (typingOn && socket?.connected) socket.emit("typing", { conversationId: typingOn, active: false });
    typingOn = null;
    window.clearTimeout(stopTypingTimer);
  }

  function upsert(conversation: WireConversation) {
    bump(conversation.id);
    update((current) => {
      const previous = current.conversations.find((item) => item.id === conversation.id);
      const next: Conv = {
        ...conversation,
        preview: previous?.preview || (conversation.lastMessage ? "Encrypted message" : ""),
      };
      const others = current.conversations.filter((item) => item.id !== conversation.id);
      return { ...current, conversations: [next, ...others].sort(sortConv) };
    });
    void decryptPreview(conversation.id);
  }
}

export type ChatStore = ReturnType<typeof createChatStore>;

const ChatContext = createContext<{ store: ChatStore; state: State } | null>(null);

export function ChatProvider({ children }: { children: ReactNode }) {
  const ref = useRef<ChatStore | null>(null);
  if (!ref.current) ref.current = createChatStore();
  const store = ref.current;
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  useEffect(() => {
    void store.init();
    return () => store.dispose();
  }, [store]);
  const value = useMemo(() => ({ store, state }), [store, state]);
  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>;
}

export function useChat() {
  const value = useContext(ChatContext);
  if (!value) throw new Error("ChatNest is not ready");
  return value;
}
