import { createClient } from "@supabase/supabase-js";

// Service-role client (bypasses RLS) — only for privileged server-side work.
// Pass the acting user's id when it writes on someone's behalf: it's sent as the
// `x-dima-actor` header and recorded as the actor in audit_log.
export function createAdminClient(actorId?: string | null) {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    actorId ? { global: { headers: { "x-dima-actor": actorId } } } : undefined,
  );
}
