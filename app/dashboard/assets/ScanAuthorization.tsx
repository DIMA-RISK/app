"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { authorizeScan } from "../../onboarding/actions";
import { scanAuthorizationStatement } from "../../../utils/scanAuth";
import styles from "../dashboard.module.css";

// Shown instead of the scan button until someone at the org signs the authorization.
export default function ScanAuthorizationForm({ target, orgName, canAuthorize }: { target: string; orgName: string; canAuthorize: boolean }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [title, setTitle] = useState("");
  const [agree, setAgree] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (!canAuthorize) {
    return (
      <p className={styles.textSm} style={{ color: "rgba(221,215,234,0.55)", maxWidth: 520, margin: "0 auto" }}>
        Scanning {target} needs a signed authorization from an owner or admin of your organization.
      </p>
    );
  }

  function submit() {
    setError(null);
    startTransition(async () => {
      const res = await authorizeScan({ signerName: name, signerTitle: title, agree });
      if (res.error) { setError(res.error); return; }
      router.push("/scanning");
    });
  }

  return (
    <div style={{ maxWidth: 560, margin: "0 auto", textAlign: "left", background: "rgba(117,76,190,0.06)", border: "1px solid rgba(117,76,190,0.25)", borderRadius: 10, padding: "1rem 1.1rem" }}>
      <div style={{ fontWeight: 600, color: "#ddd7ea", marginBottom: "0.5rem" }}>Authorize scanning of {target}</div>
      <p className={styles.textXs} style={{ color: "rgba(221,215,234,0.6)", lineHeight: 1.6, margin: "0 0 0.75rem" }}>
        {scanAuthorizationStatement(orgName, target)}
      </p>
      <label className={styles.textSm} style={{ display: "flex", gap: "0.5rem", alignItems: "flex-start", color: "#ddd7ea", marginBottom: "0.6rem", cursor: "pointer" }}>
        <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
        <span>I agree — I am authorized to have this IP scanned.</span>
      </label>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.5rem", marginBottom: "0.6rem" }}>
        <input className={styles.fieldInput} placeholder="Your full name (signature)" value={name} onChange={(e) => setName(e.target.value)} />
        <input className={styles.fieldInput} placeholder="Your title (e.g. IT Manager)" value={title} onChange={(e) => setTitle(e.target.value)} />
      </div>
      {error && <p className={styles.textXs} style={{ color: "#ef4444", margin: "0 0 0.5rem" }}>{error}</p>}
      <button className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`} onClick={submit}
        disabled={pending || !agree || name.trim().length < 3}>
        {pending ? "Signing…" : "Sign and start scan"}
      </button>
    </div>
  );
}
