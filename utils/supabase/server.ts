import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";

// `headers`: extra request headers for Supabase, e.g. the visitor's user agent and IP
// when the server signs in on their behalf (so auth.sessions records their device).
export async function createClient(headers?: Record<string, string>) {
  const cookieStore = await cookies();

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      ...(headers ? { global: { headers } } : {}),
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options),
            );
          } catch {}
        },
      },
    },
  );
}
