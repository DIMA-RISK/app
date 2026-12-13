import { getAuditLogData, getSignInActivity, type SignInEntry } from "../queries";
import styles from "../dashboard.module.css";

export const dynamic = "force-dynamic";

function fmtWhen(iso: string) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "America/Toronto",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

// Who changed what — for owners and admins.
export default async function AuditLogPage() {
  const [data, signIns] = await Promise.all([getAuditLogData(), getSignInActivity()]);

  if (!data) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyText}>The activity log is available to organization owners and admins.</p>
      </div>
    );
  }

  return (
    <div className={styles.flexCol} style={{ gap: "1.25rem" }}>
      {signIns && <SignInCard entries={signIns.entries} limited={signIns.limited} />}
    <div className={styles.card}>
      <div className={styles.cardHeader}>
        <h2 className={styles.cardTitleLg}>Activity log</h2>
        <span className={styles.textXs} style={{ color: "rgba(221,215,234,0.45)" }}>
          {data.limited ? "Latest 200 changes" : `${data.entries.length} change${data.entries.length === 1 ? "" : "s"}`} · times in Eastern
        </span>
      </div>
      <p className={styles.textXs} style={{ color: "rgba(221,215,234,0.45)", margin: "0 0 1rem" }}>
        Answers, task status and owners, evidence, members and invitations, organization profile, controls and
        register edits. &ldquo;System&rdquo; means an automatic change (for example the nightly rescore or a network scan).
      </p>

      {data.entries.length === 0 ? (
        <p className={styles.emptyText}>No changes recorded yet. Changes made from now on will appear here.</p>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th style={{ whiteSpace: "nowrap" }}>When</th>
                <th>Who</th>
                <th>What</th>
              </tr>
            </thead>
            <tbody>
              {data.entries.map((e) => (
                <tr key={e.id}>
                  <td style={{ whiteSpace: "nowrap", color: "rgba(221,215,234,0.6)" }}>{fmtWhen(e.at)}</td>
                  <td style={{ color: e.actor === "System" ? "rgba(221,215,234,0.45)" : "#ddd7ea" }}>{e.actor}</td>
                  <td>
                    <div style={{ color: "#ddd7ea" }}>{e.summary}</div>
                    {e.details.length > 0 && (
                      <div className={styles.textXs} style={{ color: "rgba(221,215,234,0.45)", marginTop: "0.2rem", lineHeight: 1.6 }}>
                        {e.details.map((d, i) => <div key={i}>{d}</div>)}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
    </div>
  );
}

const TONE: Record<SignInEntry["tone"], string> = {
  ok: "#22c55e", warn: "#f59e0b", bad: "#ef4444", muted: "rgba(221,215,234,0.6)",
};

// Sign-ins, failed and blocked attempts, password/email changes for this org's members.
function SignInCard({ entries, limited }: { entries: SignInEntry[]; limited: boolean }) {
  const flagged = entries.filter((e) => e.flags.some((f) => f.startsWith("New")) || e.tone === "bad").length;
  return (
    <div className={styles.card}>
      <div className={styles.cardHeader}>
        <h2 className={styles.cardTitleLg}>Sign-in activity</h2>
        <span className={styles.textXs} style={{ color: "rgba(221,215,234,0.45)" }}>
          {limited ? "Latest 200 events" : `${entries.length} event${entries.length === 1 ? "" : "s"}`}
          {flagged > 0 ? ` · ${flagged} to review` : ""} · times in Eastern
        </span>
      </div>
      <p className={styles.textXs} style={{ color: "rgba(221,215,234,0.45)", margin: "0 0 1rem" }}>
        Sign-ins and sign-outs, failed and blocked attempts (5 wrong passwords lock an account for 15 minutes), and
        password or email changes by your members. &ldquo;New device&rdquo; or &ldquo;New country&rdquo; marks a sign-in
        from somewhere that person hasn&apos;t used before. Kept for 12 months.
      </p>
      {entries.length === 0 ? (
        <p className={styles.emptyText}>No sign-in activity recorded yet. Sign-ins from now on will appear here.</p>
      ) : (
        <div className={styles.tableWrap} style={{ maxHeight: 420, overflowY: "auto" }}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th style={{ whiteSpace: "nowrap" }}>When</th>
                <th>Who</th>
                <th>Event</th>
                <th>Where</th>
                <th>Device</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id}>
                  <td style={{ whiteSpace: "nowrap", color: "rgba(221,215,234,0.6)" }}>{fmtWhen(e.at)}</td>
                  <td style={{ color: "#ddd7ea" }}>{e.email}</td>
                  <td>
                    <span style={{ color: TONE[e.tone] }}>{e.event}</span>
                    {e.flags.map((f) => (
                      <span key={f} className={styles.textXs} style={{
                        marginLeft: "0.4rem", padding: "0.05rem 0.4rem", borderRadius: 999,
                        border: `1px solid ${f.startsWith("New") ? "#f59e0b" : "rgba(221,215,234,0.25)"}`,
                        color: f.startsWith("New") ? "#f59e0b" : "rgba(221,215,234,0.6)", whiteSpace: "nowrap",
                      }}>{f}</span>
                    ))}
                  </td>
                  <td className={styles.textXs} style={{ color: "rgba(221,215,234,0.6)" }}>{e.where ?? "—"}</td>
                  <td className={styles.textXs} style={{ color: "rgba(221,215,234,0.6)" }}>{e.device ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
