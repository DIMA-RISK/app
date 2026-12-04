# DIMA Risk — Risk & ROI Methodology

Every formula in the scoring model, and where it lives in code. Two implementations exist and must stay in sync:
- **Persisted** scores → Postgres functions in `schema_migration.sql` (`calculate_risk_score`, `calculate_financial_impact`).
- **Live** priority/ROI → `app/dashboard/_lib/ale.ts` (pure functions), used by `getActionPlanData` and the UI.

The **ROI test harness** (`testing/roi-harness/`) independently re-derives these and diffs them against the app's output.

---

## 1. Risk Score (0–100) — `calculate_risk_score`, ADDENDUM 17

Four components, each capped at 25, summed into `total_score`. (Column names in `risk_scores` are generic; the mapping is:)

| Component | Column | Formula |
|---|---|---|
| **Data Volume** | `exposure_score` | `LEAST(25, patient_records/10000 + data_storage_gb/100)` |
| **Data Sensitivity** | `impact_score` | `LEAST(25, sensitivity_level×3 + (health?8) + (financial?5) + (pii?4))` |
| **Third-Party Access** | `control_score` | `LEAST(25, vendor_count×2 + max_access_level×3 + vendor_data_share_pct/4)` |
| **Compliance Gap** | `likelihood_score` | `(gap_combined / 100) × 25` (see §2) |

**Risk band:** `total ≥ 80` critical · `≥ 60` high · `≥ 40` medium · else low.

## 2. Compliance Gap (the "Option C" 4-framework model)

1. **Questionnaire gap** for the assigned framework — *unanswered questions count as gaps*:
   `applicable = (count of v_session_questions) − na_count`
   `q_gap% = 100 − ((yes + 0.5×partial) / applicable) × 100`  (50 if applicable = 0)
2. **4-framework average** — ISO 27001, GDPR, HIPAA, PIPEDA. The org's *assigned* framework uses `q_gap%`; the others use their `critical_controls` gap = `missing / total × 100` (a control with no "present" response counts as missing). `gap_avg = (iso + gdpr + hipaa + pipeda) / 4`.
3. **EWNAF scan blend** (only if a scan score exists):
   `defense = clamp(0,100, 100 − score.overall×2 − high_risk_count×15)`
   `gap_combined = 0.6 × gap_avg + 0.4 × (100 − defense)` — else `gap_combined = gap_avg`.

## 3. Maturity — `maturity_scores`
Per domain: `raw_score = 100 × (yes / non-na answered)`; `maturity_level` 1–5 (Initial→Optimized) by thresholds 0/25/50/75/90%.

---

## 4. Financial Impact & 3-Year ROI — `calculate_financial_impact`, ADDENDUM 24

**Gap (financial):** `failed / answered × 100`, where `failed = no + partial`, `answered = non-na`. *(Note: a different denominator than the risk-score gap — financial gap excludes unanswered.)*

**Breach cost:** `records_at_risk × per_record`
- `records_at_risk = patient_records_count × vendor_data_share_pct/100`
- `per_record` = **$10.93** health · **$5.85** financial · **$4.35** general PII (IBM 2024)

**Regulatory fines — flat statutory tiers, gap-scaled (ADD.21), GDPR gated (ADD.24):**
- Assigned framework: HIPAA → `1,500,000 × gap/100`; PIPEDA → `100,000 × gap/100`; else 0
- **GDPR overlay** `2,000,000 × gdpr_gap/100` — added **only if** `organizations.processes_eu_data = true` **or** the assigned framework is GDPR. (This is why a PIPEDA-only org correctly caps at $100K.)
- `fine_max = assigned + gdpr_overlay`; `fine_min = 0.4 × fine_max`

**3-Year investment** (only computed when `annual_revenue` is set):
- `size_mult`: enterprise 2.5 · large 1.8 · medium 1.3 · small 1.0 · micro 0.7
- `tech_infra = (35,000 + 715,000 × risk/100) × size_mult`
- `prof_services = (20,000 + 480,000 × risk/100) × size_mult`
- `training = min(250 × employee_count, 0.02 × annual_revenue)` ← the 2%-of-revenue cap (ADD.22)
- `maintenance = 0.15 × (tech_infra + prof_services) × 3`
- `investment = tech_infra + prof_services + training + maintenance`

**3-Year benefits:**
- `breach_avoidance = 0.75 × breach_cost`
- `fine_avoidance = 0.85 × fine_max`
- `continuity = 1.5% × revenue × 3` · `reputation = 1% × revenue × 3` · `efficiency = 0.5% × revenue × 3`
- `insurance = 75,000 × (size_mult / 2.5)`
- `compliance = 75,000 + 75,000 × risk/100`

**Outputs:** `net_benefit = benefits − investment` · `roi_pct = net/investment × 100` · `payback_months = investment / (benefits / 36)`.

---

## 5. ALE / Priority engine — `app/dashboard/_lib/ale.ts`

Per-gap dollar quantification (CEO "DIMA Risk KPI Library v1.0" methodology). All constants are labelled in the file as CEO-confirmed or launch-default.

**Constants**
```
ARO_BASE          phi_breach .35 · ransomware .625 · insider .53 · legacy .45 · third_party .33 · mobile_byod .505
EXPOSURE_FACTOR   by sensitivity level: 1→.05  2→.10  3→.25  4→.50  5→.80
SENSITIVITY_WEIGHT  1→.3  2→.4  3→.6  4→1.0  5→1.5     (aligned to the workbook)
MATURITY_WEIGHT     1→2.0  2→1.5  3→1.0  4→.6  5→.3
BASE_CONTROL_EFFORT  Low/quick-win 1 · Medium 2 · High/complex 3
maturityReduction%  0.2 × (level − 1)   → L1 0% … L5 80%
```

**Layer 1 — ALE**
- `assetValue = records_at_risk × per_record`  (platform-derived, not a guessed constant)
- `SLE = assetValue × EXPOSURE_FACTOR(sensitivityLevel)`
- `aleForThreat = SLE × ARO_BASE[threat]`  (threat mapped from the task's title/category)
- `orgALE = Σ aleForThreat over all threats`
- *(Maturity-scaling of ARO was considered but deferred — it would double-count with Maturity Weight below.)*

**Layer 2 — Gap Exposure $** = `ALE × gap% × sensitivityWeight`  → the "gap closed → $X eliminated" figure.

**Layer 3 — Priority Score** (the Action Plan's dollar-driven sort key):
```
Priority = (ALE × gap% × sensitivityWeight × maturityWeight) ÷ adjustedEffort
adjustedEffort = BASE_CONTROL_EFFORT × (1 − maturityReduction%)
```
*(Maturity intentionally appears twice — as Maturity Weight and inside effort reduction — per the CEO's worked examples. Gap Score is `missing/total × 100`, the ×100 form.)*

---

## 6. ROI classification & Mandatory override — `ale.ts`, CEO ROI-transparency spec

Negative ROI is **never hidden** — it's classified. `ratio = 1 + ROI%/100` (avoided loss per $1 spent, i.e. X:1):

| Ratio | Band | Indicator | Label |
|---|---|---|---|
| ≥ 5:1 | High return | ✅ | Strong business case |
| 3–5:1 | Acceptable return | ✅ | Justified |
| 1–3:1 | Low return | ⚠️ | Optimise cost or approach |
| 0–1:1 | Marginal | ⚠️ | Compliance-driven or defer |
| ≤ 0 | Loss on paper | 🔴 | Mandatory override or defer |

**Roadmap recommendation** (`roadmapRecommendation`), default threshold 1:1:
- `mandatory = true` → **Implement** (ROI shown for information only)
- else `ratio ≥ 1` → **Proceed**
- else → **Defer or descope**

**Sensitivity analysis** (shown when ratio < 3): prompts the CFO on what would move the case — revalidate ALE, challenge the remediation cost, consider partial remediation, or approve-with-cost-review if mandatory.

Surfaces: the **Executive Summary ROI card** (classification + ratio + sensitivity) and the **Risk Register** (per-entry Mandatory flag + recommendation column).

---

## 7. KPIs & RAG — KPI dashboard

Computed KPIs: Board Risk Oversight % (ISO 31000), Risk Appetite Adherence % (ISO 31000), Control Maturity avg + MTTD critical/high (NIST NRF). Manual KPIs come from `kpi_definitions`.

**RAG bands** (achievement vs target): `≥110%` Exceeds · `90–110%` Meets · `70–89%` Below · `<70%` Critical.

The KPI page shows a **block per framework the org actually uses** (assigned framework always; ISO 31000 / NIST NRF only when tagged) + a **CEO Dashboard** roll-up tile.

---

## 8. Pending methodology decisions (await CEO confirmation)
- Confirm the Sensitivity-Weight alignment to the workbook (L3=0.6/L4=1.0/L5=1.5) vs the earlier text values.
- Curated KPI-name list per framework (currently a starter set in `KpiClient.tsx`).
- Mandatory Y/N per catalog control (currently a per-entry toggle, default off) + confirm the 1:1 proceed/defer threshold.
