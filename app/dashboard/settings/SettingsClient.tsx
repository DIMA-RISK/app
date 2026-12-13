"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Save, LogOut } from "lucide-react";
import type { SettingsData } from "../queries";
import { CA_PROVINCES } from "../../../utils/countries";
import { saveProvince } from "./actions";
import { signOutOtherSessions } from "../../auth/actions";

export interface SessionRow {
  id: string;
  signedInAt: string;
  lastActive: string;
  device: string;
  ip: string | null;
  current: boolean;
}
import styles from "../dashboard.module.css";

function Toggle({ on, onToggle, disabled }: { on: boolean; onToggle: () => void; disabled?: boolean }) {
  return (
    <button
      className={`${styles.toggle} ${on ? styles.toggleOn : ""}`}
      onClick={disabled ? undefined : onToggle}
      disabled={disabled}
      style={disabled ? { opacity: 0.4, cursor: "not-allowed" } : undefined}
    >
      <span className={`${styles.toggleKnob} ${on ? styles.toggleOnKnob : ""}`} />
    </button>
  );
}

const INDUSTRIES = ["Healthcare", "Healthtech", "Education", "Fintech", "Finance"];
const COUNTRIES = ["Canada", "United States"];

export default function SettingsClient({ data, sessions }: { data: SettingsData; sessions: SessionRow[] }) {
  const [notifEmail] = useState(false);
  const [notifWeekly] = useState(false);
  const [notifCritical] = useState(false);
  const [notifScore] = useState(false);

  return (
    <>
      <div className={styles.pageHeader}>
        <div className={styles.pageTitleGroup}>
          <h1 className={styles.pageTitle}>Settings</h1>
          <p className={styles.pageSubtitle}>Manage your organization profile, frameworks, and preferences</p>
        </div>
        <div className={styles.pageActions}>
          <button className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`}><Save size={14} /> Save Changes</button>
        </div>
      </div>

      <div className={styles.grid21}>
        <div className={styles.flexCol} style={{ gap: "1.25rem" }}>
          {/* Business Info */}
          <div className={styles.card}>
            <h2 className={`${styles.cardTitleLg} ${styles.mb1}`}>Business Information</h2>
            <div className={styles.fieldGrid} style={{ gridTemplateColumns: "1fr 1fr", gap: "1rem" }}>
              <div className={styles.field}>
                <label className={styles.fieldLabel}>Organization Name</label>
                <input className={styles.fieldInput} defaultValue={data.orgName} />
              </div>
              <div className={styles.field}>
                <label className={styles.fieldLabel}>Display Name (DBA)</label>
                <input className={styles.fieldInput} defaultValue={data.dbaName ?? ""} placeholder="Same as org name" />
              </div>
              <div className={styles.field}>
                <label className={styles.fieldLabel}>Industry</label>
                <select className={styles.fieldSelect} defaultValue={data.industry}>
                  {INDUSTRIES.map((i) => <option key={i}>{i}</option>)}
                </select>
              </div>
              <div className={styles.field}>
                <label className={styles.fieldLabel}>Country</label>
                <select className={styles.fieldSelect} defaultValue={data.country}>
                  {COUNTRIES.map((c) => <option key={c}>{c}</option>)}
                </select>
              </div>
              <div className={styles.field}>
                <label className={styles.fieldLabel}>Phone</label>
                <input className={styles.fieldInput} defaultValue={data.phone} />
              </div>
              <div className={styles.field}>
                <label className={styles.fieldLabel}>Email</label>
                <input className={styles.fieldInput} defaultValue={data.email} />
              </div>
              {data.orgIp && (
                <div className={styles.field} style={{ gridColumn: "1 / -1" }}>
                  <label className={styles.fieldLabel}>Scanned IP</label>
                  <input className={styles.fieldInput} defaultValue={data.orgIp} readOnly style={{ opacity: 0.6 }} />
                </div>
              )}
            </div>
          </div>

          {data.countryCode === "CA" && <ProvinceCard data={data} />}

          {/* Org profile summary */}
          <div className={styles.card}>
            <h2 className={`${styles.cardTitleLg} ${styles.mb1}`}>Risk Profile Inputs</h2>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
              {[
                ["Patient Records", data.patientRecords.toLocaleString()],
                ["Vendor Count", data.vendorCount.toString()],
              ].map(([label, value]) => (
                <div key={label} className={styles.card} style={{ padding: "0.75rem 1rem" }}>
                  <div className={styles.textXs} style={{ color: "rgba(221,215,234,0.45)", marginBottom: "0.25rem" }}>{label}</div>
                  <div style={{ fontWeight: 700, fontSize: "1.25rem", color: "#c4a8f0" }}>{value}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Frameworks */}
          <div className={styles.card}>
            <h2 className={`${styles.cardTitleLg} ${styles.mb1}`}>Active Frameworks</h2>
            {[
              // The org's actual assigned framework (from its assessment) shown active;
              // the others as available / coming-soon — no longer hardcoded to PIPEDA.
              ...(data.frameworkName
                ? [{ name: data.frameworkName, desc: `Automatically assigned — ${data.country} ${data.industry} organization`, active: true, locked: true }]
                : []),
              ...(data.frameworkId !== "hipaa" ? [{ name: "HIPAA", desc: "For USA Healthcare organizations", active: false, locked: false }] : []),
              ...(data.frameworkId !== "pipeda" ? [{ name: "PIPEDA", desc: "For Canadian organizations", active: false, locked: false }] : []),
              { name: "SOC 2", desc: "Dataset not yet available", active: false, locked: true },
              { name: "Quebec Law 25", desc: "Dataset not yet available", active: false, locked: true },
            ].map((fw) => (
              <div key={fw.name} className={styles.toggleRow}>
                <div className={styles.toggleInfo}>
                  <span className={styles.toggleLabel}>{fw.name}</span>
                  <span className={styles.toggleDesc}>{fw.desc}</span>
                </div>
                <Toggle on={fw.active} onToggle={() => {}} />
              </div>
            ))}
          </div>
        </div>

        {/* Right column */}
        <div className={styles.flexCol} style={{ gap: "1.25rem" }}>
          <SessionsCard sessions={sessions} />

          <div className={styles.card}>
            <h2 className={`${styles.cardTitleLg} ${styles.mb1}`}>Notification Preferences</h2>
            {[
              { label: "Email Alerts", desc: "Receive alerts via email", value: notifEmail },
              { label: "Weekly Summary", desc: "Weekly digest of compliance status", value: notifWeekly },
              { label: "Critical Risk Alerts", desc: "Immediate notification for critical findings", value: notifCritical },
              { label: "Score Change Alerts", desc: "Notify when risk score changes ±5 pts", value: notifScore },
            ].map(({ label, desc, value }) => (
              <div key={label} className={styles.toggleRow} title="Coming soon">
                <div className={styles.toggleInfo}>
                  <span className={styles.toggleLabel}>{label}</span>
                  <span className={styles.toggleDesc}>{desc}</span>
                </div>
                <Toggle on={value} onToggle={() => {}} disabled />
              </div>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}

function fmtWhen(iso: string) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "America/Toronto",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

// Where this account is signed in, with "sign out everywhere else".
function SessionsCard({ sessions }: { sessions: SessionRow[] }) {
  const router = useRouter();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const others = sessions.filter((s) => !s.current).length;

  function signOutOthers() {
    if (!window.confirm("Sign out of DIMA on every other device and browser?")) return;
    setMsg(null);
    startTransition(async () => {
      const res = await signOutOtherSessions();
      if (res.error) { setMsg({ ok: false, text: res.error }); return; }
      setMsg({ ok: true, text: "Signed out everywhere else." });
      router.refresh();
    });
  }

  return (
    <div className={styles.card}>
      <h2 className={`${styles.cardTitleLg} ${styles.mb1}`}>Where you&apos;re signed in</h2>
      {sessions.length === 0 ? (
        <p className={styles.textXs} style={{ color: "rgba(221,215,234,0.45)" }}>No active sessions found.</p>
      ) : (
        sessions.map((s) => (
          <div key={s.id} className={styles.toggleRow}>
            <div className={styles.toggleInfo}>
              <span className={styles.toggleLabel}>
                {s.device}
                {s.current && <span style={{ color: "#22c55e", fontWeight: 500 }}> · this device</span>}
              </span>
              <span className={styles.toggleDesc}>
                {s.ip ? `${s.ip} · ` : ""}last active {fmtWhen(s.lastActive)} · signed in {fmtWhen(s.signedInAt)}
              </span>
            </div>
          </div>
        ))
      )}
      {others > 0 && (
        <button className={`${styles.btn} ${styles.btnSm}`} style={{ marginTop: "0.75rem" }} onClick={signOutOthers} disabled={pending}>
          <LogOut size={14} /> {pending ? "Signing out…" : `Sign out ${others} other session${others === 1 ? "" : "s"}`}
        </button>
      )}
      {msg && <p className={styles.textXs} style={{ color: msg.ok ? "#22c55e" : "#ef4444", marginTop: "0.5rem" }}>{msg.text}</p>}
    </div>
  );
}

// Province is saved on its own (it changes the fine model): Quebec adds Law 25 penalties.
function ProvinceCard({ data }: { data: SettingsData }) {
  const router = useRouter();
  const [value, setValue] = useState(data.province ?? "");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const dirty = value !== (data.province ?? "");

  function save() {
    setMsg(null);
    startTransition(async () => {
      const res = await saveProvince(value);
      if (res.error) { setMsg({ ok: false, text: res.error }); return; }
      setMsg({ ok: true, text: "Saved — your risk score and financial impact were recalculated." });
      router.refresh();
    });
  }

  return (
    <div className={styles.card}>
      <h2 className={`${styles.cardTitleLg} ${styles.mb1}`}>Province</h2>
      {!data.province && (
        <p className={styles.textXs} style={{ color: "#f59e0b", margin: "0 0 0.75rem" }}>
          Not set yet. Quebec organizations are also subject to Law 25 (penalties up to C$10M or 2% of revenue), so set this
          for an accurate fine estimate.
        </p>
      )}
      <div style={{ display: "flex", gap: "0.75rem", alignItems: "center", flexWrap: "wrap" }}>
        <select className={styles.fieldSelect} value={value} disabled={!data.canEdit || pending}
          onChange={(e) => setValue(e.target.value)} style={{ maxWidth: 280 }}>
          <option value="">Select…</option>
          {CA_PROVINCES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        </select>
        {data.canEdit && (
          <button className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`} onClick={save} disabled={!dirty || !value || pending}>
            <Save size={14} /> {pending ? "Saving…" : "Save province"}
          </button>
        )}
      </div>
      {msg && <p className={styles.textXs} style={{ color: msg.ok ? "#22c55e" : "#ef4444", marginTop: "0.5rem" }}>{msg.text}</p>}
    </div>
  );
}
