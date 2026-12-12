"use client";

import React, { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { COUNTRY_LIST, CA_PROVINCES, type CountryOption } from "../../utils/countries";
import { createClient } from "../../utils/supabase/client";
import { scanTargetOrNull, ValidationError } from "../../utils/validate";
import { completeOrgRegistration, redeemBetaCode, releaseBetaCode } from "./actions";
import { scanAuthorizationStatement } from "../../utils/scanAuth";
import styles from "./register.module.css";

function codeToFlagEmoji(countryCode: string): string {
  return countryCode
    .toUpperCase()
    .replace(/./g, (char) => String.fromCodePoint(127397 + char.charCodeAt(0)));
}

function RegisterForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [countrySearch, setCountrySearch] = useState("");
  const [selectedCountry, setSelectedCountry] = useState<CountryOption | null>(null);
  const [province, setProvince] = useState("");
  const [ipValue, setIpValue] = useState("");
  const [isCountryOpen, setIsCountryOpen] = useState(false);
  const countryFieldRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [inviteCode, setInviteCode] = useState(searchParams.get("code") ?? "");

  const filteredCountries = useMemo(() => {
    const query = countrySearch.trim().toLowerCase();
    if (!query) return COUNTRY_LIST;
    return COUNTRY_LIST.filter((c) => c.label.toLowerCase().includes(query));
  }, [countrySearch]);

  useEffect(() => {
    function handleOutsideClick(event: MouseEvent) {
      if (countryFieldRef.current && !countryFieldRef.current.contains(event.target as Node)) {
        setIsCountryOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, []);

  function handleCountrySelect(country: CountryOption) {
    setSelectedCountry(country);
    setCountrySearch(country.label);
    setIsCountryOpen(false);
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    if (selectedCountry?.value === "CA" && !province) {
      setError("Please select your province or territory.");
      return;
    }
    if (!selectedCountry) {
      setError("Please select a country.");
      return;
    }

    const form = event.currentTarget;
    const data = new FormData(form);
    const password = data.get("password") as string;
    const confirm = data.get("confirmPassword") as string;

    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }

    let orgIp: string | null = null;
    try {
      orgIp = scanTargetOrNull(data.get("orgIp"));
    } catch (e) {
      setError(e instanceof ValidationError ? e.message : "Invalid network IP address.");
      return;
    }
    // Scanning an IP needs a signed authorization from someone at the organization.
    const scanAuthName = String(data.get("scanAuthName") ?? "").trim();
    const scanAuthTitle = String(data.get("scanAuthTitle") ?? "").trim();
    if (orgIp && (data.get("scanAuthAgree") !== "yes" || scanAuthName.length < 3)) {
      setError("To scan your network IP, tick the authorization box and type your full name — or leave the IP empty.");
      return;
    }

    setLoading(true);

    const email = data.get("organizationEmail") as string;

    const { error: codeError } = await redeemBetaCode(inviteCode, email);
    if (codeError) {
      setError(codeError);
      setLoading(false);
      return;
    }

    const supabase = createClient();

    const { data: signUpData, error: signUpError } = await supabase.auth.signUp({
      email,
      password,
      options: {
        emailRedirectTo: `${window.location.origin}/auth/callback?next=/welcome`,
        // Stored as user_metadata on the auth user — read back after
        // verification (code, magic link, or immediate session) to create the
        // org row. Travels with the user across devices/tabs, unlike
        // sessionStorage or query params.
        data: {
          org_name: data.get("organizationName") as string,
          p_number: data.get("organizationPhone") as string,
          industry: data.get("industry") as string,
          org_country: selectedCountry.value,
          org_province: selectedCountry.value === "CA" ? province : "",
          dba_name: data.get("adminName") as string,
          org_ip: orgIp ?? "",
          scan_auth_name: orgIp ? scanAuthName.slice(0, 120) : "",
          scan_auth_title: orgIp ? scanAuthTitle.slice(0, 120) : "",
        },
      },
    });

    if (signUpError) {
      await releaseBetaCode(inviteCode);
      setError(signUpError.message);
      setLoading(false);
      return;
    }

    if (signUpData.session && signUpData.user) {
      // Confirm-email is disabled on this project — already logged in.
      const { error: err } = await completeOrgRegistration(signUpData.user.id);
      if (err) {
        setError(err);
        setLoading(false);
        return;
      }
      router.push("/welcome");
      return;
    }

    // Brand-new signup pending confirmation: signUp returns a user with an
    // identity. A real code was just emailed → continue to verification.
    if (signUpData.user && (signUpData.user.identities?.length ?? 0) > 0) {
      router.push(`/register/check-email?email=${encodeURIComponent(email)}`);
      return;
    }

    // signUpData.user is null → an account with this email already exists
    // (Supabase hides which, to prevent account enumeration — and so do we: the
    // old public "is this email confirmed?" lookup leaked it). That account was
    // created by an earlier attempt with its own code, so give this code back,
    // and the check-email page tells confirmed users to log in instead.
    await releaseBetaCode(inviteCode);
    router.push(`/register/check-email?email=${encodeURIComponent(email)}`);
  }

  return (
    <main className={styles.page}>
      <section className={styles.card}>
        <header className={styles.header}>
          <img src="/img/logo.svg" alt="DIMA Risk" className={styles.logo} />
          <h1 className={styles.title}>Create Organization Account</h1>
          <p className={styles.subtitle}>Set up your enterprise workspace in a few steps.</p>
        </header>

        <form className={styles.form} onSubmit={handleSubmit}>
          <div className={styles.section}>
            <h2 className={styles.sectionTitle}>Beta Access</h2>
            <div className={styles.orgGrid}>
              <div className={`${styles.field} ${styles.fullWidth}`}>
                <label className={styles.label} htmlFor="inviteCode">Invite Code</label>
                <input id="inviteCode" name="inviteCode" type="text"
                  className={styles.input} placeholder="e.g. A1B2C3D4"
                  value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} required />
                <p className={styles.fieldHint}>
                  DIMA Risk is currently invite-only. Enter the code from your invite email.
                </p>
              </div>
            </div>
          </div>

          <div className={styles.section}>
            <h2 className={styles.sectionTitle}>Organization Info</h2>
            <div className={styles.orgGrid}>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="organizationName">Organization Name</label>
                <input id="organizationName" name="organizationName" type="text"
                  className={styles.input} placeholder="Acme Holdings" required />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="organizationEmail">Email</label>
                <input id="organizationEmail" name="organizationEmail" type="email"
                  className={styles.input} placeholder="contact@acme.com" required />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="organizationPhone">Phone</label>
                <input id="organizationPhone" name="organizationPhone" type="tel"
                  className={styles.input} placeholder="+1 555 0102" required />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="industry">Industry</label>
                <select id="industry" name="industry" className={styles.select} required defaultValue="">
                  <option value="" disabled>Select your industry</option>
                  <option value="Healthcare">Healthcare</option>
                  <option value="Healthtech">Healthtech</option>
                  <option value="Education">Education</option>
                  <option value="Fintech">Fintech</option>
                  <option value="Finance">Finance</option>
                </select>
              </div>

              <div className={`${styles.field} ${styles.fullWidth}`}>
                <label className={styles.label} htmlFor="orgIp">
                  Network IP Address <span className={styles.optional}>(for security scan)</span>
                </label>
                <input id="orgIp" name="orgIp" type="text"
                  className={styles.input} placeholder="e.g. 203.0.113.42"
                  value={ipValue} onChange={(e) => setIpValue(e.target.value)} />
                <p className={styles.fieldHint}>
                  The public IP of your main office network. DIMA will scan it during onboarding to assess your technical controls.
                </p>
                {ipValue.trim() !== "" && (
                  <div style={{ marginTop: "0.75rem", display: "grid", gap: "0.5rem" }}>
                    <p className={styles.fieldHint} style={{ margin: 0 }}>
                      {scanAuthorizationStatement("your organization", ipValue.trim())}
                    </p>
                    <label className={styles.fieldHint} style={{ display: "flex", gap: "0.5rem", alignItems: "flex-start", margin: 0 }}>
                      <input type="checkbox" name="scanAuthAgree" value="yes" />
                      <span>I agree — I am authorized to have this IP scanned.</span>
                    </label>
                    <input name="scanAuthName" type="text" className={styles.input} placeholder="Your full name (signature)" />
                    <input name="scanAuthTitle" type="text" className={styles.input} placeholder="Your title (e.g. IT Manager)" />
                  </div>
                )}
              </div>

              <div className={`${styles.field} ${styles.fullWidth}`}>
                <label className={styles.label} htmlFor="countrySearch">Organization Country</label>
                <div className={styles.countryField} ref={countryFieldRef}>
                  <div className={styles.countryInputWrapper}>
                    <span className={styles.countryFlag}>
                      {selectedCountry ? codeToFlagEmoji(selectedCountry.value) : "🌍"}
                    </span>
                    <input id="countrySearch" name="countrySearch" type="text"
                      value={countrySearch}
                      onChange={(e) => { setCountrySearch(e.target.value); setSelectedCountry(null); }}
                      onFocus={() => setIsCountryOpen(true)}
                      className={styles.input} placeholder="Search country..." autoComplete="off" />
                    <button type="button" className={styles.dropdownToggle}
                      onClick={() => setIsCountryOpen((o) => !o)} aria-label="Toggle country list">▼</button>
                  </div>
                  {isCountryOpen && (
                    <ul className={styles.countryList}>
                      {filteredCountries.length > 0 ? filteredCountries.map((country) => (
                        <li key={country.value}>
                          <button type="button" className={styles.countryOption}
                            onClick={() => handleCountrySelect(country)}>
                            <span className={styles.countryOptionFlag}>{codeToFlagEmoji(country.value)}</span>
                            <span>{country.label}</span>
                          </button>
                        </li>
                      )) : <li className={styles.noResults}>No country found.</li>}
                    </ul>
                  )}
                </div>
              </div>

              {selectedCountry?.value === "CA" && (
                <div className={`${styles.field} ${styles.fullWidth}`}>
                  <label className={styles.label} htmlFor="province">Province or territory</label>
                  <select id="province" className={styles.input} value={province} required
                    onChange={(e) => setProvince(e.target.value)}>
                    <option value="">Select…</option>
                    {CA_PROVINCES.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                  </select>
                  <p className={styles.fieldHint}>Quebec organizations are also subject to Law 25, which carries much higher fines.</p>
                </div>
              )}
            </div>
          </div>

          <div className={styles.section}>
            <h2 className={styles.sectionTitle}>Admin Info</h2>
            <div className={styles.orgGrid}>
              <div className={styles.field}>
                <label className={styles.label} htmlFor="adminName">
                  Admin Name <span className={styles.optional}>(Optional)</span>
                </label>
                <input id="adminName" name="adminName" type="text"
                  className={styles.input} placeholder="Jane Doe" />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="password">Password</label>
                <input id="password" name="password" type="password"
                  className={styles.input} placeholder="••••••••" required />
              </div>

              <div className={`${styles.field} ${styles.fullWidth}`}>
                <label className={styles.label} htmlFor="confirmPassword">Confirm Password</label>
                <input id="confirmPassword" name="confirmPassword" type="password"
                  className={styles.input} placeholder="••••••••" required />
              </div>
            </div>
          </div>

          {error && <p className={styles.errorMsg}>{error}</p>}

          <button type="submit" className={styles.submitButton} disabled={loading}>
            {loading ? "Creating account…" : "Create Account"}
          </button>

          <p className={styles.loginLink}>
            Already have an account?{" "}
            <a href="/login" className={styles.link}>Log in</a>
          </p>
        </form>
      </section>
    </main>
  );
}

export default function RegisterPage() {
  return (
    <Suspense fallback={null}>
      <RegisterForm />
    </Suspense>
  );
}
