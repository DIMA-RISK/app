// Runtime input validation for server actions.
//
// Server actions are public POST endpoints: their TypeScript parameter types are
// NOT enforced at runtime, so anything a client sends must be re-checked here and
// copied field by field (never spread client objects into DB writes).

export class ValidationError extends Error {}

function fail(field: string, why: string): never {
  throw new ValidationError(`${field}: ${why}`);
}

export function num(
  v: unknown,
  field: string,
  opts: { min?: number; max?: number; int?: boolean } = {},
): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) fail(field, "must be a number");
  if (opts.int && !Number.isInteger(n)) fail(field, "must be a whole number");
  if (opts.min !== undefined && n < opts.min) fail(field, `must be ≥ ${opts.min}`);
  if (opts.max !== undefined && n > opts.max) fail(field, `must be ≤ ${opts.max}`);
  return n;
}

export function numOrNull(v: unknown, field: string, opts: { min?: number; max?: number; int?: boolean } = {}): number | null {
  if (v === null || v === undefined || v === "") return null;
  return num(v, field, opts);
}

export function bool(v: unknown, field: string): boolean {
  if (typeof v !== "boolean") fail(field, "must be true or false");
  return v;
}

export function str(v: unknown, field: string, opts: { max?: number; required?: boolean } = {}): string {
  if (v === null || v === undefined) {
    if (opts.required) fail(field, "is required");
    return "";
  }
  if (typeof v !== "string") fail(field, "must be text");
  const s = v.trim();
  if (opts.required && !s) fail(field, "is required");
  if (s.length > (opts.max ?? 500)) fail(field, `is too long (max ${opts.max ?? 500} characters)`);
  return s;
}

export function strOrNull(v: unknown, field: string, max = 500): string | null {
  const s = str(v, field, { max });
  return s ? s : null;
}

export function oneOf<T extends string>(v: unknown, field: string, allowed: readonly T[]): T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) {
    fail(field, `must be one of ${allowed.join(", ")}`);
  }
  return v as T;
}

export function oneOfOrNull<T extends string>(v: unknown, field: string, allowed: readonly T[]): T | null {
  if (v === null || v === undefined || v === "") return null;
  return oneOf(v, field, allowed);
}

export function stringArray(v: unknown, field: string, opts: { maxItems?: number; maxLen?: number } = {}): string[] {
  if (!Array.isArray(v)) fail(field, "must be a list");
  if (v.length > (opts.maxItems ?? 20)) fail(field, "has too many items");
  return v.map((x, i) => str(x, `${field}[${i}]`, { max: opts.maxLen ?? 60, required: true }));
}

export function uuid(v: unknown, field: string): string {
  if (typeof v !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) {
    fail(field, "is not a valid id");
  }
  return v.toLowerCase();
}

const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i;
export function emailOrNull(v: unknown, field: string): string | null {
  const s = str(v, field, { max: 254 }).toLowerCase();
  if (!s) return null;
  if (!EMAIL_RE.test(s)) fail(field, "is not a valid email address");
  return s;
}

export function isoDate(v: unknown, field: string): string {
  const s = str(v, field, { max: 10, required: true });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) fail(field, "must be a date (YYYY-MM-DD)");
  return s;
}

export function errorMessage(e: unknown): string {
  return e instanceof ValidationError ? e.message : "Invalid input";
}

// Escape text before putting it into an HTML email.
export function escapeHtml(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ─── Scan targets ────────────────────────────────────────────────────────────
// The cloud scanner may only be pointed at a PUBLIC IPv4 address or a small public
// range (/24 or narrower). Private, loopback, link-local, CGNAT, multicast and
// reserved space is rejected — same policy as the worker's target guard.

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const o = Number(p);
    if (o > 255) return null;
    n = n * 256 + o;
  }
  return n;
}

const BLOCKED_V4: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

function inBlock(ipInt: number, base: string, bits: number): boolean {
  const b = ipv4ToInt(base)!;
  const size = 2 ** (32 - bits);
  return ipInt >= b && ipInt < b + size;
}

/** Returns the normalised target, or throws ValidationError. Empty → null. */
export function scanTargetOrNull(v: unknown, field = "Network IP address"): string | null {
  const s = str(v, field, { max: 18 });
  if (!s) return null;
  const [ip, prefixRaw, extra] = s.split("/");
  if (extra !== undefined) fail(field, "must be one IPv4 address or one range (like x.x.x.0/28)");
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) fail(field, "must be a public IPv4 address, or a range of /24 or smaller (like x.x.x.0/28)");
  let prefix = 32;
  if (prefixRaw !== undefined) {
    if (!/^\d{1,2}$/.test(prefixRaw)) fail(field, "has an invalid range size");
    prefix = Number(prefixRaw);
    if (prefix < 24 || prefix > 32) fail(field, "range must be /24 or smaller");
  }
  const size = 2 ** (32 - prefix);
  const start = ipInt - (ipInt % size);
  const end = start + size - 1;
  for (const [base, bits] of BLOCKED_V4) {
    if (inBlock(start, base, bits) || inBlock(end, base, bits)) {
      fail(field, "must be a public IP address (private, local and reserved ranges can't be scanned from the cloud)");
    }
  }
  return prefixRaw !== undefined ? `${ip}/${prefix}` : ip;
}
