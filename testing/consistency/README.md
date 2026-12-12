# Consistency check

Read-only test that every page shows the same numbers and that those numbers follow the
documented formulas. Run it after any change to scoring, ROI, compliance or task logic,
and after any database migration that touches tasks or answers.

```bash
npm run check:consistency            # PASS/FAIL summary, exit 1 on failure
node testing/consistency/check.mjs --verbose   # list every check
node testing/consistency/check.mjs --values    # also print the compared figures (customer data!)
```

Needs `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (read from `.env` / `.env.local`).
Orgs are shown only as `org #n`.

**Per org (latest assessment)**, re-derived independently from raw rows + `ref_constants`:
- compliance % (yes + ½ partial over applicable questions; unanswered = gap) = `compliance_summary()`
- breach cost = per-record × industry factor × FX × records (capped), and the stored figure matches
- fines = framework ceiling × gap (+ GDPR when EU data); min = 40% of max; exposure = breach + fines
- ROI: investment from open tasks × effort cost × size + 3 yrs upkeep; benefits = ALE reduction × 3;
  breakdowns sum to totals; net, ROI % and payback follow; no open tasks → no ROI shown
- risk total = sum of components; band matches the number; gap component uses applicable frameworks only
- latest score history entry = current score

**Code**: no page hard-codes breach/fine figures, and no dashboard query recounts compliance answers
itself (they must use the shared database functions).

A failure on stored figures usually means something changed tasks or answers without recalculating
(e.g. a migration) — rerun `calculate_financial_impact` / `rescore_owner` for that org.
