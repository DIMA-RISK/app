"use server";

import { createClient } from "../../utils/supabase/server";
import { recordAuthEvent } from "../../utils/authEvents";

// Log out of this browser only (other devices stay signed in), recording it.
export async function signOutAction(): Promise<void> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (user) await recordAuthEvent("logout", { email: user.email, userId: user.id });
  await supabase.auth.signOut({ scope: "local" });
}

// "Sign out everywhere else": ends every other session of this account.
export async function signOutOtherSessions(): Promise<{ error?: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: "Not signed in" };
  const { error } = await supabase.auth.signOut({ scope: "others" });
  if (error) return { error: error.message };
  await recordAuthEvent("other_sessions_signed_out", { email: user.email, userId: user.id });
  return {};
}
