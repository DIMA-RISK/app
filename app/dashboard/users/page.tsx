import Link from "next/link";
import { getUsersData, getOrgInvitations, getMemberships, getMyPendingInviteCount } from "../queries";
import { switchOrg } from "./actions";
import UsersClient from "./UsersClient";
import styles from "../dashboard.module.css";

export default async function UsersPage() {
  const [data, invitations, memberships, myInvites] = await Promise.all([
    getUsersData(), getOrgInvitations(), getMemberships(), getMyPendingInviteCount(),
  ]);

  if (!data) {
    return (
      <div className={styles.emptyState}>
        <p className={styles.emptyText}>Could not load user data.</p>
      </div>
    );
  }

  return (
    <>
      {(memberships.length > 1 || myInvites > 0) && (
        <div className={styles.card} style={{ marginBottom: "1.25rem" }}>
          {memberships.length > 1 && (
            <>
              <div className={styles.textXs} style={{ opacity: 0.6, marginBottom: "0.6rem" }}>Your organizations</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem" }}>
                {memberships.map((m) => (
                  <form key={m.orgId} action={switchOrg.bind(null, m.orgId)}>
                    <button
                      type="submit"
                      disabled={m.orgName === data.orgName}
                      style={{
                        padding: "0.4rem 0.9rem", borderRadius: 8, cursor: m.orgName === data.orgName ? "default" : "pointer",
                        border: "1px solid rgba(196,168,240,0.3)",
                        background: m.orgName === data.orgName ? "rgba(124,92,214,0.35)" : "transparent",
                        color: "#ddd7ea",
                      }}
                    >
                      {m.orgName} · {m.role}
                    </button>
                  </form>
                ))}
              </div>
            </>
          )}
          {myInvites > 0 && (
            <p className={styles.textXs} style={{ marginTop: memberships.length > 1 ? "0.9rem" : 0 }}>
              You have {myInvites} pending invitation{myInvites > 1 ? "s" : ""} to join another organization.{" "}
              <Link href="/invite" style={{ color: "#c4a8f0" }}>Review →</Link>
            </p>
          )}
        </div>
      )}
      <UsersClient data={data} invitations={invitations} />
    </>
  );
}
