export const COOKBOOK_PAYROLL_AGI_MD = `# Cookbook: run payroll and generate the AGI XML

> Drive a Swedish salary run from draft to booked, then generate the arbetsgivardeklaration på individnivå (AGI) XML for manual submission to Skatteverket. Five-step lifecycle, every state transition idempotent and dry-runnable (generate-agi is idempotent but not dry-runnable).

This is the operational companion to the [Salary-runs reference](/docs/api/reference/salary-runs). The whole lifecycle is API-callable end-to-end: create the run, attach employees (\`POST /salary-runs/{id}/employees\`), add manual payslip lines if needed, calculate, approve, mark paid, book, generate AGI. Per-employee results are readable via \`GET /salary-runs/{id}/employees\` (list) and \`GET /salary-runs/{id}/employees/{employeeId}\` (payslip detail incl. line items and the step-by-step calculation breakdown); the rendered payslip PDF is at \`GET /salary-runs/{id}/payslips/{employeeId}/pdf\`.

## What you'll need

- A **live** API key with \`payroll:read\` AND \`payroll:write\` scopes. A test key (\`gnubok_sk_test_*\`) only previews: every write that supports a dry run is forced into one, and a write without dry-run support answers \`403 TEST_KEY_WRITE_BLOCKED\`, so it cannot run this flow. \`payroll:write\` is required for every state transition; \`payroll:read\` covers the read paths plus the elevated-scope gate on the webhook \`salary_run.*\` subscription.
- At least one employee on file with the payroll fields set (\`monthly_salary\` or \`hourly_rate\`, \`tax_table_number\`, \`tax_column\`, \`f_skatt_status\`). \`GET /employees\` masks personnummer to \`ÅÅÅÅMMDDXXXX\`; \`GET /employees/{id}\` returns the full value (deliberate drill-in, GDPR Art.5(1)(c)).
- An open fiscal period covering the salary date.

## 1. Create a salary run (draft)

\`POST /salary-runs\` opens an **empty** run in \`draft\` status: it takes only the period + payment metadata (\`period_year\`, \`period_month\`, \`payment_date\`, optional \`voucher_series\` and \`notes\`). Attach each employee with \`POST /salary-runs/{id}/employees\` (body \`{ "employee_id": "..." }\`, plus \`hours_worked\` for hourly staff) before you \`:calculate\`. The attach snapshots the employee's pay config onto the run and seeds the base salary line; one-off components (bonus, deduction, reimbursement) go through \`POST /salary-runs/{id}/employees/{employeeId}/lines\` while the run is still a draft. Line edits never recompute tax: always \`:calculate\` afterwards.

\`\`\`bash
curl "https://app.accounted.se/api/v1/companies/$COMPANY_ID/salary-runs" \\
  -H "Authorization: Bearer gnubok_sk_..." \\
  -H "Idempotency-Key: $(uuidgen)" \\
  -H "Content-Type: application/json" \\
  -d '{
    "period_year": 2026,
    "period_month": 5,
    "payment_date": "2026-05-25",
    "voucher_series": "L"
  }'
\`\`\`

Response:

\`\`\`json
{
  "data": {
    "id": "run_...",
    "status": "draft",
    "period_year": 2026,
    "period_month": 5,
    "payment_date": "2026-05-25",
    "voucher_series": "L",
    "total_gross": 0,
    "total_tax": 0,
    "total_net": 0,
    "total_avgifter": 0,
    "total_employer_cost": 0
  }
}
\`\`\`

Totals are 0 until you calculate.

## 2. Calculate (math + draft → review)

\`POST /salary-runs/{id}/calculate\` runs the full Swedish tax engine: skattetabell lookup per employee, sociala avgifter at the current rate (31.42% for 2026 and 2027), age-adjusted reductions per Prop. 2025/26:66 (the youth-reduction band is **18-22 years old at the start of the year**: employees **born 2003-2007** for 2026 and **born 2004-2008** for 2027, NOT a blanket "under-25", on pay from 1 April 2026 to 30 September 2027; the elder reduction applies at **67+ from 2026**, not 66+), förmånsbeskattning, semesterlöneskuld, OB-tillägg, traktamente.

\`\`\`bash
curl -X POST "https://app.accounted.se/api/v1/companies/$COMPANY_ID/salary-runs/$SR_ID/calculate" \\
  -H "Authorization: Bearer gnubok_sk_..." \\
  -H "Idempotency-Key: $(uuidgen)"
\`\`\`

Response transitions \`draft → review\`:

\`\`\`json
{
  "data": {
    "id": "run_...",
    "status": "review",
    "period_year": 2026,
    "period_month": 5,
    "total_gross":          80000.00,
    "total_tax":            24300.00,
    "total_net":            55700.00,
    "total_avgifter":       25136.00,
    "total_employer_cost": 105136.00,
    "warnings": []
  }
}
\`\`\`

The \`warnings\` array surfaces non-blocking issues (Skatteverket tax-table fallback, läkarintyg day-8 / Försäkringskassan day-15 transitions, F-skatt \`not_verified\` employees); the run still advances to \`review\`. Per-employee figures are not returned inline: read them from the run detail or the salary-journal report.

The \`review\` status is a soft hold: the math is done but no journal entries are posted yet. Treat this as the human-review step.

## 3. Approve (review → approved)

\`POST /salary-runs/{id}/approve\` validates and locks the run for payment. \`PATCH\` on a salary run is **draft-only** (\`SALARY_RUN_PATCH_NOT_DRAFT\`): once a run leaves \`draft\` it can no longer be edited. \`POST /salary-runs/{id}/unapprove\` takes an approved run back to review and \`POST /salary-runs/{id}/revert\` a run in review back to draft; a booked run is corrected with \`POST /salary-runs/{id}/correct\` (storno, then a correction run).

\`\`\`bash
curl -X POST "https://app.accounted.se/api/v1/companies/$COMPANY_ID/salary-runs/$SR_ID/approve" \\
  -H "Authorization: Bearer gnubok_sk_..." \\
  -H "Idempotency-Key: $(uuidgen)"
\`\`\`

Response shows \`status: 'approved'\` plus a \`warnings\` array. The endpoint validates every employee on the run and returns **all** problems at once (not just the first):
- Bank details present: \`clearing_number\` AND \`bank_account_number\` (required for the transfer)
- \`calculation_breakdown\` populated (proves \`:calculate\` has run)

Missing email is a **non-blocking warning** (lönebesked can't be sent automatically) and does not fail approval. Validation failures return \`SALARY_RUN_APPROVE_VALIDATION_FAILED\` with the full \`issues\` list (and any \`warnings\`) in \`details\`. A non-\`review\` run returns \`SALARY_RUN_APPROVE_NOT_REVIEW\`.

## 4. Pay, then mark paid (approved → paid)

The bank file comes from the API too. \`POST /salary-runs/{id}/payment-file\` with \`{ "format": "pain001" }\` (or \`"bg_lb"\`; omitted = the company's \`preferred_payment_format\`) returns the ISO 20022 pain.001 XML inline as \`data.content\` with a \`data.filename\`, plus the employee count, the total, \`data.paying_account\` and any warnings. A pain.001 pays from the account the salary is booked on: a booked run's verifikat account, otherwise the company's primary bank account, which \`:book\` will credit (\`data.paying_account\` names it). It needs that account's IBAN and a BIC (bankgiro for LB) and each employee's clearing and account number, and the run must be approved. Write the content to disk and upload it in the bank's file channel; generating it does not change the run's state. Dry-run it first to see the preview without stamping the run.

A company with bank payments switched on can pay from Accounted instead: \`POST /salary-runs/{id}/payment-orders\` with a \`cash_account_id\` from \`GET /payment-orders/availability\` drafts one bank payment per employee. Approve the drafts with \`POST /payment-orders/approve\` (these two need \`suppliers:read\` and \`suppliers:write\`); a person signs them with BankID, and an approved run moves to paid by itself once the bank has executed every payment. Use one or the other, never both.

After the bank transfer settles (or you mark it on the same day for cash-method shops), tell Accounted:

\`\`\`bash
curl -X POST "https://app.accounted.se/api/v1/companies/$COMPANY_ID/salary-runs/$SR_ID/mark-paid" \\
  -H "Authorization: Bearer gnubok_sk_..." \\
  -H "Idempotency-Key: $(uuidgen)"
\`\`\`

This step records the payment event but does NOT post the journal entry yet: that's step 5. The split is deliberate: the \`mark-paid\` step gives integrators a hook to confirm the bank-side leg landed before locking the GL side. The body is optional: \`paid_at\` is stamped server-side to the current UTC timestamp (the API does not accept a body-supplied date, to keep the BFL audit trail clean). A run whose \`payment_date\` is after today needs \`{ "confirm_payment_date_ahead": true }\` here and on \`:book\`, else \`422 SALARY_RUN_PAYMENT_DATE_AHEAD_UNCONFIRMED\`.

## 5. Book (paid → booked)

\`POST /salary-runs/{id}/book\` is the engine-touching step. It posts **1-4 verifikationer** (none for a nollkörning): the salary entry, the avgifter entry when the run has arbetsgivaravgifter, plus a semesterlöneskuld-accrual entry and/or a löneväxling-pension entry when those apply. Every entry is validated before the first is posted:

- Verifikation 1: Bruttolön: debit → 7210 / 7010 / 7220 / 7240 (Löner tjänstemän / kollektivanställda / företagsledare / styrelsearvoden, by \`employment_type\` and the employee's \`personnel_category\`), credit → 2710 (Personalskatt, avdragen skatt) + the company's primary bank account (utbetalning: the ledger account of its primary cash account, 1930 for a company that never changed it)
- Verifikation 2: Arbetsgivaravgifter: debit → 7510 (Lagstadgade sociala avgifter, exact öre), credit → 2731 (Avräkning sociala avgifter: whole kronor, the amount Skatteverket computes from the declared underlag and draws) + 3740 (Öres- och kronutjämning: the remainder, when the exact cost differs)
- Verifikation 3 (if semesterlöneskuld): debit → 7290 / 7090 (Förändring semesterlöneskuld, tjänstemän / kollektivanställda) + 7519 (sociala avgifter på semester), credit → 2920 (Upplupna semesterlöner) + 2940 (Upplupna sociala avgifter)
- Verifikation 4 (if löneväxling): debit → 7410 (Pensionsförsäkringspremier) + 7533 (Särskild löneskatt på pensionskostnader), credit → 2740 (Skuld pensionsförsäkringar) + 2514 (Beräknad särskild löneskatt); pension = löneväxling × 1.058

The 2731 series is the **employer-contributions-payable** liability per BAS 2026: not to be confused with 2615 (utgående moms vid import, unrelated to payroll). The arbetsgivardeklaration cycle posts the payable on book day and clears it via 1930 when the bank transfer to Skatteverket settles.

\`\`\`bash
curl -X POST "https://app.accounted.se/api/v1/companies/$COMPANY_ID/salary-runs/$SR_ID/book" \\
  -H "Authorization: Bearer gnubok_sk_..." \\
  -H "Idempotency-Key: $(uuidgen)"
\`\`\`

Response:

\`\`\`json
{
  "data": {
    "id": "run_...",
    "status": "booked",
    "booked_at": "2026-05-26T09:15:00Z",
    "booked_by": "user_...",
    "salary_entry_id": "je_salary...",
    "avgifter_entry_id": "je_avg...",
    "vacation_entry_id": "je_vac...",
    "pension_entry_id": null,
    "entry_ids": ["je_salary...", "je_avg...", "je_vac..."]
  },
  "meta": {
    "request_id": "req_...",
    "api_version": "2026-05-12",
    "audit": {
      "voucher_number": "L2026-0023",
      "voucher_url": "/api/v1/companies/.../journal-entries/je_salary...",
      "immutable_at": "2026-05-26T09:15:00Z"
    }
  }
}
\`\`\`

If \`book\` fails partway (e.g. period locked while waiting for the bank-side confirmation), a refusal found in validation posts nothing: the state stays at \`paid\` and the response carries the \`PERIOD_LOCKED\` error code with the offending period. After a transient failure partway through posting, call \`:book\` again: it adopts the vouchers already posted instead of posting them twice.

## 6. Generate the AGI XML

\`POST /salary-runs/{id}/generate-agi\` produces the arbetsgivardeklaration på individnivå XML for the period. Skatteverket requires AGI monthly; the XML is embedded in the JSON response: no separate file endpoint.

\`\`\`bash
curl -X POST "https://app.accounted.se/api/v1/companies/$COMPANY_ID/salary-runs/$SR_ID/generate-agi" \\
  -H "Authorization: Bearer gnubok_sk_..." \\
  -H "Idempotency-Key: $(uuidgen)"
\`\`\`

Response:

\`\`\`json
{
  "data": {
    "agi_declaration_id": "agi_...",
    "period_year": 2026,
    "period_month": 5,
    "employee_count": 2,
    "is_correction": false,
    "totals": {
      "totalTax": 24300.00,
      "totalAvgifterBasis": 80000.00,
      "totalAvgifterAmount": 25136.00,
      "avgifterByCategory": { "standard": { "basis": 80000.00, "amount": 25136.00 } }
    },
    "xml": "<?xml version=\\"1.0\\" encoding=\\"UTF-8\\"?><Skatteverket omrade=\\"Arbetsgivardeklaration\\">…</Skatteverket>",
    "xml_filename": "AGI_5566778899_202605.xml"
  }
}
\`\`\`

Save the XML to disk and upload it to **Skatteverket Mina Sidor → Tjänster → Arbetsgivardeklaration**. Mina Sidor accepts the file directly; no manual transcription needed. (Direct API submission requires BankID and goes through the \`skatteverket\` extension, not the public REST API.)

Generating the XML stamps \`agi_generated_at\` on the salary run and emits an \`agi.generated\` event. There is no public endpoint to store a Skatteverket confirmation number back on the run: track the submission reference in your own system.

## Avvikelseperiod: deviations from the previous month

Most Swedish payrolls pay the fixed salary for the current month and take the deviations (sjukfrånvaro, VAB, föräldraledighet, tjänstledighet, worked hours for hourly staff, OB) from the **previous** month, because the current month's calendar is not complete on pay day. The run carries that window as \`deviation_period_start\` / \`deviation_period_end\`; \`:calculate\` reads \`salary_absence_days\` and \`salary_worked_days\` from it, and the AGI frånvarouppgifter follow the same window.

- **Company default**: \`salary_deviation_period\` in the company's payroll settings (\`same_month\` by default, \`previous_month\` for the setup above). Set it once, before the first run: the dashboard, the MCP tool and \`POST /salary-runs\` all resolve it when no dates are passed. The new run's window starts the day after the previous month's run stopped reading. After a switch from \`previous_month\` to \`same_month\` it also reads the days between. After a switch from \`same_month\` to \`previous_month\` it reads no deviations: the previous run already read its month, so the window is empty (\`deviation_period_start\` the day after \`deviation_period_end\`), the run pays the fixed salary, and the next run reads this month.
- **Per run**: pass both \`deviation_period_start\` and \`deviation_period_end\` (ISO dates, at most 62 days) on \`POST /salary-runs\`. Explicit dates win over the setting.

\`\`\`json
{
  "period_year": 2026,
  "period_month": 9,
  "payment_date": "2026-09-25",
  "deviation_period_start": "2026-08-01",
  "deviation_period_end": "2026-08-31"
}
\`\`\`

Register the absence on the dates it happened (\`PUT /employees/{id}/absence\` with the real August dates); the September run picks them up. A day that becomes known only after its run was paid or its AGI filed is a late day: register it on its real date with \`carried_to_run_id\` = the next ordinary run that is neither paid nor declared, a draft with the employee on it. That run deducts it and its AGI carries the frånvarouppgift; the paid run is not corrected for it. The window is snapshotted on the run, so changing the setting later never moves an already-calculated run. A window that overlaps another live run of the company is refused with \`409 SALARY_RUN_DEVIATION_PERIOD_OVERLAP\` (the same sick day would otherwise be deducted twice), and one date without the other, or an inverted or over-long window, with \`400 SALARY_RUN_DEVIATION_PERIOD_INVALID\`. The one inverted window accepted is the empty one, start the day after end: the run reads no deviations.

## State machine summary

\`\`\`
draft ──calculate──► review ──approve──► approved ──mark-paid──► paid ──book──► booked ──generate-agi──► (AGI XML)
\`\`\`

Each transition is idempotent on \`Idempotency-Key\`. Retrying a transition that has already completed returns the same response with \`Idempotent-Replayed: true\`. Failed transitions don't advance the state: fix and retry.

## Förmånsbeskattning

When an employee has bilförmån / fri kost / friskvård, the förmånsvärde is configured on the employee's benefit records: it is **not** passed on the run-creation request (\`POST /salary-runs\` takes only period + payment metadata). When you \`:calculate\`, the engine adds the förmånsvärde to bruttolön for the avgifts-basis (2731) and produces a separate förmåner line on the AGI. A \`car\` benefit's \`monthly_value\` follows Skatteverkets schablon for 2026; supply the figure directly: the API does not compute it from car make / model / year.

## Common pitfalls

- **\`PATCH\`/\`DELETE\` are draft-only.** Both require \`draft\` status (\`SALARY_RUN_PATCH_NOT_DRAFT\` / \`SALARY_RUN_DELETE_NOT_DRAFT\`). Take a run back first (\`:unapprove\` from approved to review, \`:revert\` from review to draft); a booked run is corrected with \`:correct\` (storno, then a correction run), not by editing or deleting.
- **AGI period vs run period.** The AGI declares pay for the month it is paid out (kontantprincipen), which is not always the run's \`(period_year, period_month)\`. The month is read from the run's \`payment_date\`, so that date has to be the day the pay is paid out: \`:mark-paid\` does not change it. A run for May with \`payment_date\` 2026-06-02 is declared in the June AGI, due in July. \`period_year\` and \`period_month\` in the \`generate-agi\` response name the month declared.
- **Absence registered in the pay month but the run reads the previous month.** With \`previous_month\` (or explicit dates), September's run deducts August's absence only. Days registered in September land on the October run. Check \`deviation_period_start\`/\`deviation_period_end\` on the run before you register.
- **F-skatt verification is the integrator's job.** The API trusts \`employee.f_skatt_status\` (\`a_skatt\` | \`f_skatt\` | \`fa_skatt\` | \`not_verified\`) to be in sync with the employee's live Skatteverket registration. A wrong status produces a non-compliant AGI; check the F-skattsedel before payroll runs. \`not_verified\` employees are surfaced as a non-blocking warning on \`:calculate\` (30% skatteavdrag and full avgifter are applied until verified).
- **Sociala avgifter age reduction.** Per Prop. 2025/26:66, employees who are **18-22 years old at the start of the income year (born 2003-2007 for 2026, 2004-2008 for 2027)** AND employees who **have turned 67 at the start of the income year (born 1958 or earlier for 2026, 1959 or earlier for 2027)** get reduced satser; the youth reduction covers pay from 1 April 2026 to 30 September 2027. The "at the start of" boundary matters: a 66-year-old whose 67th birthday falls in February 2027 does NOT qualify for the elder reduction in 2027. The engine derives age from the employee's personnummer (the leading birthdate digits: there is no separate \`birthdate\` field) and applies the correct sats automatically: don't override unless you've consulted [Skatteverkets table](https://www.skatteverket.se/foretagochorganisationer/skatter/arbetsgivareochinkomstuppgifter/arbetsgivaravgifteroch_skatteavdrag.4.18e1b10334ebe8bc80003392.html). The old "under 26" rule from 2024 does NOT apply for 2026 and later.
- **Bruttolöneavdrag vs nettolöneavdrag order.** Bruttolöneavdrag reduces both lön och avgifter; nettolöneavdrag only affects the employee's payout. Pass either explicitly in the run; don't mix them.

## Next steps

- **[Set up webhooks](/docs/api/cookbook/webhooks)**: subscribe to \`salary_run.booked\` and \`agi.generated\` events to drive downstream payroll integrations.
- **[Year-end closing](/docs/api/cookbook/year-end-closing)**: payroll's annual cap is the kontrolluppgift season (january of the following year).
- **[Onboard a payroll customer](/docs/api/cookbook/onboard-payroll-customer)**: the operator-side setup (payroll settings, employees, cutover balances) and the monthly input loop (absence, worked days).
- **[Salary-runs reference](/docs/api/reference/salary-runs)**: every parameter, every error code.
`
