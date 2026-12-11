import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Lowercase, trimmed address. Rejects display names, spaces, and anything that is not a plain mailbox. */
export function normalizeEmail(input: string): string | null {
  const value = input.trim().toLowerCase();
  if (value.length < 3 || value.length > 254) return null;
  if (value.includes(" ") || value.includes("\n") || value.includes("\r") || value.includes("\0")) return null;
  if (!EMAIL.test(value)) return null;
  return value;
}

/** Valid E.164 number, or null. A national number is interpreted in `country` (default US). */
export function normalizePhone(input: string, country: CountryCode = "US"): string | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 32 || /[\r\n\0]/.test(trimmed)) return null;
  const parsed = trimmed.startsWith("+")
    ? parsePhoneNumberFromString(trimmed)
    : parsePhoneNumberFromString(trimmed, country);
  if (!parsed?.isValid()) return null;
  return parsed.number;
}
