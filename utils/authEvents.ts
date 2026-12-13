import { headers } from "next/headers";
import { createAdminClient } from "./supabase/admin";

// Sign-in / account security events (table public.auth_events).
// Written with the service role via record_auth_event(); read by org admins
// through RLS on the Activity Log page.

export type AuthEvent =
  | "login" | "login_failed" | "login_blocked" | "logout"
  | "other_sessions_signed_out";

// "Chrome on Windows" from a user-agent string. Coarse on purpose: it's what we
// compare to spot a new device, and what people recognise in a list.
export function describeDevice(ua: string | null | undefined): string | null {
  if (!ua) return null;
  const browser =
    /Edg\//.test(ua) ? "Edge" :
    /OPR\/|Opera/.test(ua) ? "Opera" :
    /Firefox\//.test(ua) ? "Firefox" :
    /Chrome\/|CriOS\//.test(ua) ? "Chrome" :
    /Safari\//.test(ua) ? "Safari" : "Browser";
  const os =
    /iPhone|iPad|iPod/.test(ua) ? "iOS" :
    /Android/.test(ua) ? "Android" :
    /Windows/.test(ua) ? "Windows" :
    /Mac OS X|Macintosh/.test(ua) ? "macOS" :
    /CrOS/.test(ua) ? "ChromeOS" :
    /Linux/.test(ua) ? "Linux" : "unknown OS";
  return `${browser} on ${os}`;
}

function decode(v: string | null): string | null {
  if (!v) return null;
  try { return decodeURIComponent(v); } catch { return v; }
}

// Client IP and Vercel's geo headers for the current request.
export async function requestInfo() {
  const h = await headers();
  const ip = (h.get("x-forwarded-for") ?? "").split(",")[0].trim() || h.get("x-real-ip") || null;
  const ua = h.get("user-agent");
  return {
    ip,
    country: h.get("x-vercel-ip-country"),
    region: h.get("x-vercel-ip-country-region"),
    city: decode(h.get("x-vercel-ip-city")),
    device: describeDevice(ua),
    userAgent: ua,
  };
}

// Never throws: monitoring must not break sign-in.
export async function recordAuthEvent(
  event: AuthEvent, opts: { email?: string | null; userId?: string | null },
): Promise<string[]> {
  try {
    const info = await requestInfo();
    const { data, error } = await createAdminClient().rpc("record_auth_event", {
      p_event: event,
      p_email: opts.email ?? null,
      p_user_id: opts.userId ?? null,
      p_ip: info.ip,
      p_country: info.country,
      p_region: info.region,
      p_city: info.city,
      p_device: info.device,
      p_user_agent: info.userAgent,
    });
    if (error) { console.error("record_auth_event:", error.message); return []; }
    return (data as string[] | null) ?? [];
  } catch (e) {
    console.error("record_auth_event:", e);
    return [];
  }
}

// Seconds until this email may try again (0 = not locked). Fails open.
export async function loginLockRemaining(email: string): Promise<number> {
  try {
    const { data, error } = await createAdminClient().rpc("login_lock_remaining", { p_email: email });
    if (error) { console.error("login_lock_remaining:", error.message); return 0; }
    return Number(data ?? 0);
  } catch {
    return 0;
  }
}
