"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { signIn } from "./actions";
import styles from "./login.module.css";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);

    let res: { error?: string };
    try {
      res = await signIn(email, password);
    } catch {
      res = { error: "Could not reach the server. Check your connection and try again." };
    }

    if (res.error) {
      setError(res.error);
      setLoading(false);
      return;
    }

    router.push("/welcome");
    router.refresh();
  }

  return (
    <main className={styles.container}>
      <div className={styles.card}>
        <img src="/img/logo.svg" alt="DIMA Risk" className={styles.logo} />
        <h1 className={styles.title}>Log In</h1>

        <form onSubmit={handleSubmit}>
          <div className={styles.inputGroup}>
            <label className={styles.label}>Email</label>
            <input
              type="email"
              className={styles.input}
              placeholder="name@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </div>

          <div className={styles.inputGroup}>
            <label className={styles.label}>Password</label>
            <input
              type="password"
              className={styles.input}
              placeholder="••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
            <p style={{ textAlign: "right", marginTop: "0.5rem" }}>
              <a href="/forgot-password" className={styles.link} style={{ fontSize: "0.82rem" }}>
                Forgot password?
              </a>
            </p>
          </div>

          {error && <p className={styles.error}>{error}</p>}

          <button type="submit" className={styles.loginButton} disabled={loading}>
            {loading ? "Signing in…" : "Log In"}
          </button>

          <p className={styles.registerLink}>
            Don&apos;t have an account?{" "}
            <a href="/register" className={styles.link}>Create one</a>
          </p>
        </form>
      </div>
    </main>
  );
}
