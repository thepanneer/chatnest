import type { Envelope, PublicJwk } from "./crypto.ts";

export type PublicUser = {
  id: string;
  username: string;
  displayName: string;
  publicKey: PublicJwk | null;
  /** Milliseconds when the current profile photo was saved, or null when there is none. */
  avatarUpdatedAt: number | null;
};

export type UserSearchHit = {
  id: string;
  username: string;
  displayName: string;
  avatarUpdatedAt: number | null;
};

export type Member = {
  id: string;
  username: string;
  displayName: string;
  publicKey: PublicJwk | null;
  avatarUpdatedAt: number | null;
  role: "admin" | "member";
  online: boolean;
  lastSeen: number | null;
};

export type Receipt = {
  userId: string;
  status: "delivered" | "read";
};

export type WireMessage = {
  id: string;
  conversationId: string;
  senderId: string;
  seq: number;
  ciphertext: string;
  iv: string;
  envelopes: Envelope[] | null;
  createdAt: number;
  receipts: Receipt[];
};

export type WireConversation = {
  id: string;
  type: "direct" | "group";
  name: string | null;
  createdAt: number;
  updatedAt: number;
  unread: number;
  members: Member[];
  lastMessage: WireMessage | null;
};

export type MessagePage = {
  messages: WireMessage[];
  hasMore: boolean;
};
