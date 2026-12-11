import type { Receipt } from "@shared/types";

const PALETTE = ["#3e5c49", "#8a5a2a", "#245e5a", "#6d3f3b", "#3c4d6e", "#6b4b2e", "#1f5c48", "#7a5428"];

export function colorFor(name: string): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return PALETTE[hash % PALETTE.length];
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).slice(0, 2);
  const letters = parts.map((part) => part[0]?.toUpperCase() ?? "").join("");
  return letters || "?";
}

export function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.min(86_400, Math.floor(totalSeconds)));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remain = seconds % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${String(remain).padStart(2, "0")}`;
  return `${minutes}:${String(remain).padStart(2, "0")}`;
}

/** Plaintext of an encrypted call-log message. Missed, declined, and cancelled calls share one line. */
export function callLogText(outcome: "completed" | "missed", durationSec: number): string {
  if (outcome !== "completed") return "Missed call";
  return `Voice call, ${formatDuration(durationSec)}`;
}

export function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function dayLabel(timestamp: number): string {
  const date = new Date(timestamp);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return "Today";
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

export function formatLastSeen(timestamp: number | null, online: boolean): string {
  if (online) return "online";
  if (!timestamp) return "offline";
  const date = new Date(timestamp);
  const time = formatTime(timestamp);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return `last seen today at ${time}`;
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return `last seen yesterday at ${time}`;
  return `last seen ${date.toLocaleDateString([], { month: "short", day: "numeric" })}`;
}

export function deliveryStatus(
  message: { pending: boolean; failed: boolean; receipts: Receipt[] },
  myId: string,
  memberIds: string[],
): "pending" | "sent" | "delivered" | "read" | "failed" {
  if (message.failed) return "failed";
  if (message.pending) return "pending";
  const others = memberIds.filter((id) => id !== myId);
  if (others.length === 0) return "sent";
  const statusOf = (id: string) => message.receipts.find((receipt) => receipt.userId === id)?.status;
  if (others.every((id) => statusOf(id) === "read")) return "read";
  if (others.every((id) => statusOf(id) === "delivered" || statusOf(id) === "read")) return "delivered";
  return "sent";
}
