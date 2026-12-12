import { getAuditLogData } from "../queries";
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
  const data = await getAuditLogData();

  if (!data) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyText}>The activity log is available to organization owners and admins.</p>
      </div>
    );
  }

  return (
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
  );
}
