import { getSettingsData } from "../queries";
import SettingsClient, { type SessionRow } from "./SettingsClient";
import { createClient } from "../../../utils/supabase/server";
import { describeDevice } from "../../../utils/authEvents";
import styles from "../dashboard.module.css";

export const dynamic = "force-dynamic";

// The signed-in user's own active sessions (last 30 days), newest first.
async function getMySessions(): Promise<SessionRow[]> {
  const db = await createClient();
  const { data, error } = await db.rpc("my_sessions");
  if (error) return [];
  return ((data ?? []) as { id: string; created_at: string; last_active: string; user_agent: string | null; ip: string | null; is_current: boolean }[])
    .map((s) => ({
      id: s.id,
      signedInAt: s.created_at,
      lastActive: s.last_active,
      device: describeDevice(s.user_agent) ?? "Unknown device",
      ip: s.ip,
      current: s.is_current,
    }));
}

export default async function SettingsPage() {
  const [data, sessions] = await Promise.all([getSettingsData(), getMySessions()]);
  if (!data) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyText}>Could not load settings.</p>
      </div>
    );
  }
  return <SettingsClient data={data} sessions={sessions} />;
}
