export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function readCookie(name: string): string {
  const prefix = `${name}=`;
  for (const part of document.cookie.split("; ")) {
    if (part.startsWith(prefix)) return decodeURIComponent(part.slice(prefix.length));
  }
  return "";
}

export async function ensureCsrf(): Promise<void> {
  await fetch("/api/csrf", { credentials: "include" });
}

export async function api<T>(path: string, options: RequestInit = {}, retry = true): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set("Accept", "application/json");
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const method = (options.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") headers.set("X-CSRF-Token", readCookie("cn_csrf"));
  const response = await fetch(path, { ...options, headers, credentials: "include" });
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  if (response.status === 403 && retry && data.error === "Invalid CSRF token") {
    await ensureCsrf();
    return api<T>(path, options, false);
  }
  if (!response.ok) throw new ApiError(response.status, data.error || `Request failed (${response.status})`);
  return data as T;
}
