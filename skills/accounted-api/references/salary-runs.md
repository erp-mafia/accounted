<!-- GENERATED FILE, do not edit. Source: lib/api/v1 registry + scripts/api-skill/overlays. Regenerate with `npm run apiskill:generate`. -->

# Salary runs endpoints

Swedish payroll runs: create -> calculate -> approve -> payment-file (pain.001 / LB) or payment-orders (draft bank payments, signed with BankID in Accounted) -> mark-paid -> book -> generate-agi (arbetsgivardeklaration), with per-employee payslips, draft-only line edits and :correct (rättelsekörning) for a booked run.

Conventions (auth, envelope, pagination, dry-run, idempotency, standard errors)
are in SKILL.md and are not repeated per endpoint.

### `GET /api/v1/companies/{companyId}/salary-runs`

**List salary runs.**
`scope:payroll:read · risk:low · idempotent`

Returns salary runs in created-first order with their lifecycle status (draft|review|approved|paid|booked|corrected) and denormalised totals. Filters: ?period_year=YYYY, ?status=draft.

**Use when:** You need an overview of payroll activity: for building a list view, finding the current open run, or resolving a salary_run_id before invoking a lifecycle verb.
**Do not use for:** Per-employee details (those live on the detail endpoint). Salary journal report (use GET /reports/salary-journal in Phase 5 PR-3).

**Pitfalls:**
- A company has at most one salary run per (period_year, period_month). The unique constraint is at the DB layer.
- Totals are denormalised: they are 0 until POST /calculate runs.
- `corrected` status is reached via the internal /correct route (not yet exposed on v1): Phase 5 PR-1 ships create/calculate/approve/mark-paid/book/generate-agi only.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `period_year` | query | `number` | no | Only runs for this payroll year (2020-2100). |
| `status` | query | `"draft" \| "review" \| "approved" \| "paid" \| "booked" \| "corrected"` | no | Only runs in this status. |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |

Response `200`:
```ts
{
  data: { id: string, handle?: string, period_year: number, period_month: number, payment_date: string, deviation_period_start: string | null, deviation_period_end: string | null, status: "draft" | "review" | "approved" | "paid" | "booked" | "corrected", voucher_series: string, total_gross: number, total_tax: number, total_net: number, total_avgifter: number, total_employer_cost: number, agi_generated_at: string | null, agi_submitted_at: string | null, approved_at: string | null, paid_at: string | null, booked_at: string | null, created_at: string }[],
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": [
    {
      "id": "run_a8f1…",
      "period_year": 2026,
      "period_month": 5,
      "payment_date": "2026-05-25",
      "status": "draft",
      "voucher_series": "A",
      "total_gross": 0,
      "total_tax": 0,
      "total_net": 0,
      "total_avgifter": 0,
      "total_employer_cost": 0
    }
  ],
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12",
    "next_cursor": null
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary-runs`

**Create a salary run.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Creates a draft salary run for the given period (period_year, period_month). The run starts empty: add employees with POST /salary-runs/{id}/employees, then POST /salary-runs/{id}/calculate. Requires Idempotency-Key. Dry-runnable.

**Use when:** You are starting a new month's payroll. Use dry-run first to validate the period + voucher_series choice without committing.
**Do not use for:** Adding employees to an existing run (POST /salary-runs/{id}/employees).

**Pitfalls:**
- Idempotency-Key is mandatory.
- Duplicate (period_year, period_month) for the same company returns 409 SALARY_RUN_DUPLICATE_PERIOD.
- Avvikelseperiod: absence and worked days are read from deviation_period_start..deviation_period_end, NOT necessarily from the pay month. Omit both to use the company setting (salary_deviation_period: same_month by default, previous_month for "innevarande månads lön, föregående månads avvikelser"), or pass both explicitly. A window that overlaps another live run returns 409 SALARY_RUN_DEVIATION_PERIOD_OVERLAP (the same day would be deducted twice); one date without the other, or a span over 62 days, returns 400 SALARY_RUN_DEVIATION_PERIOD_INVALID.
- period_month is 1-12. The DB CHECK enforces this: a 0 or 13 returns 400 VALIDATION_ERROR before reaching the DB.
- voucher_series omitted: the company's salary series (its voucher series setting for salary_payment, K on the standard set, A when the company has none), the series the dashboard and MCP use. A dry run previews it. Send a letter only to override it for this run.
- A newly-created run has no employees: add them before :calculate, which makes a nollkörning (every total 0) of a run without any.
- Send external_pay_lines set to true when another system already computed the payslip (time reporting, collective-agreement supplements, absence deductions). Such a run seeds no Grundlön or Timlön row and :calculate derives no pay row: send the employee's own monthly_salary or hourly_salary row (several are summed into the base), the absence rows (sick_karens, sick_day2_14, sick_day15_plus, vab, parental_leave, unpaid_leave: negative for a deduction, sick_day2_14 positive for the sjuklön), the övertid and OB rows, the förmåner and standing lines (benefit_*, deductions: the employee's registered ones are not applied on such a run) and any semesterersattning or vacation row as lines (a monthly employee's semesterlöneavdrag as a negative monthly_salary row, obetald semester as a vacation row of category unpaid with the days only, for monthly pay plus a negative unpaid_leave row, the semesterlön as the vacation row's amount); under sammalöneregeln the semesterlön of the rörliga lönedelar is still accrued and paid after the semesterår, or with the final pay (a run whose period end is on or after the employee's employment_end: set it before calculating the final pay), by Accounted, so do not send it unless a central kollektivavtal has it paid with the salary (then send it as a semesterersattning line with settles_variable_vacation_pay: true); Accounted then computes tax, avgifter, vacation accrual, booking and AGI on them. Absence is still registered for AGI frånvarouppgifter, but deducts nothing on such a run. For hourly pay the Timlön rows carry the hours worked only: never pay absent hours as Timlön and deduct them (on procentregeln :calculate refuses for hourly pay any negative sick_day2_14, sick_day15_plus, vab or parental_leave line and negative sick_karens lines that together exceed the day 1-14 sjuklön; a positive one, a repaid karensavdrag, is not counted), send the sjuklön (sick_karens, sick_day2_14) for sick hours, the sjuklön on lost OB and overtime on sick_day2_14 lines too, never as an ob_* or overtime line; Accounted adds the registered semesterlönegrundande absence hours at the timlön to the procentregeln underlag itself. Under sammalöneregeln send every fixed monthly pay component (a personligt tillägg or branschvanetillägg included) as a monthly_salary row: other, overtime, OB, bonus and commission rows are rörlig lön, whose semesterlön Accounted accrues and pays after the semesterår or with the final pay. It cannot be changed after creation; a correction run keeps it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  period_year: number,
  period_month: number,
  payment_date: string,
  voucher_series?: string,
  notes?: string,
  deviation_period_start?: string,
  deviation_period_end?: string,
  external_pay_lines?: boolean
}
```

Example request:
```json
{
  "period_year": 2026,
  "period_month": 5,
  "payment_date": "2026-05-25",
  "voucher_series": "L",
  "deviation_period_start": "2026-04-01",
  "deviation_period_end": "2026-04-30"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    period_year: number,
    period_month: number,
    payment_date: string,
    deviation_period_start: string | null,
    deviation_period_end: string | null,
    status: "draft" | "review" | "approved" | "paid" | "booked" | "corrected",
    voucher_series: string,
    total_gross: number,
    total_tax: number,
    total_net: number,
    total_avgifter: number,
    total_employer_cost: number,
    agi_generated_at: string | null,
    agi_submitted_at: string | null,
    approved_at: string | null,
    paid_at: string | null,
    booked_at: string | null,
    created_at: string,
    external_pay_lines: boolean,
    notes: string | null,
    calculation_params?: unknown,
    updated_at: string
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "id": "run_a8f1…",
    "period_year": 2026,
    "period_month": 5,
    "payment_date": "2026-05-25",
    "deviation_period_start": "2026-04-01",
    "deviation_period_end": "2026-04-30",
    "status": "draft",
    "voucher_series": "L"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/salary-runs/{id}`

**Get a salary run.**
`scope:payroll:read · risk:low · idempotent`

Returns the salary run's lifecycle state, denormalised totals (gross/tax/net/avgifter/vacation/employer_cost), and references to the journal entries it produced (once :book has run).

**Use when:** You have a salary_run_id and need its current status: typically to decide which lifecycle verb to call next, or to display the run header in a UI.
**Do not use for:** Per-employee breakdown: use GET /salary-runs/{id}/employees (list) or /salary-runs/{id}/employees/{employeeId} (payslip detail). Salary journal report: use GET /reports/salary-journal.

**Pitfalls:**
- salary_entry_id / avgifter_entry_id / vacation_entry_id are null until POST /book has run. They reference the journal_entries table.
- total_* fields are 0 until POST /calculate has run.
- total_avgifter and total_employer_cost are before FoU-avdrag and regionalt stöd (in calculation_params: salary_rd_deduction, salary_regional_support). What the company pays is after them: totals.totalAmount of GET /reports/avgifter-basis (the booked runs of a year), or totals.totalAvgifterAmount when POST /salary-runs/{id}/generate-agi writes the run's declaration.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    period_year: number,
    period_month: number,
    payment_date: string,
    deviation_period_start: string | null,
    deviation_period_end: string | null,
    status: "draft" | "review" | "approved" | "paid" | "booked" | "corrected",
    voucher_series: string,
    external_pay_lines: boolean,
    total_gross: number,
    total_tax: number,
    total_net: number,
    total_avgifter: number,
    total_vacation_accrual: number,
    total_employer_cost: number,
    salary_entry_id: string | null,
    avgifter_entry_id: string | null,
    vacation_entry_id: string | null,
    agi_generated_at: string | null,
    agi_submitted_at: string | null,
    calculation_params?: unknown,
    approved_by: string | null,
    approved_at: string | null,
    paid_at: string | null,
    booked_at: string | null,
    booked_by: string | null,
    notes: string | null,
    created_at: string,
    updated_at: string
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "id": "run_a8f1…",
    "period_year": 2026,
    "period_month": 5,
    "payment_date": "2026-05-25",
    "status": "approved",
    "total_gross": 105000,
    "total_tax": -28500,
    "total_net": 76500,
    "total_avgifter": 32991,
    "total_employer_cost": 137991
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/salary-runs/{id}`

**Update a draft salary run.**
`scope:payroll:write · risk:low · idempotent · dry-run`

Updates payment_date, voucher_series, or notes on a draft salary run. ONLY allowed when status === "draft": once :calculate has advanced the run to review, these fields are frozen because they feed into the verifikation that :book will eventually post.

**Use when:** You created a draft, then noticed payment_date should be different (e.g. moved from the 25th to the 23rd) before running :calculate.
**Do not use for:** Changing period_year / period_month (immutable: DELETE the draft and create a new one). Modifying employees in the run (not in v1 PR-1 scope).

**Pitfalls:**
- Returns 400 SALARY_RUN_PATCH_NOT_DRAFT if status !== "draft".
- period_year + period_month are immutable post-create.
- payment_date may fall outside the run's period month (lön i efterskott): the AGI redovisningsperiod follows the payment month (kontantprincipen), so a run for August paid on 25 September is declared for September.
- A correction run whose pay is already declared to Skatteverket cannot move to another payout month: 409 SALARY_CORRECTION_PAYOUT_MONTH_FILED.
- Supplying payment_date clears every roster row's calculation_breakdown, so an already-calculated run must be recalculated before :approve/:book.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ payment_date?: string, voucher_series?: string, notes?: string | null }
```

Example request:
```json
{
  "payment_date": "2026-05-23"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    period_year: number,
    period_month: number,
    payment_date: string,
    deviation_period_start: string | null,
    deviation_period_end: string | null,
    status: "draft" | "review" | "approved" | "paid" | "booked" | "corrected",
    voucher_series: string,
    external_pay_lines: boolean,
    total_gross: number,
    total_tax: number,
    total_net: number,
    total_avgifter: number,
    total_vacation_accrual: number,
    total_employer_cost: number,
    salary_entry_id: string | null,
    avgifter_entry_id: string | null,
    vacation_entry_id: string | null,
    agi_generated_at: string | null,
    agi_submitted_at: string | null,
    calculation_params?: unknown,
    approved_by: string | null,
    approved_at: string | null,
    paid_at: string | null,
    booked_at: string | null,
    booked_by: string | null,
    notes: string | null,
    created_at: string,
    updated_at: string
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "id": "run_…",
    "payment_date": "2026-05-23",
    "status": "draft"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/salary-runs/{id}`

**Delete a draft salary run.**
`scope:payroll:write · risk:low · idempotent · dry-run`

Hard-deletes a salary run. ONLY allowed when status === "draft": once the run has calculated numbers or posted a verifikation, BFL 5 kap immutability applies and storno is the only correction path. CASCADE deletes salary_run_employees and salary_line_items.

**Use when:** You created a run by mistake or want to recreate it with different period_month. Only draft runs can be deleted.
**Do not use for:** Reverting a booked run (POST /salary-runs/{id}/correct). Hiding a run from listings (no soft-delete on this table: drafts are truly removed).

**Pitfalls:**
- Returns 400 SALARY_RUN_DELETE_NOT_DRAFT for any status other than draft.
- A draft can still be held: 409 SALARY_RUN_DELETE_BLOCKED_BY_PAYMENT_FILE, _BY_BANK_PAYMENT or _BY_AGI (made from the run and kept: edit the run instead; an AGI does not change with it, so generate it again, and file it again if it was filed), or _BY_LATE_DAYS (remove those days first).
- Hard delete: the salary_run_employees + salary_line_items rows cascade away.
- Idempotent in the absent-row sense: DELETE on a non-existent id returns 404 SALARY_RUN_NOT_FOUND rather than re-emitting a deletion event.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `204`.

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/approve`

**Approve a reviewed salary run.**
`scope:payroll:write · risk:low · idempotent · dry-run`

Advances a salary run from `review` to `approved` after validating every employee has the data required for the payment step (bank account + clearing number for an employee with a payout) and the booking step (`calculation_breakdown` proves `:calculate` ran). Records the approving user + timestamp. Strict-mode: validation errors return a complete list rather than failing on the first one.

**Use when:** You have a salary run in `review` status and want to authorize it for payment. This is the human (or agent) signoff step before money moves; the verifikation is still pending and won't exist until `:book` runs.
**Do not use for:** Posting journal entries (use `:book` after `:mark-paid`). Reverting an approval (POST /salary-runs/{id}/unapprove while the run is unpaid and its AGI unfiled; call `:correct` once the run is booked).

**Pitfalls:**
- Run must be in `review`: non-`review` runs return 400 SALARY_RUN_APPROVE_NOT_REVIEW.
- Every employee with a payout (net after any tax override > 0) needs a `clearing_number` + `bank_account_number` that name a payable account (clearing 4 digits, or 5 starting with 8; account 5-10 digits without the clearing number). Missing or invalid bank details return 400 SALARY_RUN_APPROVE_VALIDATION_FAILED with the per-employee list; the list names employees, never account numbers. An employee with nothing to pay out (nollkörning, or a net fully used by a nettolöneavdrag) needs none: the payment file has no line for them.
- Every employee on the run needs `calculation_breakdown` populated. If you skipped `:calculate` somehow, approve fails.
- Employees without email get a non-blocking warning (lönebesked can't be sent automatically), and so does an employee whose F-skatt is not verified (30% skatteavdrag and full avgifter apply).
- No period-lock check here: that lives on `:book` where the verifikation is posted. An agent can approve a run whose payment date falls in a now-locked period; `:book` will later refuse.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    status: "approved",
    approved_at: string,
    approved_by: string | null,
    warnings: string[]
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "id": "run_a8f1…",
    "status": "approved",
    "approved_at": "2026-05-14T12:00:00Z",
    "approved_by": "user_b73c…",
    "warnings": [
      "Anna Andersson: E-post saknas, lönebesked kan inte skickas"
    ]
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/book`

**Post the verifikationer for a paid salary run.**
`scope:payroll:write · risk:high · idempotent · dry-run`

Creates 1-4 journal entries (1 if the run pays, withholds or expenses anything: salary brutto/tax/net, so a run whose only amount is a förmånsvärde has none and keeps salary_entry_id null; 2 if the run has any: arbetsgivaravgifter; 3 if applicable: semesterlöneskuld accrual; 4 if applicable: pension + SLP from löneväxling), then advances status `paid` → `booked` with all the entry IDs recorded on the salary_runs row. Strict-mode: any engine failure aborts BEFORE the status flip, and all entries are validated before the first is posted, so a refusal (locked period, missing BAS account, required or archived dimension value, etc.) posts nothing: the run stays in `paid` so the caller can fix the cause and retry. A nollkörning (a run without amounts, with or without employees) posts no entries: it is booked with salary_entry_id null and no audit block, and the AGI nolldeklaration is the period's only artefact.

**Use when:** You've marked a salary run as paid and want to post the BFL-required verifikationer. This is the final lifecycle verb before AGI generation; after :book, the run can no longer be edited and corrections go through POST /salary-runs/{id}/correct (storno, then a correction run).
**Do not use for:** Posting salary entries outside the salary-run lifecycle (use POST /journal-entries directly). Re-booking an already-booked run (returns 400 SALARY_RUN_BOOK_NOT_PAID).

**Pitfalls:**
- Run must be in `paid`: non-`paid` runs return 400 SALARY_RUN_BOOK_NOT_PAID.
- An employee whose net pay is negative (net deductions larger than the pay) returns 400 SALARY_RUN_NEGATIVE_NET_PAY, naming each employee in details.reason; nothing is posted. The dry run answers the same.
- A run with amounts and nobody on it (every employee was removed after the calculation) returns 409 SALARY_RUN_AMOUNTS_WITHOUT_EMPLOYEES; nothing is posted. A person first clicks Ångra betald on the run's page in the app; then POST /unapprove and /revert, add the employees it should pay, or none for a nollkörning, and POST /calculate. The dry run answers the same.
- A bank row that already booked the run's net pay as a personnel cost (the same bank account, the exact net amount, within 7 days of payment_date) returns 409 SALARY_RUN_NET_PAY_BOOKED_FROM_BANK with details.voucher and details.journal_entry_id; nothing is posted, since the salary verifikation would take the net pay out of the bank a second time. Reverse that verifikation, book the run, then link the bank row to the salary verifikation. The dry run answers the same.
- payment_date must fall in an open fiscal period: locked period returns 400 PERIOD_LOCKED with `fiscal_period_id` and a hint of what unlock action is needed.
- A payment_date in the fiscal year right after the latest one, at most three months ahead, creates that year with the booking (the dry run names it in opens_fiscal_year), unless the latest is the company's first, is shorter than twelve months and can be extended. Any other payment_date that no fiscal period covers returns 400 NO_OPEN_PERIOD_FOR_DATE with details.date; nothing is posted and the run stays in `paid`. Create the fiscal year (POST /fiscal-periods) or extend the first one (PATCH /fiscal-periods/{id}), then retry. The dry run answers the same.
- A run that pays out with a payment_date after today (Swedish calendar day) returns 422 SALARY_RUN_PAYMENT_DATE_AHEAD_UNCONFIRMED (details.payment_date) unless the body has confirm_payment_date_ahead: true: the salary verifikation credits the net pay to the bank account on payment_date. Confirm only when the salaries have gone out or the payment is scheduled in the bank; otherwise book on or after payment_date.
- BFL 5 kap immutability: once `:book` succeeds the verifikationer cannot be edited or deleted. Corrections require `:correct` (Phase 5 PR-3) which does a storno-then-rebook.
- The salary verifikation is the primary one; its voucher_number appears in the response audit block. The avgifter, vacation, and pension entries get separate voucher numbers (returned as `entry_ids`).
- A run without arbetsgivaravgifter (only utlägg repaid, or only payees without avgifter such as F-skatt holders) posts no avgifter entry: avgifter_entry_id is null.
- A nollkörning (every total 0, with employees at 0 kr or none at all) is booked without entries: entry_ids is [], salary_entry_id is null and meta.audit is absent. No period lock applies to it, since nothing is posted.
- Strict-mode: every entry is validated before the first is posted, so a refusal posts nothing and the run stays in `paid`. If posting stops partway on a transient failure, calling :book again adopts the entries already posted (when they match the run exactly) and posts only the missing ones, never twice. A posted entry of the run that does not match returns 409 SALARY_RUN_PARTIALLY_BOOKED with details.voucher_numbers: reverse those, then retry.
- One booking per run at a time: while another :book call (or a dashboard or MCP booking) for the same run is in flight, this call returns 409 SALARY_RUN_BOOKING_IN_PROGRESS and posts nothing. Do not retry at once after a client timeout: wait, GET the run, and call :book again only if it is still `paid`.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ confirm_payment_date_ahead?: boolean }
```

Example request:
```json
{
  "confirm_payment_date_ahead": true
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    status: "booked",
    booked_at: string,
    booked_by: string | null,
    salary_entry_id: string | null,
    avgifter_entry_id: string | null,
    vacation_entry_id: string | null,
    pension_entry_id: string | null,
    entry_ids: string[]
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "id": "run_a8f1…",
    "status": "booked",
    "booked_at": "2026-05-26T09:15:00Z",
    "booked_by": "user_b73c…",
    "salary_entry_id": "je_salary…",
    "avgifter_entry_id": "je_avg…",
    "vacation_entry_id": "je_vac…",
    "pension_entry_id": null,
    "entry_ids": [
      "je_salary…",
      "je_avg…",
      "je_vac…"
    ]
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12",
    "audit": {
      "voucher_number": "L2026-0023",
      "voucher_url": "/api/v1/companies/.../journal-entries/je_salary…",
      "immutable_at": "2026-05-26T09:15:00Z"
    }
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/calculate`

**Calculate a draft salary run and advance it to review.**
`scope:payroll:write · risk:medium · idempotent · dry-run`

Runs the per-employee payroll calculation (tax withholding, employer contributions, vacation accrual) for every employee on a draft run, persists the line items + run totals + calculation_params snapshot, then promotes status from draft to review in a single atomic verb. Returns the updated run plus a `warnings` array surfacing non-blocking issues (Skatteverket tax-table fallback, läkarintyg day-8 transition, Försäkringskassan day-15 transition, F-skatt not-verified employees), in Swedish, and `warnings_en`, the same list in English where a warning has an English text. Strict-mode: any failure (validation, tax-table unavailable, DB error) aborts before the status flip: the run stays in draft.

**Use when:** You have a draft salary run with employees added and want to compute the numbers + freeze them for approval. This is the first lifecycle verb after creating a run.
**Do not use for:** re-running a salary run already in review or later (only `draft` is accepted: send a review run back with POST /salary-runs/{id}/revert, recall an approval with POST /salary-runs/{id}/unapprove first, and revise a paid or booked run with POST /salary-runs/{id}/correct). Adding employees to the run (POST /salary-runs/{id}/employees).

**Pitfalls:**
- Run must be in `draft` status: calculate on a non-draft run returns 400 SALARY_RUN_CALCULATE_NOT_DRAFT.
- A run without employees is calculated as a nollkörning: every total is 0.
- If Skatteverket's tax-table API is down and local fallback is missing the required table, calculate returns 503 SALARY_RUN_TAX_TABLE_MISSING. Retry is safe; the operation is idempotent at the helper level.
- A run whose payment date falls in a year Skatteverket has not published tax tables for yet returns 409 SALARY_RUN_TAX_TABLE_NOT_PUBLISHED (details.paymentYear). They usually come in December of the year before, and the calculation works as soon as they are out: send that attempt with a new Idempotency-Key, the refusal is cached under the old one. Do not move the payment date to get around it.
- Vacation lines without an amount are priced here (semestertillägg, semesterlöneavdrag and semesterlön, or the deduction for unpaid days). When the days cannot be priced from the law and the data (procentregeln without the previous year in Accounted, hourly pay on sammalöneregeln, hourly förskott, vacation pay already paid as semesterersättning) calculate returns 400 SALARY_RUN_VACATION_PAY_UNDETERMINED with details.issues naming each employee and why; put the amount on the vacation line or change its category, then calculate again. Never estimate the base.
- On a run created with external_pay_lines nothing is priced or derived but the öresavrundning and, under sammalöneregeln, the semesterlön of the rörliga lönedelar paid after the semesterår, or with the final pay (a run whose period end is on or after the employee's employment_end: set it before calculating the final pay), which is not sent unless a central kollektivavtal has it paid with the salary (then as a semesterersattning line with settles_variable_vacation_pay: true): a vacation line without an amount records the days only (send the semesterlön as its amount), and registered absence deducts nothing. Such absence still sets the AGI frånvarouppgifter and, for hourly pay on procentregeln, the semesterlönegrundande hours, which are valued at the employee's timlön: without one the calculation returns 400 VALIDATION_ERROR (details.reason absence_input_incomplete). For hourly pay on procentregeln a negative sick_day2_14, sick_day15_plus, vab or parental_leave line, or negative sick_karens lines that together exceed the positive sick_day2_14 lines (the day 1-14 sjuklön it comes off; a positive sick_karens line, a repaid karensavdrag, is not counted; the part of the karensavdrag the month's sjuklön does not cover comes off the following sick days of the sjuklöneperiod, or of a new one begun within five calendar days after it ended, on next month's run too, and otherwise lapses; checked per payslip), is refused with 400 VALIDATION_ERROR (details.reason hourly_absence_deduction, every such employee and line named in details.issues): the Timlön lines carry the hours worked only, so such a deduction means the absent hours were paid as Timlön and stay in the underlag. The sjuklön on lost OB and overtime goes on sick_day2_14 lines too, never as an ob_* or overtime line (not refused, but those count as vacation basis). Sjuklön overpaid for a month already paid out is offset as gross_deduction_other on this run, also after a year end, where the offset is lawful (lag om arbetsgivares kvittningsrätt), and is otherwise reclaimed from the employee outside the payroll with the pay corrected in that month's AGI and the skatteavdrag unchanged; a correction run of that month suits only an error found before it was paid and declared.
- A run whose payment date falls in a year Accounted has no payroll rates for yet returns 409 SALARY_PAYROLL_CONFIG_MISSING (details.paymentYear). The year's rates ship once they are officially set; do not move the payment date to get around it.
- F-skatt "not_verified" employees produce a non-blocking warning; an integrator should treat the warning as a hard signal that withholding will be wrong until F-skatt is verified.
- total_avgifter and total_employer_cost are before FoU-avdrag and regionalt stöd. FoU-avdrag needs an answer per employee and month, given in the app or over MCP: a warning names whoever is not answered for.
- Warnings about tax-table fallback or läkarintyg / FK day-15 transitions are non-blocking; the run still advances to review. Surface them to a human reviewer before calling :approve.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    status: "review",
    period_year: number,
    period_month: number,
    total_gross: number,
    total_tax: number,
    total_net: number,
    total_avgifter: number,
    total_employer_cost: number,
    warnings: string[],
    warnings_en: string[]
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "id": "run_a8f1…",
    "status": "review",
    "period_year": 2026,
    "period_month": 5,
    "total_gross": 105000,
    "total_tax": 28500,
    "total_net": 76500,
    "total_avgifter": 32991,
    "total_employer_cost": 137991,
    "warnings": [
      "Läkarintyg krävs från och med dag 8: Anna Andersson. Kontrollera att läkarintyg finns innan lönekörningen godkänns.",
      "Lönen räknas på timmarna i kalendern, inte på det totala antalet timmar som angetts: Anna Andersson (120 tim i kalendern, 160 tim angivna). Det angivna antalet har ersatts av kalenderns. Stämmer inte kalendern, rätta den och beräkna om."
    ],
    "warnings_en": [
      "Läkarintyg krävs från och med dag 8: Anna Andersson. Kontrollera att läkarintyg finns innan lönekörningen godkänns.",
      "Pay is calculated from the hours in the calendar, not from the total entered: Anna Andersson (120 h in the calendar, 160 h entered). The entered total has been replaced by the calendar's. If the calendar is wrong, correct it and recalculate."
    ]
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/correct`

**Correct a booked salary run (rättelsekörning): storno its verifikat and open a new draft for the same period.**
`scope:payroll:write · risk:high · idempotent · dry-run`

Per Bokföringslagen 5 kap 5 § a booked salary run is never edited: this verb reverses every verifikation the run posted (salary, arbetsgivaravgifter, semesterlöneskuld, pension) with storno entries, marks the original `corrected`, revokes the payslip links that were emailed for it, and inserts a fresh `draft` run for the same period with `is_correction = true` and `corrects_run_id` pointing back. The roster and line items are copied onto the correction run so the operator edits a populated draft. Idempotent. Dry-runnable.

**Use when:** A booked (and usually paid) month turns out wrong: a missing line, a wrong salary, a benefit that was not on the payslip. Call this first, then edit the correction run's lines and walk it through calculate, approve, mark-paid, book and generate-agi.
**Do not use for:** Runs that are not booked yet (draft, review, approved, paid): delete or edit them instead, nothing is posted. Fixing a single verifikation outside the salary lifecycle (POST /journal-entries/{id}/correct). Re-issuing payslips without changing amounts.

**Pitfalls:**
- Only `booked` runs can be corrected: any other status returns 409 SALARY_RUN_CORRECT_NOT_BOOKED with `details.current_status`.
- The original's verifikat are reversed with storno (new reversing entries in the same series); nothing is edited or deleted. All reversed entry IDs are returned in `reversed_entry_ids`.
- The correction run is a fresh draft for the same period: it must be attached (roster is copied for you), calculated, approved, paid, booked and its AGI regenerated. Nothing is posted by this verb.
- POST /salary-runs/{id}/calculate prices each copied payslip on what the corrected month was paid on: its salary type and monthly salary, and the hourly rate and employment degree the paid run's calculation saved, whatever the employee has today. A payslip calculated before the rate and degree were saved, and an employee added to the correction, is priced on the employee's rate and degree today, and the calculation warns about it.
- A second call on the same run returns 409 SALARY_RUN_ALREADY_CORRECTED with `details.correction_run_id`: continue in that run instead.
- Payslip links of the original are revoked immediately (employees see "ersatt"); fresh links are issued when the correction run's payslips are sent.
- The arbetsgivardeklaration (AGI) for the period must be re-filed after the correction run books; Skatteverket receives the corrected figures, not a delta.
- The storno entries land in the original payment_date's period: a locked period returns PERIOD_LOCKED and nothing is written. If the failure happens after the first storno, `valid_alternatives.reversed_entry_ids` names the entries already reversed and `valid_alternatives.remaining_entry_ids` the ones still posted; the run stays `booked`; call this verb again once the cause is fixed: the retry skips the entries already reversed and continues with the remaining ones.
- Idempotency-Key is mandatory.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: {
    original_run_id: string,
    original_status: "corrected",
    correction_run: { id: string, handle?: string, period_year: number, period_month: number, payment_date: string, status: "draft", is_correction: true, corrects_run_id: string, deviation_period_start: string | null, deviation_period_end: string | null },
    reversed_entry_ids: string[]
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "original_run_id": "run_a8f1…",
    "original_status": "corrected",
    "correction_run": {
      "id": "run_c0rr…",
      "period_year": 2026,
      "period_month": 5,
      "payment_date": "2026-05-25",
      "status": "draft",
      "is_correction": true,
      "corrects_run_id": "run_a8f1…",
      "deviation_period_start": "2026-04-01",
      "deviation_period_end": "2026-04-30"
    },
    "reversed_entry_ids": [
      "je_salary…",
      "je_avg…",
      "je_vac…"
    ]
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/salary-runs/{id}/employees`

**List per-employee results of a salary run.**
`scope:payroll:read · risk:low · idempotent`

Returns one row per employee in the run with the calculated aggregates: gross salary, tax withheld, net pay, arbetsgivaravgifter, vacation accrual, and absence day counts. All aggregate fields are 0 until POST /calculate has run. Cursor pagination on (created_at, id).

**Use when:** You need the per-employee outcome of a run: to review before approval, to reconcile against an external system, or to pick an employee_id for the payslip drill-in.
**Do not use for:** Payslip line items or the step-by-step calculation breakdown: use GET /salary-runs/{id}/employees/{employeeId}. The employee master record: use GET /employees/{id}.

**Pitfalls:**
- Aggregates are 0 until POST /calculate has advanced the run to review.
- effective is what is booked, declared and paid; the plain columns are the calculation's values. tax_withheld_override / avgifter_amount_override are review-stage manual adjustments: a tax override also moves the net payout, and an avgifter override is ignored for an F-skatt payee, so do not apply the overrides yourself.
- personnummer is masked on all payslip-shaped responses (GDPR Art.5(1)(c)); the employee detail endpoint returns the full value.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |

Response `200`:
```ts
{
  data: { salary_run_employee_id: string, employee_id: string, first_name: string, last_name: string, personnummer_masked: string, salary_type: string, employment_degree: number, monthly_salary: number | null, hours_worked: number | null, gross_salary: number, taxable_income: number, tax_withheld: number, tax_withheld_override: number | null, net_salary: number, avgifter_basis: number, avgifter_amount: number, avgifter_amount_override: number | null, avgifter_category: string | null, vacation_accrual: number, sick_days: number, vab_days: number, parental_days: number, vacation_days_taken: number, effective: { gross_salary: number, tax_withheld: number, extra_tax_withheld: number, net_salary: number, avgifter_amount: number, vacation_accrual: number, employer_cost: number, tax_overridden: boolean, avgifter_overridden: boolean }, created_at: string, updated_at: string }[],
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": [
    {
      "salary_run_employee_id": "sre_a8f1…",
      "employee_id": "emp_77b2…",
      "first_name": "Anna",
      "last_name": "Andersson",
      "personnummer_masked": "YYYYMMDD-XXXX",
      "salary_type": "monthly",
      "gross_salary": 35000,
      "tax_withheld": -8200,
      "net_salary": 26800,
      "avgifter_amount": 10997
    }
  ],
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12",
    "next_cursor": null
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/employees`

**Add an employee to a draft salary run.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Attaches an active employee to a draft run: snapshots their pay configuration (salary, degree, tax table) onto the run and seeds the base salary line (Grundlön/Timlön), except on a run created with external_pay_lines, whose base comes as lines. For hourly employees, pass hours_worked.

**Use when:** The run was created without this employee (e.g. hired after the run was drafted), or you create runs empty and attach employees one by one from an external system.
**Do not use for:** Changing a monthly-paid employee's salary for this month: PATCH /salary-runs/{id}/employees/{employeeId} with monthly_salary (on a run created with external_pay_lines it returns 409 SALARY_RUN_PAY_LINES_GIVEN: change the Grundlön or Timlön line instead). Re-attaching after removal is fine: the snapshot is retaken.

**Pitfalls:**
- Draft-only: 400 SALARY_RUN_EMPLOYEES_NOT_DRAFT once the run has advanced.
- Attaching twice returns 409 SALARY_RUN_EMPLOYEE_DUPLICATE.
- The snapshot freezes salary/degree/tax-table at attach time: later employee edits do not flow into this run.
- Inactive (soft-deleted) employees cannot be attached: 404 EMPLOYEE_NOT_FOUND.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ employee_id: string, hours_worked?: number }
```

Example request:
```json
{
  "employee_id": "emp_77b2…"
}
```

Response `200`:
```ts
{
  data: {
    salary_run_employee_id: string | null,
    employee_id: string,
    salary_type: string,
    employment_degree: number,
    monthly_salary: number,
    hours_worked: number | null,
    tax_table_number: number | null,
    tax_column: number | null
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "salary_run_employee_id": "sre_a8f1…",
    "employee_id": "emp_77b2…",
    "salary_type": "monthly",
    "monthly_salary": 35000
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/salary-runs/{id}/employees/{employeeId}`

**Get one employee's payslip in a salary run.**
`scope:payroll:read · risk:low · idempotent`

Returns the full payslip for one employee in a run: gross/tax/net aggregates, arbetsgivaravgifter with category, vacation accrual, YTD accumulators, every payslip line item (grundlön, tillägg, avdrag, förmåner), and the step-by-step calculation_breakdown recorded by the engine.

**Use when:** You need to verify how a specific employee's pay was computed: reviewing a run before approval, answering "why is the tax this amount", or rendering a payslip in an external system.
**Do not use for:** The rendered PDF payslip: use GET /salary-runs/{id}/payslips/{employeeId}/pdf. Editing line items: POST/PATCH/DELETE on the lines endpoints.

**Pitfalls:**
- calculation_breakdown is null until POST /calculate has run, and again after a changed input or a recalled approval. Without it the aggregates are 0 or those of the previous calculation, so calculate before relying on them.
- On an ordinary run, line_items include engine-derived rows (absence, benefits) that are regenerated on every :calculate; manual rows survive recalculation.
- effective is what is booked, declared and paid; the plain columns are the calculation's values. A tax override also moves the net payout, and an avgifter override is ignored for an F-skatt payee, so read effective instead of applying the overrides yourself.
- personnummer is masked here (GDPR Art.5(1)(c)); GET /employees/{id} is the identity drill-in.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `employeeId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    salary_run_employee_id: string,
    salary_run_id: string,
    employee_id: string,
    first_name: string,
    last_name: string,
    personnummer_masked: string,
    salary_type: string,
    employment_degree: number,
    monthly_salary: number | null,
    hours_worked: number | null,
    gross_salary: number,
    gross_deductions: number,
    benefit_values: number,
    taxable_income: number,
    tax_withheld: number,
    extra_tax_withheld: number,
    tax_withheld_override: number | null,
    net_deductions: number,
    net_salary: number,
    avgifter_rate: number,
    avgifter_basis: number,
    avgifter_amount: number,
    avgifter_basis_override: number | null,
    avgifter_amount_override: number | null,
    avgifter_category: string | null,
    override_reason: string | null,
    vacation_accrual: number,
    vacation_accrual_avgifter: number,
    tax_table_number: number | null,
    tax_column: number | null,
    tax_table_year: number | null,
    sick_days: number,
    vab_days: number,
    parental_days: number,
    vacation_days_taken: number,
    ytd_gross: number,
    ytd_tax: number,
    ytd_net: number,
    effective: { gross_salary: number, tax_withheld: number, extra_tax_withheld: number, net_salary: number, avgifter_amount: number, vacation_accrual: number, employer_cost: number, tax_overridden: boolean, avgifter_overridden: boolean },
    calculation_breakdown?: unknown,
    line_items: { salary_line_item_id: string, item_type: string, description: string, quantity: number | null, unit_price: number | null, amount: number, is_taxable: boolean, is_avgift_basis: boolean, is_vacation_basis: boolean, is_gross_deduction: boolean, is_net_deduction: boolean, account_number: string | null, sort_order: number }[],
    created_at: string,
    updated_at: string
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "salary_run_employee_id": "sre_a8f1…",
    "employee_id": "emp_77b2…",
    "first_name": "Anna",
    "last_name": "Andersson",
    "personnummer_masked": "YYYYMMDD-XXXX",
    "gross_salary": 35000,
    "tax_withheld": -8200,
    "net_salary": 26800,
    "line_items": [
      {
        "salary_line_item_id": "sli_31c9…",
        "item_type": "monthly_salary",
        "description": "Grundlön",
        "amount": 35000
      }
    ]
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/salary-runs/{id}/employees/{employeeId}`

**Set this run's base salary for one employee.**
`scope:payroll:write · risk:medium · idempotent · dry-run · reversible`

Sets the per-run base salary (salary_run_employees.monthly_salary) that the calculation engine reads for this run. The employee master record is untouched, so each month's gross can differ from the employee's standard pay (variable owner salary). Draft-only; 0 is a valid nollkörning.

**Use when:** The employee's pay this month differs from their configured fixed salary: owners taking salary by need and capacity, one-off adjustments, or a deliberate zero month.
**Do not use for:** Changing the employee's standard salary going forward: PATCH /employees/{id}. Editing individual payslip lines (tillägg/avdrag): the lines endpoints. Tax/avgifter overrides in review: not exposed on v1 yet.

**Pitfalls:**
- Draft-only: 400 SALARY_RUN_EMPLOYEES_NOT_DRAFT once the run has advanced.
- Run POST /calculate afterwards: gross, tax and totals reflect the new salary only after recalculation.
- On an ordinary run, do NOT edit the monthly_salary line item instead: recalculation rebuilds base salary lines from this per-run value.
- monthly_salary is for a monthly-paid employee: for an hourly one it returns 400 SALARY_RUN_SALARY_FIELD_MISMATCH (details.salary_type). On a correction run the payslip keeps the salary type the corrected month was paid on, whatever the employee has today.
- employment_degree in the answer is the degree the run prices the payslip at: the employee's today on an ordinary run, and on a correction the degree the paid run's calculation saved, else the employee's today.
- A run created with external_pay_lines pays the Grundlön or Timlön lines it was sent, so this returns 409 SALARY_RUN_PAY_LINES_GIVEN: change that line through the lines endpoints instead.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `employeeId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ monthly_salary: number }
```

Example request:
```json
{
  "monthly_salary": 45000
}
```

Response `200`:
```ts
{
  data: {
    salary_run_employee_id: string,
    employee_id: string,
    salary_type: string,
    employment_degree: number,
    previous_monthly_salary: number,
    monthly_salary: number
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "salary_run_employee_id": "sre_a8f1…",
    "employee_id": "emp_77b2…",
    "salary_type": "monthly",
    "employment_degree": 100,
    "previous_monthly_salary": 30000,
    "monthly_salary": 45000
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/salary-runs/{id}/employees/{employeeId}`

**Remove an employee from a draft salary run.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Detaches the employee from the run and cascades away their payslip line items. Draft-only. The employee master record is untouched: this only affects the run roster.

**Use when:** An employee should not be paid this period (unpaid leave the whole month, employment ended) but was auto-added when the run was created.
**Do not use for:** Deactivating the employee entirely: DELETE /employees/{id} (soft-delete). Zero-salary months: keep them in the run with a 0 base instead if you want a nollkörning on record.

**Pitfalls:**
- Draft-only: 400 SALARY_RUN_EMPLOYEES_NOT_DRAFT once the run has advanced.
- Cascade-deletes the employee's line items in this run, including manual ones.
- Re-attaching later retakes the pay snapshot from the employee master.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `employeeId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `204`.

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/employees/{employeeId}/expense-claims`

**Repay an employee's open expense claims (utlägg) with this salary run.**
`scope:payroll:write · risk:medium · idempotent · dry-run · reversible`

Adds one tax-free expense_reimbursement line to the employee's payslip on a draft run for every registered expense claim of theirs that is not already on a payslip. The amount and liability account are copied from each claim (the server resolves them; nothing about amounts is sent). The lines raise the net payout only: no tax, no arbetsgivaravgifter, outside the AGI. Booking the run debits the liability account and marks exactly these claims paid. Recalculate the run afterwards. Dry-runnable: the dry run lists the claims that would be added.

**Use when:** The employee paid a business expense privately, the claim is registered, and it should be repaid with the salary instead of a separate bank transfer.
**Do not use for:** Registering the expense claim itself (the expense-claims flow books it), taxable allowances (add a payslip line), or repaying by bank transfer.

**Pitfalls:**
- Draft runs only: a run past draft returns 400 SALARY_RUN_LINE_NOT_DRAFT (revert it first).
- The employee must be on the run: otherwise 404 SALARY_RUN_EMPLOYEE_NOT_FOUND.
- No open claims returns 404 SALARY_RUN_NO_OPEN_EXPENSE_CLAIMS; a claim that lands on another payslip concurrently returns 409 EXPENSE_CLAIM_ALREADY_ON_PAYSLIP.
- Adds all open claims of the employee at once; remove a line you do not want with DELETE /salary-runs/{id}/lines/{lineId}.
- Where the company attests utlägg (Inställningar > Attest), a claim that waits for its attest is left off and counted in awaiting_attest_count; when every open claim waits, 409 SALARY_RUN_EXPENSE_CLAIMS_AWAIT_ATTEST.
- Run POST /salary-runs/{id}/calculate afterwards so the totals include the lines.
- The claims keep status registered until the run is booked. Until then GET /expense-claims names this run in their salary_run_id: they are paid with the salary and are no payout to make.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `employeeId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: {
    salary_run_id: string,
    employee_id: string,
    claim_count: number,
    total_sek: number,
    lines: { salary_line_id: string, expense_claim_id: string, description: string, amount: number, account_number: string | null }[],
    awaiting_attest_count: number
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "salary_run_id": "run_a8f1…",
    "employee_id": "emp_1…",
    "claim_count": 1,
    "total_sek": 450,
    "lines": [
      {
        "salary_line_id": "line_1…",
        "expense_claim_id": "claim_1…",
        "description": "Utlägg: Tågbiljett (2026-09-03)",
        "amount": 450,
        "account_number": "2820"
      }
    ],
    "awaiting_attest_count": 0
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/employees/{employeeId}/lines`

**Add a payslip line to an employee in a draft salary run.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Creates a salary_line_items row (bonus, overtime, gross/net deduction, benefit, traktamente, text row, ...) for one employee in a draft run. account_number is an override only: omit it and the line returns account_number null and books on the default the booking resolves from item_type, the employee's employment_type and personnel_category (an arbetare's wages on 7010, a tjänsteman's on 7210, an owner's on 7220). Amounts are rounded to whole öre, and every line but a text row needs a non-zero amount (a vacation line may carry only its days). The row's flags (is_taxable, is_avgift_basis, is_vacation_basis, is_gross_deduction, is_net_deduction) follow from item_type and come back in the answer; flags in the body are ignored. A text row (item_type text, Textrad) carries words only: no amount, quantity or unit_price and no account, so it explains the payslip without reaching tax, AGI or the booking. one_off_tax_percent (engångsskatt) taxes the line at that verified flat percentage instead of the monthly table; allowed on a positive taxable bonus, commission, other, correction or semesterersattning line. A vacation line (item_type vacation, quantity = days) may carry vacation_category to say which pool the days come from: paid (Betalda, the default), extra_paid (Extra betalda), saved (Sparade, optionally one origin year in vacation_saved_year), unpaid (Obetalda) or advance (Förskott).

**Use when:** You need to add a one-off pay component before calculating: a bonus, an expense reimbursement, a union fee, or a manual correction line. A bonus or final-settlement semesterersättning that Skatteverket taxes as an engångsbelopp: send one_off_tax_percent with the percentage you verified for the employee. Vacation days taken: an item_type vacation line with quantity = days and, when they are not this year's paid days, vacation_category. Words on this payslip without money (how the salary is built up): an item_type text line.
**Do not use for:** Editing the base monthly salary: PATCH /salary-runs/{id}/employees/{employeeId} with monthly_salary. Absence: register absence days instead (PUT /employees/{id}/absence); the engine derives sick/VAB lines itself. On a run created with external_pay_lines that PATCH returns 409 SALARY_RUN_PAY_LINES_GIVEN: send the base salary and the absence as lines instead (and register the days for the AGI).

**Pitfalls:**
- Draft-only: returns 400 SALARY_RUN_LINE_NOT_DRAFT once the run has advanced.
- pay_type_code (or pay_type_id) names an active company pay type (GET /salary/pay-types), whatever the case of the code: it gives item_type and fills description, account_number and unit_price where the body gives none, and the answer carries pay_type_id. A line that names a pay type and sends quantity but no amount is priced at quantity x unit_price (the default_unit_price of the pay type unless the body gives one), rounded to whole öre and stored negative for a deduction type. An unknown one returns 400 PAY_TYPE_UNKNOWN, a switched-off one 400 PAY_TYPE_INACTIVE, and an item_type other than the pay type's 400 PAY_TYPE_ITEM_TYPE_MISMATCH. Without a pay type, item_type and description are required (400 VALIDATION_ERROR). dimensions ({sie_dim_no: code}) tags the line: merged over the employee default_dimensions when the run is booked (the line wins per key), and the avgifter, vacation accrual, pension and SLP of the employee follow the same split as the wages; a text row carries none (400).
- Line edits do not recompute tax or totals: call POST /salary-runs/{id}/calculate afterwards. Until then the calculation is stale, and approve and book refuse the run.
- A bruttolöneavdrag carries a negative amount; a positive one returns 400 VALIDATION_ERROR (details.field amount): pay handed back is a correction line. A nettolöneavdrag withholds at a negative amount and repays the employee at a positive one. A skattefri ersättning or a förmån is positive; a negative one returns 400 VALIDATION_ERROR.
- A 0 kr line is refused with 400 VALIDATION_ERROR (details.field amount), also when the amount rounds to 0 at whole öre, and so is a line without amount: every line but a text row needs a non-zero amount, except a vacation line carrying its days in quantity. For words without money use item_type text.
- A text row (item_type text): description is the whole row, at most 200 characters, line breaks become spaces. Omit amount (0 is accepted), quantity and unit_price, otherwise 400 VALIDATION_ERROR. account_number is ignored: the row is stored with account_number null. A standing text on every payslip is a recurring line (POST /employees/{id}/recurring-lines).
- On an ordinary run, engine-derived lines (absence, benefits, the semesterersättning row under vacation_rule semesterersattning) are regenerated on every :calculate; manual lines survive, including a semesterersattning line you add yourself.
- On an ordinary run, the pay type prices the base salary itself: a monthly_salary line on a monthly-paid employee or an hourly_salary line on an hourly-paid one returns 400 VALIDATION_ERROR (details.field item_type). Extra hours at timlön on a monthly-paid employee are an hourly_salary line (quantity = hours, amount = hours × timlön), paid like an other line. On a correction run the salary type the corrected month was paid on decides, not the employee's today.
- On an ordinary run, the calculation owns the absence types (sick_karens, sick_day2_14, sick_day15_plus, vab, parental_leave, unpaid_leave) and the shift-premium types (overtime_50, overtime_100, ob_weekday_evening, ob_weekend, ob_night, ob_holiday): a line of those types returns 400 SALARY_LINE_CALCULATED. Register absence or worked hours instead, or put a one-off övertid or OB amount on item_type overtime or other.
- A run created with external_pay_lines takes every line as sent: the absence, shift-premium and semesterersattning types and the employee's own monthly_salary or hourly_salary line are accepted, the own base lines summed are the base the run pays, and :calculate derives no line of its own but the öresavrundning and, under sammalöneregeln, the semesterlön of the rörliga lönedelar paid after the semesterår, or with the final pay (a run whose period end is on or after the employee's employment_end: set it before calculating the final pay), which is not sent. Absence registered for the employee still reaches the AGI frånvarouppgifter but deducts nothing on such a run. A semesterlöneavdrag (monthly pay under procentregeln) is sent as a negative monthly_salary line; hourly pay has none, since its Timlön lines carry the hours worked only. Obetald semester is sent as a vacation line with vacation_category unpaid and the days only, so the vacation ledger counts them, and for monthly pay also as a negative unpaid_leave line (hourly pay deducts nothing for it). A vacation line is outside the semesterunderlag, so a deduction on it would not lower the underlag and a negative one is refused with 400 VALIDATION_ERROR (details.field amount). No vacation line is priced on such a run: a vacation line without an amount records the days taken only, so send the semesterlön or semestertillägg as its amount. A sent vab or parental_leave deduction (monthly pay; hourly pay on procentregeln sends none) is split by the calculation at the 120-day cap of Semesterlagen 17 a § (counted per intjänandeår as on any run; the law counts 120 days, 180 for a single parent, per intjänandeår for VAB and per child for föräldraledighet), in the share the registered absence lies past them, so register those days as well (:calculate warns about a sent sick, VAB or parental line with no registered day of the kind in the period). For hourly pay the Timlön rows carry the hours worked only: never pay absent hours as Timlön and deduct them (on procentregeln :calculate refuses for hourly pay any negative sick_day2_14, sick_day15_plus, vab or parental_leave line and negative sick_karens lines that together exceed the day 1-14 sjuklön; a positive one, a repaid karensavdrag, is not counted), send the sjuklön (sick_karens, sick_day2_14) for sick hours, the sjuklön on lost OB and overtime on sick_day2_14 lines too, never as an ob_* or overtime line; Accounted adds the registered semesterlönegrundande absence hours at the timlön to the procentregeln underlag itself. Under sammalöneregeln send every fixed monthly pay component (a personligt tillägg or branschvanetillägg included) as a monthly_salary row: other, overtime, OB, bonus and commission rows are rörlig lön, whose semesterlön Accounted accrues and pays after the semesterår or with the final pay. Förmåner and recurring lines registered on the employee are not applied: send them as lines (:calculate warns about a registered one with no sent line of its type). Under sammalöneregeln the semesterlön of the rörliga lönedelar is accrued and paid after the semesterår, or with the final pay, by the calculation as on any run: do not send it, unless a central kollektivavtal has it paid with the salary: then send it as a semesterersattning line with settles_variable_vacation_pay: true.
- one_off_tax_percent is the percentage YOU verified against Skatteverket's engångsbelopp table for the employee's yearly income; the API never estimates it. It is refused (400) on deductions, benefits, non-taxable rows and non-positive amounts. A valid jämkning decision on the employee overrides it. Equal percentages are summed before the öre are dropped, so splitting one bonus over two rows never changes the withholding.
- vacation_category is only valid on item_type vacation (400 VALIDATION_ERROR otherwise) and vacation_saved_year only with category saved. Omitted category = paid. The vacation ledger splits the booked run's days by category: saved consumes the named origin year, or the oldest saved year first when omitted; unpaid and advance consume their own cutover pools.
- Under sammalöneregeln the semesterlön of the variable pay (övertid, OB, bonus, provision) is accrued every run and paid after the semesterår by the calculation itself. settles_variable_vacation_pay: true on a semesterersattning line is your confirmation that a central kollektivavtal lets that semesterlön be paid with the salary (Semesterlagen 2 a § andra stycket); it is logged, so send it only on the user's word. The line then counts as already paid: it lowers the accrual and the payout after the semesterår. Only on a positive semesterersattning line of an employee on sammalöneregeln (400 VALIDATION_ERROR otherwise), and on the same payslip as the variable pay it is for: calculate returns 400 SALARY_RUN_VARIABLE_VACATION_PAY_WITH_SALARY_INVALID when it is more than that payslip's own variable pay earns. It cannot be changed by an update: delete the line and add it again.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `employeeId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  item_type?: "monthly_salary" | "hourly_salary" | "overtime" | "overtime_50" | "overtime_100" | "ob_weekday_evening" | "ob_weekend" | "ob_night" | "ob_holiday" | "bonus" | "commission" | "gross_deduction_pension" | "gross_deduction_other" | "benefit_car" | "benefit_housing" | "benefit_meals" | "benefit_wellness" | "benefit_bike" | "benefit_other" | "sick_karens" | "sick_day2_14" | "sick_day15_plus" | "vab" | "parental_leave" | "unpaid_leave" | "vacation" | "semesterersattning" | "traktamente_taxfree" | "traktamente_taxable" | "mileage_taxfree" | "mileage_taxable" | "expense_reimbursement" | "net_deduction_advance" | "net_deduction_union" | "net_deduction_benefit_payment" | "net_deduction_other" | "correction" | "other" | "text",
  description?: string,
  pay_type_id?: string,
  pay_type_code?: string,
  quantity?: number,
  unit_price?: number,
  amount?: number,
  account_number?: string,
  sort_order?: number,
  one_off_tax_percent?: number | null,
  vacation_category?: "paid" | "extra_paid" | "saved" | "unpaid" | "advance" | null,
  vacation_saved_year?: string | null,
  settles_variable_vacation_pay?: boolean,
  dimensions?: Record<string, string>
}
```

Example request:
```json
{
  "item_type": "bonus",
  "description": "Kvartalsbonus Q2",
  "amount": 5000,
  "one_off_tax_percent": 30
}
```

Response `200`:
```ts
{
  data: {
    salary_line_item_id: string | null,
    salary_run_employee_id: string,
    item_type: string,
    description: string,
    quantity: number | null,
    unit_price: number | null,
    amount: number,
    is_taxable: boolean,
    is_avgift_basis: boolean,
    is_vacation_basis: boolean,
    is_gross_deduction: boolean,
    is_net_deduction: boolean,
    account_number: string | null,
    sort_order: number,
    one_off_tax_percent?: number | null,
    vacation_category?: string | null,
    vacation_saved_year?: string | null,
    settles_variable_vacation_pay?: true,
    pay_type_id?: string
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "salary_line_item_id": "sli_31c9…",
    "item_type": "bonus",
    "description": "Kvartalsbonus Q2",
    "amount": 5000,
    "account_number": null,
    "one_off_tax_percent": 30
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/generate-agi`

**Generate the Skatteverket AGI XML for a salary run.**
`scope:payroll:write · risk:medium · idempotent`

Generates the arbetsgivardeklaration-på-individnivå XML for the run (HU section + per-employee IU + Frånvarouppgift for VAB/parental), upserts the agi_declarations row (correction-aware), stamps salary_runs.agi_generated_at, emits `agi.generated`, and auto-completes the `arbetsgivardeklaration` deadline. Returns the XML as a string field in the v1 envelope: agents extract `data.xml` and forward to Skatteverket directly (Mina Sidor upload or via a connected extension).

**Use when:** You've reviewed (or approved / paid / booked) a salary run and need to file AGI with Skatteverket. The Skatteverket filing deadline is the 12th of the following month (17th in Jan / Aug for companies ≤40 MSEK turnover).
**Do not use for:** Submitting the AGI to Skatteverket: this endpoint only generates and persists the XML. Submission is a separate flow via the (optional) `skatteverket` extension.

**Pitfalls:**
- Run status must be one of review, approved, paid, booked, corrected: `draft` returns 400 AGI_GENERATE_NOT_BOOKABLE.
- Generating AGI from a `review`-status run risks submitting figures that will change at `:approve`. The dashboard allows this for flexibility; agents should prefer `approved+` unless an early-warning workflow specifically wants the preview.
- A run with amounts and nobody on it (every employee was removed after the calculation) returns 409 SALARY_RUN_AMOUNTS_WITHOUT_EMPLOYEES and nothing is declared: take it back to draft and calculate it again first, as POST /book describes, or POST /correct when it is booked. Calculated with nobody on it, it is a nollkörning and gets a nolldeklaration.
- Subsequent calls for the same period UPDATE the agi_declarations row (is_correction=true) and overwrite the XML, until it is filed: a run whose declaration carries its kvittens gets the stored, filed XML back and nothing is rewritten. The FK570 specifikationsnummer stays consistent per employee: different number = new record per Skatteverket spec.
- AGI_PERIOD_CONFLICT (409): another live run is paid out in the same month, whether or not it already holds the declaration of the period. Runs are not combined into one declaration; details.other_salary_run_id names the other run. AGI_GENERATION_CONFLICT (409): the declaration changed while it was generated (another generation or a submission); retry.
- AGI_INCOMPLETE_DATA (400): details.missing_fields names what is missing and error.message says only that. With details.reason company_data_missing it is the company's own data: organisationsnummer, kontaktperson (namn), telefon, e-post (the tax contact, settings tax_contact_name / tax_contact_phone / tax_contact_email). details.invalid_fields names those of them that have a value Skatteverket's schema refuses (a name over 50 characters, a phone over 20, < or >, an e-mail with å, ä or ö or outside its pattern); error.message says what is wrong with each. Fill those in and retry.
- totals.totalAvgifterAmount is ruta 487, after FoU-avdrag (ruta 475) and regionalt stöd (ruta 476). avgifterByCategory is before them, so its amounts add up to more when the run has an avdrag.
- The XML content is räkenskapsinformation: BFL 7 kap retention applies. The agi_declarations row is never auto-deleted.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    agi_declaration_id: string,
    period_year: number,
    period_month: number,
    employee_count: number,
    is_correction: boolean,
    totals: { totalTax: number, totalAvgifterBasis: number, totalAvgifterAmount: number, avgifterByCategory: Record<string, { basis: number, amount: number }> },
    xml: string,
    xml_filename: string
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "agi_declaration_id": "agi_a8f1…",
    "period_year": 2026,
    "period_month": 5,
    "employee_count": 3,
    "is_correction": false,
    "totals": {
      "totalTax": 28500,
      "totalAvgifterBasis": 105000,
      "totalAvgifterAmount": 32991,
      "avgifterByCategory": {
        "standard": {
          "basis": 105000,
          "amount": 32991
        }
      }
    },
    "xml": "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Skatteverket omrade=\"Arbetsgivardeklaration\">…</Skatteverket>",
    "xml_filename": "AGI_5566778899_202605.xml"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/salary-runs/{id}/lines/{lineId}`

**Update a payslip line in a draft salary run.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Updates fields on a salary_line_items row (amount, description, quantity, unit_price, item_type, account_number, one_off_tax_percent, vacation_category, vacation_saved_year) while the run is a draft. The flags follow from item_type: flags in the patch are ignored, and a changed item_type brings its own. Amounts are rounded to whole öre. one_off_tax_percent: null removes the engångsskatt and returns the line to table taxation. vacation_category: null returns a vacation line to this year's paid days. A text row (item_type text) stays words only: its amount stays 0 and it has no account. account_number is an override only: null drops it so the line books on the default resolved at booking (item_type, employment_type, personnel_category), and changing item_type drops a stored override unless the same PATCH sets account_number.

**Use when:** You spotted a wrong amount or description on a manual line before calculating: fix it in place instead of delete + recreate.
**Do not use for:** Post-calculation tax/avgifter adjustments (review-stage overrides are not on v1). Engine-derived lines on an ordinary run (absence/benefits): they are refused (400 SALARY_LINE_CALCULATED), change their source instead.

**Pitfalls:**
- Draft-only: 400 SALARY_RUN_LINE_NOT_DRAFT once the run has advanced.
- A lineId that belongs to a different run returns 404 SALARY_LINE_NOT_FOUND.
- pay_type_code (or pay_type_id) retypes the line to that active company pay type and fills description, account_number and unit_price where the patch gives none (400 PAY_TYPE_UNKNOWN, PAY_TYPE_INACTIVE or PAY_TYPE_ITEM_TYPE_MISMATCH as on create). An item_type change without a pay type leaves the line's pay type behind (pay_type_id null).
- Line edits do not recompute tax or totals: call POST /salary-runs/{id}/calculate afterwards. Until then the calculation is stale, and approve and book refuse the run.
- A line the calculation owns (absence, Övertid 50/100 % and OB rows, förmån and recurring-line rows, the engine's semesterersättning and öresavrundning rows), or a patch changing item_type to such a type, returns 400 SALARY_LINE_CALCULATED: the next :calculate would overwrite the edit. Change the source (absence, worked hours, the förmån, the recurring line) instead. On a run created with external_pay_lines no förmån or recurring-line row is derived, so only the öresavrundning row and, under sammalöneregeln, the semesterlön for rörliga lönedelar paid after the semesterår or with the final pay are the calculation's: every other line, the employee's own Grundlön or Timlön included, was sent and is edited like a manual one.
- The row is validated as it reads after the patch: changing item_type to one that cannot carry engångsskatt, or making the amount non-positive, on a line that carries one_off_tax_percent is refused with 400 VALIDATION_ERROR; clear the percentage (null) in the same call.
- vacation_category (paid, extra_paid, saved, unpaid, advance) is only valid while item_type is vacation, and vacation_saved_year only with category saved; a patch that breaks either is refused with 400 VALIDATION_ERROR.
- A patch that sets amount, quantity or item_type is checked as the line will read: a 0 kr amount is refused with 400 VALIDATION_ERROR (details.field amount) on every line but a text row, except a vacation line carrying its days in quantity, and so is a sign the type cannot mean (a positive bruttolöneavdrag, a negative skattefri ersättning or förmån). For words without money use a text row.
- A text row (item_type text) takes description and sort_order: a non-zero amount, a quantity or a unit_price is refused with 400 VALIDATION_ERROR, and account_number in the patch is ignored (stored null). A line never changes into or out of a text row (400 VALIDATION_ERROR, details.field item_type): DELETE it and POST a new one.
- On an ordinary run the payslip's own Grundlön or Timlön line (monthly_salary on a monthly-paid payslip, hourly_salary on an hourly-paid one) never changes item_type: 400 VALIDATION_ERROR with details.reason own_base_salary_row_kept. It shows the base pay the run prices from this run's salary or hours and pays nothing itself: set the salary with PATCH /salary-runs/{id}/employees/{employeeId}, the hours with PUT /employees/{id}/worked-days.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `lineId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  item_type?: "monthly_salary" | "hourly_salary" | "overtime" | "overtime_50" | "overtime_100" | "ob_weekday_evening" | "ob_weekend" | "ob_night" | "ob_holiday" | "bonus" | "commission" | "gross_deduction_pension" | "gross_deduction_other" | "benefit_car" | "benefit_housing" | "benefit_meals" | "benefit_wellness" | "benefit_bike" | "benefit_other" | "sick_karens" | "sick_day2_14" | "sick_day15_plus" | "vab" | "parental_leave" | "unpaid_leave" | "vacation" | "semesterersattning" | "traktamente_taxfree" | "traktamente_taxable" | "mileage_taxfree" | "mileage_taxable" | "expense_reimbursement" | "net_deduction_advance" | "net_deduction_union" | "net_deduction_benefit_payment" | "net_deduction_other" | "correction" | "other" | "text",
  description?: string,
  pay_type_id?: string,
  pay_type_code?: string,
  quantity?: number,
  unit_price?: number,
  amount?: number,
  account_number?: string | null,
  sort_order?: number,
  one_off_tax_percent?: number | null,
  vacation_category?: "paid" | "extra_paid" | "saved" | "unpaid" | "advance" | null,
  vacation_saved_year?: string | null,
  dimensions?: Record<string, string>
}
```

Example request:
```json
{
  "amount": 5500
}
```

Response `200`:
```ts
{
  data: {
    salary_line_item_id: string,
    salary_run_employee_id: string,
    item_type: string,
    description: string,
    quantity: number | null,
    unit_price: number | null,
    amount: number,
    is_taxable: boolean,
    is_avgift_basis: boolean,
    is_vacation_basis: boolean,
    is_gross_deduction: boolean,
    is_net_deduction: boolean,
    account_number: string | null,
    sort_order: number,
    one_off_tax_percent?: number | null,
    vacation_category?: string | null,
    vacation_saved_year?: string | null
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "salary_line_item_id": "sli_31c9…",
    "amount": 5500
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/salary-runs/{id}/lines/{lineId}`

**Delete a payslip line from a draft salary run.**
`scope:payroll:write · risk:low · idempotent · dry-run`

Removes a salary_line_items row while the run is a draft. On an ordinary run, engine-derived lines (absence, benefits) are refused (400 SALARY_LINE_CALCULATED): change the underlying absence/benefit record instead.

**Use when:** A manual line (bonus, deduction) was added by mistake and the run has not been calculated/advanced yet.
**Do not use for:** Removing an employee from the run entirely: DELETE /salary-runs/{id}/employees/{employeeId}. Suppressing engine-derived lines: fix the source data (absence days, benefits).

**Pitfalls:**
- Draft-only: 400 SALARY_RUN_LINE_NOT_DRAFT once the run has advanced.
- A line the calculation owns (absence, Övertid 50/100 % and OB rows, förmån and recurring-line rows, the engine's semesterersättning and öresavrundning rows) returns 400 SALARY_LINE_CALCULATED: :calculate would bring it back. Change the source (absence, worked hours, the förmån, the recurring line) instead. On a run created with external_pay_lines no förmån or recurring-line row is derived, so only the öresavrundning row and, under sammalöneregeln, the semesterlön for rörliga lönedelar paid after the semesterår or with the final pay are the calculation's; every other line was sent and is deleted like a manual one.
- On an ordinary run the payslip's own Grundlön or Timlön line (monthly_salary on a monthly-paid payslip, hourly_salary on an hourly-paid one) is refused with 400 VALIDATION_ERROR and details.reason own_base_salary_row_kept: it shows the base pay the run prices from this run's salary or hours and pays nothing itself. Set this run's salary (0 for a month without one) with PATCH /salary-runs/{id}/employees/{employeeId}, an hourly payslip's hours with PUT /employees/{id}/worked-days. A line of the other base type, pay on top, is deleted as before.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `lineId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `204`.

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/mark-paid`

**Mark an approved salary run as paid.**
`scope:payroll:write · risk:low · idempotent · dry-run`

Advances a salary run from `approved` to `paid` and stamps `paid_at`. This is the state-change verb after the bank transfer (or autogiro file) has been processed; it does NOT initiate payment, and does NOT post journal entries (use `:book` after this for that).

**Use when:** You've confirmed the salary payment hit employee bank accounts and want to advance the run's lifecycle so `:book` can post the verifikation.
**Do not use for:** Initiating the actual bank transfer (generate the bank file with POST /salary-runs/{id}/payment-file and upload it through the bank channel; this verb only records that it happened). Posting journal entries (use `:book`). Reverting a paid run (no `:unpaid` exists: call `:correct` once booked if you need to undo).

**Pitfalls:**
- Run must be in `approved`: non-`approved` runs return 400 SALARY_RUN_MARK_PAID_NOT_APPROVED.
- paid_at is set server-side to the current UTC timestamp; the API does not accept a body-supplied date to keep BFL audit clean.
- A run that pays out with a payment_date after today (Swedish calendar day) returns 422 SALARY_RUN_PAYMENT_DATE_AHEAD_UNCONFIRMED (details.payment_date) unless the body has confirm_payment_date_ahead: true. Confirm only when the salaries have already gone out or the payment is scheduled in the bank: :book then posts the net pay as paid out of the bank account on payment_date.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ confirm_payment_date_ahead?: boolean }
```

Example request:
```json
{
  "confirm_payment_date_ahead": true
}
```

Response `200`:
```ts
{
  data: { id: string, handle?: string, status: "paid", paid_at: string },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "id": "run_a8f1…",
    "status": "paid",
    "paid_at": "2026-05-25T08:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/payment-file`

**Generate the bank payment file (pain.001 or Bankgirot LB) for a salary run.**
`scope:payroll:write · risk:medium · idempotent · dry-run · reversible`

Builds the salary batch payment file for an approved (or paid / booked) run and returns it inline as a string: ISO 20022 pain.001.001.03 XML (`pain001`, default) or the legacy Bankgirot LB text file (`bg_lb`). One credit transfer per employee with a positive net payout, dated on the run's payment_date, category purpose SALA. Every generated file is archived as an immutable salary_payment_files row (BFL 7 kap. 1 §, seven-year retention) before it is returned; `payment_file_id` and `sha256` identify that copy and GET /salary-runs/{id}/payment-files lists them. Stamps salary_runs.payment_file_format and payment_file_generated_at. Same preconditions and output as the dashboard's payment-file download.

**Use when:** The salary run is approved and you (or an external payroll operator) need the file to upload in the bank's corporate file channel to pay the salaries.
**Do not use for:** Marking the run paid (use :mark-paid after the bank has executed the batch), posting the verifikationer (use :book), paying supplier invoices (use the supplier-invoice payment batch), or sending anything to the bank: this call only produces the file.

**Pitfalls:**
- Run status must be one of approved, paid, booked: a draft or review run returns 409 SALARY_RUN_PAYMENT_FILE_NOT_READY. Approve the run first (:approve).
- pain001 pays from the bank account the salary is booked on: for a booked run the account its salary verifikat credits, for any other run the company's primary bank account (the one :book will credit). paying_account names it. The file uses that account's IBAN (the bank-reported one for a connected account, the entered one for a manual account) and its BIC (saved on the account, named by the bank connection, or derived from the IBAN, clearing number or bank name); a company with a single SEK bank account and no IBAN on it, or with no cash accounts, falls back to the IBAN and BIC in company settings. Every employee with a net payout needs clearing number and account number. bg_lb needs a valid company bankgiro number. Missing company details return 422 SALARY_RUN_PAYMENT_FILE_MISSING_BANK_DETAILS (details.problem names the field, details.account the paying account for iban_missing and bic_missing); missing employee accounts return 422 SALARY_RUN_PAYMENT_FILE_EMPLOYEE_BANK_MISSING with details.employees.
- An employee account that names no payable account returns 422 SALARY_RUN_PAYMENT_FILE_EMPLOYEE_BANK_INVALID with details.employees (employee_id, name, problem) for every affected employee at once; the response never echoes an account number. problem is clearing_format or account_format (correct the employee's bank details: clearing 4 digits or 5 starting with 8, account 5-10 digits without the clearing number). Both formats carry every account that passes entry, including a 5-digit Swedbank clearing with a 10-digit account. A dry run reports the same error, so preview before payday.
- The file comes back inline as `content` (a string). Write it to disk under `filename` (pain001 as UTF-8, bg_lb as ISO 8859-1 with CRLF line endings, exactly as returned) and upload it in the bank's file channel. Nothing is transmitted to the bank by this call.
- Generating the file does NOT mark the run paid and moves no money. Call :mark-paid once the bank has executed the batch, then :book to post the verifikationer.
- Bankgirot LB is being retired by the banks during 2026: prefer pain001. `format` defaults to company_settings.preferred_payment_format, which is pain001 unless the company changed it.
- Employees with a zero net payout (nollkörning, or net consumed by a nettolöneavdrag) are left out of the file and need no bank account; employee_count and total_amount cover only the paid lines. Regenerating is harmless: each call rebuilds the file, archives it as a new salary_payment_files row and re-stamps payment_file_generated_at (but see new_version for a correction).
- A correction run (is_correction, from :correct) pays only the difference: each employee's corrected net payout minus what the run it corrects already paid them (a new employee gets the full net). An employee with no difference is left out; one the correction paid too much (a lower corrected net, or removed from the run) is never paid or deducted and is named in warnings, so the person handles it. A correction with no positive difference returns 422 SALARY_RUN_PAYMENT_FILE_NOTHING_TO_PAY with details.correction.overpaid.
- A correction whose earlier run was not paid in full by bank payments made in Accounted (it was paid by a payment file or by hand, or a bank payment was refused, failed or cancelled) returns 409 SALARY_RUN_EARLIER_PAY_UNKNOWN with details.employees until a person has answered in Accounted, on the correction's page, how much of the salary each of them has received; the file then carries the rest. No API call answers it. When the answer was given after the correction's payment file was made, the call returns 422 SALARY_RUN_PAYMENT_FILE_NEW_VERSION_UNCONFIRMED until it is sent with format pain001, new_version and confirm_previous_not_approved: a new file pays everybody on the correction again. Was the earlier file approved, a person pays the rest at the bank. An earlier bank payment the bank has not carried out yet counts as paid and is named in warnings.
- Every generated file is archived and listable: the response carries payment_file_id (the archived row) and sha256 (over the bytes as encoded for the bank: UTF-8 for pain001, ISO 8859-1 for bg_lb). Compare it with the checksum of what you uploaded, and use GET /salary-runs/{id}/payment-files to retrieve exactly what was generated earlier instead of regenerating: a regeneration after a bank-detail change (new employee account, changed company IBAN) is a different file, and the archive is the record of what the bank actually received. An archive failure returns an error and no file.
- 409 SAME_PAYMENT_NOT_FOUND_AT_BANK: the bank does not find an earlier bank payment of the same amount to one of the run's employees, and that money has probably left. No file is made. A person looks in the online bank and answers in Accounted (Betalningar, Hantera), then the same call goes through with a new Idempotency-Key (under the old one the refusal is answered again); no API call answers it, and a dry run does not check it.
- The file always uses the run's payment_date as the requested execution date; the body accepts no execution date (unknown fields return 400). Change the run's payment_date (PATCH while draft) if the transfer day must move.
- Dry run (?dry_run=true) validates every precondition and returns format, filename, payment_date, employee_count, total_amount, paying_account and warnings without the content, without archiving and without stamping the run.
- Every call returns the run's current file version with the same MsgId and EndToEndIds, so the bank refuses a second upload of the month as a duplicate. If the bank refused or never approved the earlier pain001 file (for example a corrected bank account), send new_version: true with confirm_previous_not_approved: true: the file gets new ids and becomes the run's version from then on. Only confirm when the earlier file was NOT approved at the bank; two approved files pay the salaries twice. Without the confirmation the call returns 422 SALARY_RUN_PAYMENT_FILE_NEW_VERSION_UNCONFIRMED; bg_lb returns 422 SALARY_RUN_PAYMENT_FILE_NEW_VERSION_UNSUPPORTED.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ format?: "pain001" | "bg_lb", new_version?: boolean, confirm_previous_not_approved?: boolean }
```

Example request:
```json
{
  "format": "pain001"
}
```

Response `200`:
```ts
{
  data: {
    salary_run_id: string,
    payment_file_id: string,
    format: "pain001" | "bg_lb",
    version: number,
    filename: string,
    content_type: "application/xml" | "text/plain",
    content: string,
    sha256: string,
    payment_date: string,
    employee_count: number,
    total_amount: number,
    currency: "SEK",
    paying_account: { cash_account_id: string | null, name: string | null, ledger_account: string, iban_last4: string | null } | null,
    warnings: string[],
    generated_at: string
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "salary_run_id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    "payment_file_id": "f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0",
    "format": "pain001",
    "version": 1,
    "filename": "pain001_lon_2026-05.xml",
    "content_type": "application/xml",
    "content": "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Document xmlns=\"urn:iso:std:iso:20022:tech:xsd:pain.001.001.03\"><CstmrCdtTrfInitn>…</CstmrCdtTrfInitn></Document>",
    "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "payment_date": "2026-05-25",
    "employee_count": 3,
    "total_amount": 76500,
    "currency": "SEK",
    "paying_account": {
      "cash_account_id": "abababab-abab-4bab-8bab-abababababab",
      "name": "Företagskonto",
      "ledger_account": "1930",
      "iban_last4": "0123"
    },
    "warnings": [],
    "generated_at": "2026-05-20T08:00:00.000Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/salary-runs/{id}/payment-files`

**List the archived bank payment files of a salary run.**
`scope:payroll:read · risk:low · idempotent`

Returns every payment file generated for the run (ISO 20022 pain.001 or Bankgirot LB), newest first, with the file content inline. Each row is an immutable archive copy written when the file was generated (BFL 7 kap. 1 §, seven-year retention): what was handed to the bank, byte for byte. sha256 and byte_size are over `content` encoded as `charset` (UTF-8 for pain001, ISO 8859-1 for bg_lb). Cursor pagination on (generated_at, id), newest first.

**Use when:** You need the file that was actually generated earlier (to re-upload, to verify a checksum against the bank portal, or to audit what the bank received) rather than a fresh build from the run's current data.
**Do not use for:** Generating a file: use POST /salary-runs/{id}/payment-file. Marking the run paid (:mark-paid) or booking it (:book). Supplier payment batches: use the supplier-invoice payment batch endpoints.

**Pitfalls:**
- An empty list means no file has been generated for the run yet (or the run predates the archive): generate one with POST /salary-runs/{id}/payment-file.
- Rows are immutable and never deleted; a regeneration adds a new row. The newest row is not necessarily the one uploaded to the bank: compare sha256 with the checksum of the file you actually sent.
- Write `content` to disk in `charset` (pain001 as UTF-8, bg_lb as ISO 8859-1 with CRLF line endings, exactly as returned); sha256 and byte_size describe those bytes, not the JSON string.
- Every row carries the full file content, so page size matters for runs with many regenerations: use `limit` and the cursor.
- SAME_PAYMENT_NOT_FOUND_AT_BANK (409): the bank does not find an earlier payment to one of the employees, and it has probably left the account all the same. No file of the run is handed out, whatever it pays them, until a person has looked in the online bank and answered in Accounted (Betalningar, Hantera).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |

Response `200`:
```ts
{
  data: { payment_file_id: string, format: "pain001" | "bg_lb", filename: string, content_type: "application/xml" | "text/plain", charset: "utf-8" | "iso-8859-1", sha256: string, byte_size: number, payment_date: string, employee_count: number, total_amount: number, generated_at: string, version: number, previous_not_approved_confirmed: boolean, content: string }[],
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": [
    {
      "payment_file_id": "f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0",
      "format": "pain001",
      "filename": "pain001_lon_2026-05.xml",
      "content_type": "application/xml",
      "charset": "utf-8",
      "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "byte_size": 2731,
      "payment_date": "2026-05-25",
      "employee_count": 3,
      "total_amount": 76500,
      "generated_at": "2026-05-20T08:00:00.000Z",
      "version": 1,
      "previous_not_approved_confirmed": false,
      "content": "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Document xmlns=\"urn:iso:std:iso:20022:tech:xsd:pain.001.001.03\"><CstmrCdtTrfInitn>…</CstmrCdtTrfInitn></Document>"
    }
  ],
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12",
    "next_cursor": null
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/payment-orders`

**Prepare a salary run's net pay as draft bank payments, one per employee, to be signed with BankID.**
`scope:payroll:write · risk:medium · idempotent · dry-run · reversible`

Creates one draft payment order per employee with a payout: the run's payable amount (for a correction run only the difference against what the corrected run paid) to the account on the employee card, from one of the company's own bank accounts, on the banking day before payday unless execution_date is given. Nothing reaches the bank: the drafts are approved (POST /payment-orders/approve, or on the Betalningar page) and then signed with BankID by a person, on that page or through a signing link (POST /payments/signing-links), like supplier payments. An approved run moves to paid once the bank has executed every payment. Employees whose payment is approved, at the bank or executed are left out; drafts nobody approved are replaced. For a run that is paid or booked, has a payment file or had a payment that did not go through, a person confirms that the net pay has not already left another way: stage the request (?stage=true), and whoever approves the proposal in Accounted confirms it. An API call or an agent never answers that. Dry-runnable: ?dry_run=true answers each payment (payees, with the account masked), the total and the day, and creates nothing.

**Use when:** The user wants the salaries of an approved or booked salary run paid from the bank in Accounted instead of a payment file.
**Do not use for:** Supplier invoices or the skattekonto (POST /payment-orders, accounted_prepare_payments). A payment file (POST /salary-runs/{id}/payment-file). Signing: no API or MCP door signs.

**Pitfalls:**
- SALARY_RUN_BANK_PAYMENT_NOT_READY: the run is not approved, paid or booked yet (details.current_status).
- SALARY_RUN_BANK_PAYMENT_CONFIRMATION_REQUIRED: the run is paid or booked, has a payment file or had a payment that did not go through. Send the request with ?stage=true: only the person approving the proposal in Accounted (Att göra) can confirm the net pay has not left another way, and an approval by API key is refused with the same code. The preview's confirmation_required says so beforehand.
- SALARY_RUN_EARLIER_PAY_UNKNOWN: a correction run whose earlier run was not paid in full by bank payments made here: one was refused, failed or cancelled, or there was none (details.employees). A person answers on the correction's page in Accounted how much of the salary each of them has received; an agent never does. preview.correction.open names earlier payments the bank has not carried out yet, which the correction counts as paid.
- SAME_PAYMENT_NOT_FOUND_AT_BANK: the bank does not find an earlier payment of the same amount to one of the employees, of another run or of any other kind, and that money has probably left. Nothing is created. A person looks in the online bank and answers in Accounted (Betalningar, Hantera), then the same request goes through; no API call answers it, and a dry run does not check it.
- SALARY_RUN_BANK_PAYMENT_EMPLOYEE_BANK_MISSING or _INVALID: an employee card lacks a usable clearing and account number (details.employees by name).
- SALARY_RUN_BANK_PAYMENT_NOTHING_TO_PAY: nobody is left to pay. Every employee with a payout already has a bank payment (details.in_payment counts them), nobody has a payout, or a correction leaves no difference.
- PAYMENTS_UNAVAILABLE: bank payments are not switched on for the company. PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE: the account cannot pay (details.reason).
- Approving the drafts is its own right: POST /payment-orders/approve needs suppliers:write. The first salary to an employee account has payee.check unchecked, later ones known. A key a person created approves both; an agent connection's token approves known only.
- execution_date may not be in the past; a day that is no banking day moves to the next one (warnings date_moved).
- PAYMENT_DATE_TOO_FAR_AHEAD: the day is more than twelve months ahead, which the bank refuses; details.latest_execution_date is the last day it takes.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ cash_account_id: string, execution_date?: string }
```

Example request:
```json
{
  "cash_account_id": "41b0…"
}
```

Response `200`:
```ts
{
  data: {
    salary_run_id: string,
    payment_orders: { payment_order_id: string, handle?: string, supplier_invoice_id: string | null, payment_order_batch_id: string | null, status: "draft" | "approved" | "submitted" | "awaiting_signature" | "awaiting_second_signer" | "accepted" | "executed" | "rejected" | "cancelled" | "failed", amount: number, currency: string, requested_execution_date: string, cash_account_id: string, payee: { type: "bankgiro" | "plusgiro" | "bank_account" | "iban", label: string, name: string, source: "invoice" | "supplier" | "skatteverket" | "employee" | "manual", check: "unchecked" | "known" | "new" | "changed" }, reference: { type: "ocr" | "message", value: string }, end_to_end_id: string, provider_status: string | null, provider_error_code: string | null, outcome_unknown: boolean, bank_confirming: boolean, not_found_at_bank: boolean, seen_at_bank_at: string | null, maybe_signed: boolean, approved_at: string | null, submitted_at: string | null, signed_at: string | null, executed_at: string | null, cancelled_at: string | null, cancelled_by: "person" | "at_bank" | "accounted" | null, last_signing_failure: { code: string, at: string } | null, matched_at: string | null, created_at: string, updated_at: string, supplier_invoice: { supplier_invoice_number: string | null, due_date: string | null, supplier_name: string | null } | null }[],
    total: number,
    replaced_draft_ids: string[],
    warnings: { code: "after_payday" | "date_moved", payday?: string, from?: string, to?: string }[],
    next: { sign_in_app: string }
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "salary_run_id": "run_a8f1…",
    "payment_orders": [],
    "total": 44697.99,
    "replaced_draft_ids": [],
    "warnings": [],
    "next": {
      "sign_in_app": "https://app.accounted.se/payments"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/salary-runs/{id}/payslips/{employeeId}/pdf`

**Download one employee's payslip as PDF.**
`scope:payroll:read · risk:low · idempotent`

Returns the rendered payslip (lönespecifikation) as application/pdf, byte-equivalent to the dashboard download. Content-Disposition is attachment with a filename derived from the period and employee name.

**Use when:** You need the payslip document itself: archiving, forwarding to the employee outside the Accounted send flow (pass audience=employee), or attaching to an external HR system.
**Do not use for:** The payslip DATA (amounts, line items): use GET /salary-runs/{id}/employees/{employeeId}, which is cheaper and structured. Emailing payslips to employees: POST /salary-runs/{id}/send-payslips sends each a secure link.

**Pitfalls:**
- The PDF renders whatever the run currently holds: for a draft run that has not been calculated, amounts are 0.
- PDF rendering takes a few hundred milliseconds; cache on the client if requesting repeatedly.
- Without audience the PDF is the employer view and always prints Arbetsgivarkostnad and Beräkningsunderlag. A PDF you forward to the employee should use audience=employee, so it matches the emailed payslip link and honours the company's section switches.
- audience=employee on an approved, paid or booked run, from a key that also holds payroll:write on a company it may write, issues the payslip: the first employee copy of the run (or the payslip email, whichever comes first) fixes which sections it prints, and every later employee copy of that run prints the same sections even after the company changes its switches. A key with only payroll:read (or a read-only membership or connection) never fixes anything: it gets the sections the run was issued with, or the current switches while the run is not issued yet. On a draft or review run the employee copy follows the current switches and fixes nothing.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `employeeId` | path | `string` | yes |  |
| `audience` | query | `"employer" \| "employee"` | no | employer (default): every section, the employer's own view. employee: the copy the employee receives; Arbetsgivarkostnad and Beräkningsunderlag follow salary_payslip_show_employer_cost / salary_payslip_show_breakdown (GET /salary/settings). |

Response `200` (`application/pdf`).

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/revert`

**Send a salary run in review back to draft so it can be edited.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Moves the run from `review` to `draft`. Nothing is booked: the calculated figures stay on the run until it is recalculated, and payslip lines, employees and salaries become editable again. An AGI generated from the run in review that is only generated is deleted, since the recalculation (or a new payment date, which moves the redovisningsperiod) replaces its figures; one Skatteverket has, is signing or holds the underlag of, one exported as a file, and one the tax was paid from are left as they are. Run POST /salary-runs/{id}/calculate afterwards to get back to review. Idempotent. Dry-runnable.

**Use when:** A calculated run needs a change before approval: a missing line, an employee added or removed, a corrected salary or absence in the deviation period.
**Do not use for:** An approved run (POST /salary-runs/{id}/unapprove first) or a paid or booked run (POST /salary-runs/{id}/correct).

**Pitfalls:**
- Only a run in `review` can be reverted: anything else returns 400 SALARY_RUN_REVERT_NOT_REVIEW with details.current_status.
- A run that moves on between the check and the write returns 409 SALARY_RUN_STATUS_CHANGED: read it again.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { salary_run_id: string, status: "draft" },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "salary_run_id": "run_a8f1…",
    "status": "draft"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/salary-runs/{id}/review`

**Check a salary run before approval: what changed per employee and why, and what to look at.**
`scope:payroll:read · risk:low · idempotent`

Returns one row per employee, sorted by the size of the change: gross and net, last booked run's gross and net, the change, the reasons from the run's own inputs (a salary, degree or tax table other than last month's, absence, vacation and worked hours in the avvikelseperiod, OB and övertid, pay inputs, one-off lines), warnings (blocking: no calculation, negative net; the rest as listed), and whether a person marked the payslip checked (a check holds for the net it was made at). Totals: checked of total, blocking and other warnings.

**Use when:** After accounted_calculate_salary_run and before approval: summarise for the person what changed and what to look at ("3 changes worth a look, all explained; Anna has no bank account").
**Do not use for:** A payslip's lines: accounted_get_salary_run. The month's steps: accounted_get_payroll_cycle.

**Pitfalls:**
- Read it after calculating: an uncalculated payslip carries the blocking warning not_calculated, and its amounts are 0 or those of the previous calculation.
- A reason explains, it does not price: the amounts are on the payslip lines.
- The checked mark is a person's; there is no tool to set it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    salary_run_id: string,
    status: string,
    previous_run: { salary_run_id: string, period_year: number, period_month: number } | null,
    employees: { employee_id: string, name: string, gross: number, net: number, previous: { gross: number, net: number } | null, change: number, reasons: { code: string }[], warnings: { code: string, blocking: boolean }[], checked: { at: string, by: string | null } | null }[],
    checked: number,
    total: number,
    blocking: number,
    warnings: number
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "salary_run_id": "7e2a…",
    "status": "review",
    "previous_run": {
      "salary_run_id": "5c1b…",
      "period_year": 2026,
      "period_month": 11
    },
    "employees": [
      {
        "employee_id": "a8f1…",
        "name": "Anna Andersson",
        "gross": 33240,
        "net": 25110,
        "previous": {
          "gross": 35000,
          "net": 26300
        },
        "change": -1760,
        "reasons": [
          {
            "code": "absence",
            "absence_type": "sick",
            "days": 2
          }
        ],
        "warnings": [],
        "checked": null
      }
    ],
    "checked": 0,
    "total": 1,
    "blocking": 0,
    "warnings": 0
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/send-payslips`

**Send the employees on an approved salary run their payslip: a secure email link, or the PDF to their Kivra or Billo mailbox.**
`scope:payroll:write · risk:medium · idempotent · dry-run`

Sends each employee on the run (or only those in employee_ids) an email with a secure link to their lönebesked (never a PDF attachment: salary data and personnummer must not sit in inboxes). Each send rotates the employee's link, so a link emailed earlier for the run stops working. With channel kivra or billo, the payslip PDF goes to each employee's mailbox there first, found by the employee's personnummer (Kivra: the employees Kivra matches as its users; Billo: everyone with a personnummer), and whoever it does not reach gets the email link; each delivery says which channel reached the employee. Every attempt, sent, failed or skipped for a missing email address, is written to the delivery log (salary_payslip_deliveries, BFL 7 kap.). One employee failing does not stop the others. Requires the run to be approved, paid or booked. Dry-runnable: the dry run lists the recipients and who lacks an email address, and sends nothing.

**Use when:** The run is approved (or paid/booked) and the employees should get their payslips, a group paid on its own day should get theirs (employee_ids), or a payslip should be re-sent after an employee's email address was corrected.
**Do not use for:** Fetching the payslip document yourself (GET /salary-runs/{id}/payslips/{employeeId}/pdf) or reading payslip amounts (GET /salary-runs/{id}/employees/{employeeId}).

**Pitfalls:**
- A draft or review run returns 400 SALARY_PAYSLIPS_SEND_INVALID_STATUS: approve it first.
- Re-sending emails everyone on the run (or in employee_ids) again and invalidates their links sent before.
- An employee_ids entry not on the run refuses the whole send with 400 SALARY_PAYSLIPS_EMPLOYEE_NOT_ON_RUN (details.employee_ids); nothing is sent.
- Employees without an email address are skipped and counted in `skipped`, not an error: fix the address with PATCH /employees/{id} and send again.
- Refused with 403 from the sandbox company (SALARY_PAYSLIPS_SEND_SANDBOX). Without a subscription a company sends 25 emails a month, invoices and payslips together: a run with more employees with an address than are left is refused whole, dry run too (409 EMAIL_FREE_LIMIT_REACHED, details.left).
- channel kivra or billo is refused before anything is sent while sending through that mailbox is not active for the company (409 DIGITAL_MAILBOX_SENDING_NOT_ACTIVE with details.state: off, switched on by a person under Settings, Sources; pending, waiting for the provider to approve; rejected, declined by the provider), while Kivra lacks the employer address, email and phone in the company settings (400 DIGITAL_MAILBOX_EMPLOYER_CONTACT_MISSING), and, for Kivra, which is priced per payslip, past what the month includes until the charge for more is open (409 USAGE_LIMIT_REACHED, or USAGE_SUBSCRIPTION_REQUIRED without a subscription): an owner or administrator of a paying company opens it under Settings, Subscription, Usage, at the price stated there, any other member asks there and support opens it, and an agent never opens it. The dry run applies the same refusals.
- A delivery counted in `unconfirmed` may have arrived although its status is failed: the mail provider gave no clear answer. Ask the employee before you send it again.
- Not idempotent towards the recipients: a replay with a new Idempotency-Key emails everyone again.
- The first send (or the first employee-copy PDF, whichever comes first) fixes which payslip sections the employee copy of this run prints, from salary_payslip_show_employer_cost / salary_payslip_show_breakdown at that moment. Changing those settings afterwards never changes a payslip of this run that employees already have; re-sending keeps the fixed sections.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ employee_ids?: string[], channel?: "email" | "kivra" | "billo" }
```

Example request:
```json
{
  "channel": "kivra"
}
```

Response `200`:
```ts
{
  data: {
    salary_run_id: string,
    sent: number,
    skipped: number,
    failed: number,
    unconfirmed?: number,
    total: number,
    deliveries: { employee_id: string, employee_name: string, status: "sent" | "failed" | "skipped", channel: "email" | "kivra" | "billo", error: string | null }[]
  },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "salary_run_id": "run_a8f1…",
    "sent": 2,
    "skipped": 1,
    "failed": 0,
    "total": 3,
    "deliveries": [
      {
        "employee_id": "emp_1…",
        "employee_name": "Anna Andersson",
        "status": "sent",
        "channel": "kivra",
        "error": null
      },
      {
        "employee_id": "emp_2…",
        "employee_name": "Björn Berg",
        "status": "skipped",
        "channel": "email",
        "error": "Anställd saknar e-postadress"
      }
    ]
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary-runs/{id}/unapprove`

**Recall the approval of a salary run (approved back to review).**
`scope:payroll:write · risk:medium · idempotent · dry-run · reversible`

Moves an approved run back to `review` and clears the approver, the AGI generation stamp, the payment-file tracking and the calculation: what the run reads can have changed while it was approved, so it is calculated again before it can be approved. A generated AGI declaration that never reached Skatteverket is deleted, because its amounts may change; one whose underlag Skatteverket holds, or that the tax was paid from, is kept. Refused once the AGI is being signed, has been filed or was exported as a file (which may have been filed by hand): the period is then changed with a corrected AGI. A paid or booked run is never unapproved: a paid run nothing has booked is first taken back to approved in the app (Ångra betald), a booked one is corrected. Payslips already emailed are not recalled. Idempotent. Dry-runnable: the dry run names the AGI declaration it would delete, whether a payment file was generated and how many payslips were sent.

**Use when:** An approved run turns out wrong before it was paid and before the AGI was filed, and must be recalculated.
**Do not use for:** A paid or booked run (POST /salary-runs/{id}/correct) or a period whose AGI was filed (file a corrected AGI).

**Pitfalls:**
- Only an `approved` run: anything else returns 400 SALARY_RUN_UNAPPROVE_NOT_APPROVED.
- An AGI in pending_signature, exported, submitted or accepted (or agi_submitted_at set) returns 409 SALARY_RUN_UNAPPROVE_AGI_FILED.
- A payment file generated for the run may already be with the bank: the API cannot know. Check before recalling, or salaries may be paid on the old amounts.
- The run cannot be approved again as it is: revert it to draft (POST /salary-runs/{id}/revert), change what was wrong, calculate it (POST /salary-runs/{id}/calculate) and approve it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { salary_run_id: string, status: "review", deleted_agi_declaration_id: string | null },
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
    warnings?: { code: string, message_sv: string, message_en: string, remediation?: { description: string, tool?: string, args?: Record<string, unknown>, resource?: string }, payment_order_id?: string, supplier_invoice_id?: string, details?: Record<string, unknown> }[],
    partial_expansions?: string[],
    coverage?: Record<string, unknown>
  }
}
```

Example response `200`:
```json
{
  "data": {
    "salary_run_id": "run_a8f1…",
    "status": "review",
    "deleted_agi_declaration_id": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```
