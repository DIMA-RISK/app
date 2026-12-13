"use server";

import { createClient } from "../../utils/supabase/server";
import { loginLockRemaining, recordAuthEvent, requestInfo } from "../../utils/authEvents";

function lockMessage(seconds: number) {
  const min = Math.max(1, Math.ceil(seconds / 60));
  return `Too many failed attempts. For your security this account is locked for ${min} minute${min === 1 ? "" : "s"}. ` +
    `Try again later or reset your password.`;
}

// Password login runs on the server so every attempt is recorded (with IP,
// country and device) and repeated failures lock the email for 15 minutes.
export async function signIn(email: string, password: string): Promise<{ error?: string }> {
  const addr = String(email ?? "").trim().toLowerCase();
  if (!addr || !password) return { error: "Enter your email and password" };
  if (addr.length > 320 || String(password).length > 1024) return { error: "Invalid login credentials" };

  const locked = await loginLockRemaining(addr);
  if (locked > 0) {
    await recordAuthEvent("login_blocked", { email: addr });
    return { error: lockMessage(locked) };
  }

  // Forward the visitor's browser and IP so their session shows the right device.
  const info = await requestInfo();
  const fwd: Record<string, string> = {};
  if (info.userAgent) fwd["User-Agent"] = info.userAgent.replace(/[^\x20-\x7E]/g, "");
  if (info.ip) fwd["X-Forwarded-For"] = info.ip;
  const supabase = await createClient(fwd);
  const { data, error } = await supabase.auth.signInWithPassword({ email: addr, password });

  if (error) {
    if (error.code === "invalid_credentials") {
      await recordAuthEvent("login_failed", { email: addr });
      const nowLocked = await loginLockRemaining(addr);
      if (nowLocked > 0) return { error: lockMessage(nowLocked) };
    }
    return { error: error.message };
  }

  await recordAuthEvent("login", { email: addr, userId: data.user?.id });
  return {};
}
