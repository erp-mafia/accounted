<!-- GENERATED FILE, do not edit. Source: lib/api/v1 registry + scripts/api-skill/overlays. Regenerate with `npm run apiskill:generate`. -->

# Suppliers (AP) endpoints

Accounts payable: supplier register, received supplier invoices (register -> approve -> book if deferred -> pay via a supplier payment file, a bank payment order signed with BankID in Accounted, or mark-paid, or credit), the Bankgiro Lookup checks (the registered name behind a payee giro, the company's own giro numbers), and expense claims (utlägg) with their payouts.

Conventions (auth, envelope, pagination, dry-run, idempotency, standard errors)
are in SKILL.md and are not repeated per endpoint.

### `GET /api/v1/companies/{companyId}/expense-claims`

**List expense claims (utlägg): what the company owes owners and employees for private purchases.**
`scope:suppliers:read · risk:low · idempotent`

Returns the utlägg register newest first: each claim's claimant, SEK amount, VAT, cost and liability account, status (registered = still owed, paid = repaid), the salary run that repays it when it is on a payslip (salary_run_id) and the verifikat that booked it. Filter by status or employee_id. Cursor pagination: pass next_cursor back as cursor; next_cursor is null on the last page.

**Use when:** You need the open claims before paying someone back or matching a bank transfer, or you are reconciling 2893/2820/2890 against who is owed what.
**Do not use for:** Supplier invoices (GET /supplier-invoices) or salary (the payroll endpoints).

**Pitfalls:**
- A registered claim waits for a payout only while awaits_payout is true. One put on a payslip stays registered until the salary run is booked, with salary_run_id naming the run: it is paid with that salary, so never pay it out or match a bank transfer to it (409 EXPENSE_PAYOUT_ON_PAYSLIP). One in a bank payment (payment_order_id) is booked paid against that payment's debit with the payment's other claims; any other payout is refused (409 EXPENSE_PAYOUT_IN_BANK_PAYMENT). On one in neither nothing is owed: its verifikat is reversed or missing (404 EXPENSE_PAYOUT_CLAIMS_NOT_FOUND), or credits the bank and no debt account because the company paid the purchase itself (409 EXPENSE_PAYOUT_ALREADY_PAID with details.journal_entry_id: link the claim to that verifikat with POST /expense-claims/payouts/link).
- amount_sek is gross incl. VAT: the amount owed, not the cost.
- A claim on 2018 (enskild firma owner) is an egen insättning, not a debt; it is listed but is not normally paid back.
- The page is in data.expense_claims with data.next_cursor; a cursor that no longer decodes starts from the first page.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `status` | query | `"registered" \| "paid"` | no | registered = still owed, paid = repaid. |
| `employee_id` | query | `string` | no | Only this employee's claims. |
| `cursor` | query | `string` | no | next_cursor from the previous page. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). |

Response `200`:
```ts
{
  data: {
    expense_claims: { expense_claim_id: string, handle?: string, employee_id: string | null, claimant_name: string, description: string, expense_date: string, amount_sek: number, vat_sek: number, currency: string, amount_in_currency: number | null, exchange_rate: number | null, expense_account: string, liability_account: string, document_id: string | null, status: "registered" | "paid", awaits_payout: boolean, journal_entry_id: string | null, payout_batch_id: string | null, salary_run_id: string | null, payment_order_id: string | null, created_at: string }[],
    next_cursor: string | null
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
    "expense_claims": [
      {
        "expense_claim_id": "5a0a…",
        "employee_id": null,
        "claimant_name": "Anna Svensson",
        "description": "USB-hubb",
        "expense_date": "2026-09-01",
        "amount_sek": 500,
        "vat_sek": 100,
        "currency": "SEK",
        "amount_in_currency": null,
        "exchange_rate": null,
        "expense_account": "5410",
        "liability_account": "2893",
        "document_id": null,
        "status": "registered",
        "awaits_payout": true,
        "journal_entry_id": "9c1e…",
        "payout_batch_id": null,
        "salary_run_id": null,
        "payment_order_id": null,
        "created_at": "2026-09-01T09:12:00Z"
      }
    ],
    "next_cursor": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/expense-claims`

**Register an expense claim (utlägg) and post its verifikat.**
`scope:suppliers:write · risk:medium · idempotent · dry-run · reversible`

Books a business cost someone paid privately: Debit the cost account (net), Debit 2641 (vat_amount), Credit the person's liability account (gross), in one verifikat posted immediately. The liability account follows the claimant: employee_id books 2820; otherwise the owner's account for the legal form (2893 aktiebolag, 2018 enskild firma as egen insättning, 2890 förening member) with claimant_name. A person with a settlement account of their own (avräkningskonto, e.g. 2894) is booked on it with liability_account, and their next claims follow without it: omitted, the account of the person's latest claim is used. Foreign currency converts at exchange_rate or Riksbanken's rate for expense_date. reverse_charge (eu_services or non_eu_services) books omvänd skattskyldighet for a service under huvudregeln (SaaS, licences, ads, consulting) from a seller abroad that charged no VAT: the fiktiv moms 2645/2614 and the 4535|4531/4598 basis pair join the generated rows. lines replaces the generated rows (templates, hand-built rows) and must credit the liability account with exactly amount, on the only line on that account. dimensions ({sie_dim_no: code}, kostnadsställe/projekt) tags the cost line, or with lines every class 3-8 line, where a line's own dimensions win per key. document_id attaches the receipt to the verifikat; inbox_item_id marks the inbox item booked and attaches its own document as the receipt, so document_id is then not needed. Idempotent. Dry-runnable.

**Use when:** A receipt was paid with a private card or cash: the answer to "Vem betalade?" is the owner or an employee, not the company account.
**Do not use for:** A purchase the company paid itself (categorize the bank transaction or register a supplier invoice), an unpaid supplier invoice (POST /supplier-invoices) or mileage (körjournal).

**Pitfalls:**
- amount is gross incl. VAT and vat_amount must be below it. Foreign VAT is not deductible on 2641: for a receipt from a seller abroad send vat_amount 0. Add reverse_charge only for a service under huvudregeln (SaaS, licences, ads, consulting) bought from a seller abroad that charged no VAT. Hotel, restaurant, taxi, passenger transport and event admission abroad are taxed where performed, and a VAT-exempt service (e.g. a bank fee) carries none: no reverse_charge, the whole amount is cost.
- With reverse_charge, an expense_account that reports a momsruta of its own that does not match the kind (4512, 4545-4547, 4531 with eu_services, a kontoplan momskod for another purchase, a reverse-charge momskod without a 25/12/6 % rate) or is 4598 answers 400 EXPENSE_CLAIM_INVALID_LINES: book on an ordinary cost account.
- In lines, a second line on the liability account, or one on another account the person is owed on (the usual one of their kind, or the one of their latest claim), answers 400 EXPENSE_CLAIM_LINE_ON_LIABILITY_ACCOUNT (details.account): the credit there is the claim itself, and with another line the person would be owed one amount and paid another. Put the cost on the account for what was bought, and leave a private part out of the claim.
- The verifikat is posted at once and is immutable: undo it with DELETE /expense-claims/{id}, which posts a storno.
- employee_id wins over claimant_name: the employee's own name is stored.
- liability_account takes a 28xx account (not 2898, nor one a company card books on) and sticks to the person: their next claim is booked on it unless another is named. In an enskild firma the owner's claims are always on 2018. Anything else answers 400 EXPENSE_CLAIM_LIABILITY_ACCOUNT_NOT_ALLOWED (details.account). With lines, credit the same account there; lines that credit the usual account of the claimant's kind keep working without it. The latest claim is the latest one booked: when several are staged before the first is approved, name liability_account on each.
- A date in a locked period or behind the company lock date returns 400 PERIOD_LOCKED; no open fiscal year returns EXPENSE_CLAIM_NO_FISCAL_PERIOD.
- expense_account is a STRING in class 4-8 ("5410"), never a number.
- A dry run answers the would-be verifikat in preview.verifikat.lines (account_number, debit_amount, credit_amount) and refuses what the commit refuses: a line account that is deactivated or not in BAS 2026 returns 400 ACCOUNTS_NOT_IN_CHART. A BAS account merely missing from the chart passes; the commit adds it.
- Lines that deduct more than half the VAT on leasing or hiring a personbil (5615, 5820; ML 13 kap. 22 §) are still booked, and the answer (and the dry run) carries meta.warnings PERSONBIL_VAT_ABOVE_HALF: show the user its text, which says when the full VAT is right.
- On 7699 with employee_id, the preview's friskvard_allowance says what the employee's claims on 7699 with a receipt date in the year use of the tax-free friskvårdsbidrag (limit_sek, used_before_sek, used_after_sek, over_limit). Over the limit the preview and the answer carry the warning FRISKVARD_LIMIT_EXCEEDED: the claim is booked all the same, but if it is paid out as friskvårdsbidrag the whole amount for the year is taxable, not only the part above. Say the figures to the person. Not counted: purchases on the company's own card, and other proposals still waiting for approval, so add those when you stage several. The figures are left out when the year's limit is not loaded or they cannot be read, and they are part of what a preview token pins: another claim on 7699 registered in between answers PREVIEW_STALE with the new figures.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  description: string,
  expense_date: string,
  amount: number,
  vat_amount?: number,
  currency?: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD",
  exchange_rate?: number,
  expense_account: string,
  employee_id?: string | null,
  claimant_name?: string,
  liability_account?: string,
  document_id?: string | null,
  inbox_item_id?: string | null,
  dimensions?: Record<string, string>,
  reverse_charge?: "eu_services" | "non_eu_services",
  lines?: { account_number: string, debit_amount?: number, credit_amount?: number, line_description?: string | null, dimensions?: Record<string, string> }[]
}
```

Example request:
```json
{
  "description": "USB-hubb",
  "expense_date": "2026-09-01",
  "amount": 500,
  "vat_amount": 100,
  "expense_account": "5410",
  "claimant_name": "Anna Svensson"
}
```

Response `200`:
```ts
{
  data: {
    expense_claim_id: string,
    handle?: string,
    employee_id: string | null,
    claimant_name: string,
    description: string,
    expense_date: string,
    amount_sek: number,
    vat_sek: number,
    currency: string,
    amount_in_currency: number | null,
    exchange_rate: number | null,
    expense_account: string,
    liability_account: string,
    document_id: string | null,
    status: "registered" | "paid",
    awaits_payout: boolean,
    journal_entry_id: string | null,
    payout_batch_id: string | null,
    salary_run_id: string | null,
    payment_order_id: string | null,
    created_at: string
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
    "expense_claim_id": "5a0a…",
    "employee_id": null,
    "claimant_name": "Anna Svensson",
    "description": "USB-hubb",
    "expense_date": "2026-09-01",
    "amount_sek": 500,
    "vat_sek": 100,
    "currency": "SEK",
    "amount_in_currency": null,
    "exchange_rate": null,
    "expense_account": "5410",
    "liability_account": "2893",
    "document_id": null,
    "status": "registered",
    "awaits_payout": true,
    "journal_entry_id": "9c1e…",
    "payout_batch_id": null,
    "salary_run_id": null,
    "payment_order_id": null,
    "created_at": "2026-09-01T09:12:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/expense-claims/{id}`

**Read one expense claim (utlägg).**
`scope:suppliers:read · risk:low · idempotent`

Returns one claim: who is owed, the SEK amount and VAT, the cost and liability accounts, its status, the salary run that repays it while it is on a payslip (salary_run_id), the verifikat that booked it (journal_entry_id) and, once paid, the payout batch.

**Use when:** You hold an expense_claim_id (from the list or a create) and need its current status.
**Do not use for:** Finding claims: list them with GET /expense-claims?status=registered.

**Pitfalls:**
- An id from another company answers 404 EXPENSE_CLAIM_NOT_FOUND.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    expense_claim_id: string,
    handle?: string,
    employee_id: string | null,
    claimant_name: string,
    description: string,
    expense_date: string,
    amount_sek: number,
    vat_sek: number,
    currency: string,
    amount_in_currency: number | null,
    exchange_rate: number | null,
    expense_account: string,
    liability_account: string,
    document_id: string | null,
    status: "registered" | "paid",
    awaits_payout: boolean,
    journal_entry_id: string | null,
    payout_batch_id: string | null,
    salary_run_id: string | null,
    payment_order_id: string | null,
    created_at: string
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
    "expense_claim_id": "5a0a…",
    "employee_id": null,
    "claimant_name": "Anna Svensson",
    "description": "USB-hubb",
    "expense_date": "2026-09-01",
    "amount_sek": 500,
    "vat_sek": 100,
    "currency": "SEK",
    "amount_in_currency": null,
    "exchange_rate": null,
    "expense_account": "5410",
    "liability_account": "2893",
    "document_id": null,
    "status": "registered",
    "awaits_payout": true,
    "journal_entry_id": "9c1e…",
    "payout_batch_id": null,
    "salary_run_id": null,
    "payment_order_id": null,
    "created_at": "2026-09-01T09:12:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/expense-claims/{id}`

**Delete a registered expense claim; its verifikat is reversed by storno, never deleted.**
`scope:suppliers:write · risk:medium · idempotent · dry-run`

Removes an unpaid claim from the register. The verifikat that booked it stays (BFL 5 kap 5 §): a storno verifikat reverses it and the receipt stays on the original. A claim scheduled on a draft payslip has that line removed first. Paid claims and claims on a payslip past draft are refused. Answers reversal_entry_id (null when the original verifikat no longer exists). Idempotent. Dry-runnable.

**Use when:** A claim was registered by mistake (wrong person, duplicate receipt) and has not been paid back.
**Do not use for:** Correcting an amount or account on a booked claim (delete and register again, or correct the verifikat), or undoing a payout.

**Pitfalls:**
- A paid claim returns 409 EXPENSE_CLAIM_ALREADY_PAID; a claim on a payslip past draft returns 409 EXPENSE_CLAIM_ON_PAYSLIP.
- The storno is a new verifikat with its own number: the original number is never freed.
- A locked period for the storno date surfaces as PERIOD_LOCKED from the engine.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { deleted: true, expense_claim_id: string, reversal_entry_id: string | null },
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
    "deleted": true,
    "expense_claim_id": "5a0a…",
    "reversal_entry_id": "b7d2…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/expense-claims/payouts`

**Record that the company paid a person back for their expense claims.**
`scope:suppliers:write · risk:medium · idempotent · dry-run`

Books one repayment of N registered claims of ONE person: Debit the liability account (2013 eget uttag for an enskild firma owner's 2018), Credit cash_account (19xx), for the claims' total, and marks them paid, all in one transaction that locks the claims. No money moves: this records a transfer made outside Accounted. Idempotent. Dry-runnable.

**Use when:** The person was paid back from an account without a bank feed, or the transfer cannot be matched to a bank row.
**Do not use for:** A repayment that is a bank transaction in Accounted: match it (POST /transactions/{id}/match-expense-payout), or the row gets booked twice. A repayment whose verifikat is already booked: link it (POST /expense-claims/payouts/link). Repayment through salary is the payroll flow.

**Pitfalls:**
- All claims must belong to one person (400 EXPENSE_PAYOUT_MIXED_CLAIMANTS). Claims on different liability accounts are fine: each account is debited with what is owed there.
- A paid claim returns 409 EXPENSE_PAYOUT_ALREADY_PAID; one on a payslip returns 409 EXPENSE_PAYOUT_ON_PAYSLIP.
- cash_account is a STRING 19xx ("1930") that must be active in the chart.
- Partial payouts are not supported: pay whole claims.
- A transfer another verifikat already seems to book returns 409 TRANSACTION_BOOK_POSSIBLE_DUPLICATE naming it (details.candidate), and so does an older verifikat that since the last purchase has repaid exactly what the claims are owed (details.candidate.repaid_debt is then true; for a payout that books a bank transaction, only one that has no bank transaction of its own). When it is the same payment, link the claims to that verifikat (POST /expense-claims/payouts/link). If the payout was to book a bank transaction, then link that to the verifikat too (POST /transactions/{id}/link-journal-entry), or ignore it once the person agrees that it is a copy of one already booked there (POST /transactions/{id}/ignore). Only when the person says it is another payment, resend with force=true and expected_duplicate_journal_entry_id; that is recorded in the behandlingshistorik.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  claim_ids: string[],
  payout_date: string,
  cash_account: string,
  notes?: string,
  force?: boolean,
  expected_duplicate_journal_entry_id?: string
}
```

Example request:
```json
{
  "claim_ids": [
    "5a0a…"
  ],
  "payout_date": "2026-09-05",
  "cash_account": "1930"
}
```

Response `200`:
```ts
{
  data: {
    batch_id: string,
    journal_entry_id: string,
    voucher_number: number | null,
    total_sek: number,
    claim_count: number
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
    "batch_id": "e1f0…",
    "journal_entry_id": "4d2a…",
    "voucher_number": 118,
    "total_sek": 500,
    "claim_count": 1
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/expense-claims/payouts/link`

**Mark expense claims paid by a verifikat that is already booked.**
`scope:suppliers:write · risk:medium · idempotent · dry-run`

Links N registered claims of ONE person to the posted verifikat that already repaid them, and marks them paid. Books nothing and changes no verifikat. The verifikat must debit each liability account the claims are owed on (2013 for an enskild firma owner's 2018) with at least their sum; claims already linked to it count too, so one debit never pays two claims. Idempotent. Dry-runnable.

**Use when:** The repayment was booked by hand, for instance as one part of a larger transfer, and the claims still read as unpaid.
**Do not use for:** A repayment that is not booked yet: record it (POST /expense-claims/payouts) or match its bank row (POST /transactions/{id}/match-expense-payout).

**Pitfalls:**
- The verifikat must be booked by hand, from a bank row, from an inbox document or by import, or be a correction of one (409 EXPENSE_PAYOUT_LINK_VOUCHER_NOT_ELIGIBLE). A storno, a salary run, an opening balance and a payout Accounted booked are refused.
- A claim whose own verifikat credits the bank and no debt account is paid by that verifikat, or by the correction of it that stands: link it there. Any other answers 409 EXPENSE_PAYOUT_LINK_VOUCHER_NOT_ELIGIBLE.
- A verifikat that debits too little answers 409 EXPENSE_PAYOUT_LINK_VOUCHER_TOO_SMALL, with claims_sek and debited_sek per account in details.accounts.
- The link follows the verifikat: a correction that still covers the claims takes it over. When the verifikat is reversed or deleted, the claims are registered again; when it is corrected to debit less, the links it no longer covers go, the newest first. A claim whose own verifikat is corrected to another debt account keeps its link only if the verifikat debits that account too. A verifikat in a locked period that is corrected in a later one keeps the link, and the correction counts those claims as its own.
- No API or MCP call takes a link back: a person does it in Accounted (Utlägg, Koppla bort).
- All claims must belong to one person (400 EXPENSE_PAYOUT_MIXED_CLAIMANTS).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ claim_ids: string[], journal_entry_id: string }
```

Example request:
```json
{
  "claim_ids": [
    "5a0a…"
  ],
  "journal_entry_id": "4d2a…"
}
```

Response `200`:
```ts
{
  data: {
    batch_id: string,
    journal_entry_id: string,
    voucher_number: number | null,
    total_sek: number,
    claim_count: number,
    voucher_series: string | null,
    entry_date: string,
    description: string | null,
    claimant_name: string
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
    "batch_id": "e1f0…",
    "journal_entry_id": "4d2a…",
    "voucher_series": "A",
    "voucher_number": 118,
    "entry_date": "2026-09-05",
    "description": "Återbetalning lån och utlägg",
    "claimant_name": "Anna Svensson",
    "total_sek": 500,
    "claim_count": 1
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/payment-orders`

**List bank payment orders (betalningar via banken), newest first.**
`scope:suppliers:read · risk:low · idempotent`

Returns the company's bank payment orders, newest first, cursor-paginated: status, amount, execution date, the payee as the order carries it (with its check), the reference, the bank's own status, and the supplier invoice each order pays. Filter by status (one status, open for everything not yet closed, or all) or by supplier_invoice_id. Pass next_cursor from the answer as cursor to get the next page; it is null on the last page.

**Use when:** Following up bank payments: what is waiting for approval or signing, what the bank holds, what is paid.
**Do not use for:** Payment files (betalfiler): GET /supplier-payment-batches. Preparing a payment: POST /payment-orders.

**Pitfalls:**
- next_cursor rides in data (not meta): pass it back as ?cursor= until it is null.
- An executed order stays open until its bank debit is matched to the invoice (matched_at); the invoice shows as unpaid until then.
- outcome_unknown true means the bank may hold the payment while its answer was lost: nobody should pay the invoice again; a person resolves it in Accounted.
- awaiting_signature with bank_confirming true is signed: the bank answers RCVD for a while after the BankID, and nothing waits for a person. submitted is unsigned, and the online bank does not show it.
- provider_status CANC does not say who cancelled: a cancel made in Accounted ends there too. Read cancelled_by, and last_signing_failure for why a BankID ended unsigned.
- cancelled_by at_bank does not say whether the bank or someone in the online bank cancelled it: ask before paying it again.
- Who a payment to an employee goes to (payee.source employee: a salary or an utlägg) takes payroll:read: without it payee.name is "Anställd" and payee.label is "****".

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `status` | query | `"draft" \| "approved" \| "submitted" \| "awaiting_signature" \| "awaiting_second_signer" \| "accepted" \| "executed" \| "rejected" \| "cancelled" \| "failed" \| "open" \| "all"` | no | One status; open (every order not closed: drafts, approved, at the bank, and executed ones whose debit is not matched yet); or all (default). |
| `supplier_invoice_id` | query | `string` | no | Only the orders that pay this supplier invoice. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). |
| `cursor` | query | `string` | no | next_cursor from the previous page. Omit for the first page. |

Response `200`:
```ts
{
  data: {
    payment_orders: { payment_order_id: string, handle?: string, supplier_invoice_id: string | null, payment_order_batch_id: string | null, status: "draft" | "approved" | "submitted" | "awaiting_signature" | "awaiting_second_signer" | "accepted" | "executed" | "rejected" | "cancelled" | "failed", amount: number, currency: string, requested_execution_date: string, cash_account_id: string, payee: { type: "bankgiro" | "plusgiro" | "bank_account" | "iban", label: string, name: string, source: "invoice" | "supplier" | "skatteverket" | "employee" | "manual", check: "unchecked" | "known" | "new" | "changed" }, reference: { type: "ocr" | "message", value: string }, end_to_end_id: string, provider_status: string | null, provider_error_code: string | null, outcome_unknown: boolean, bank_confirming: boolean, approved_at: string | null, submitted_at: string | null, signed_at: string | null, executed_at: string | null, cancelled_at: string | null, cancelled_by: "person" | "at_bank" | "accounted" | null, last_signing_failure: { code: string, at: string } | null, matched_at: string | null, created_at: string, updated_at: string, supplier_invoice: { supplier_invoice_number: string | null, due_date: string | null, supplier_name: string | null } | null }[],
    next_cursor: string | null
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
    "payment_orders": [
      {
        "payment_order_id": "7c2e…",
        "supplier_invoice_id": "9e2f…",
        "payment_order_batch_id": null,
        "status": "draft",
        "amount": 737.5,
        "currency": "SEK",
        "requested_execution_date": "2026-10-20",
        "cash_account_id": "41b0…",
        "payee": {
          "type": "bankgiro",
          "label": "BG 5050-1055",
          "name": "Derome Bygg AB",
          "source": "supplier",
          "check": "known"
        },
        "reference": {
          "type": "ocr",
          "value": "4400112233"
        },
        "end_to_end_id": "ACC7C2E1A2F3B4C5",
        "provider_status": null,
        "provider_error_code": null,
        "outcome_unknown": false,
        "bank_confirming": false,
        "approved_at": null,
        "submitted_at": null,
        "signed_at": null,
        "executed_at": null,
        "cancelled_at": null,
        "cancelled_by": null,
        "last_signing_failure": null,
        "matched_at": null,
        "created_at": "2026-10-10T09:00:00Z",
        "updated_at": "2026-10-10T09:00:00Z",
        "supplier_invoice": {
          "supplier_invoice_number": "CD3014794407",
          "due_date": "2026-10-20",
          "supplier_name": "Derome Bygg AB"
        }
      }
    ],
    "next_cursor": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/payment-orders`

**Prepare draft bank payments (betalningar via banken) for supplier invoices, or one payment in to the skattekonto.**
`scope:suppliers:write · risk:medium · idempotent · dry-run · reversible`

Creates one draft payment order per payable supplier invoice, from one of the company's own bank accounts: the remaining amount, the due date (the banking day before it when it falls on a weekend or holiday, or today when that has passed) unless execution_date is given, the supplier's bankgiro, plusgiro or bank account, and as reference the OCR, else the invoice's payment reference as written, else the invoice number. Nothing reaches the bank: a draft is approved by a person (POST /payment-orders/approve) and then signed with BankID on the Betalningar page in Accounted. The database decides each order's payee check (known, new, changed) from the supplier card, the invoice and payments a person already approved; new and changed accounts need that person's confirmation at approval. Invoices that cannot be paid are skipped with a reason; the request fails only when nothing is payable. Dry-runnable: ?dry_run=true answers the lines without creating anything; each line carries document: what the invoice document states (document_id, the account and the OCR read off it, its total and due date) and checks (same, differs or missing) for the account and the reference against what would be paid; and looks_paid: the open bank transactions the invoice looks paid by already (transaction_id, date, text), empty when there are none. With skattekonto instead of supplier_invoice_ids it creates one draft payment in to the skattekonto: Skatteverket's bankgiro 5050-1055 with the company's OCR number (set by Accounted, never typed). skattekonto.source names what it pays: next_charge (default: a skattekonto that has stood below zero for three banking days, else what it lacks for its next charge, less payments on their way), vat_declaration (ruta 49 of the momsdeklaration as filed, due on its deadline), agi (avdragen skatt + arbetsgivaravgifter of the arbetsgivardeklaration, due the 12th, 17th in January and August) or due_date (everything declared due on skattekonto.due_date as one payment, its parts in skattekonto.combined); skattekonto.amount pays another amount instead. The day defaults to the banking day before the due date, and for a skattekonto below zero to the earliest day the bank takes. The synced saldo comes back as information and is never netted. Nothing is booked when the order is made or paid: the bank row to Skatteverket is booked like any other, against the skattekonto account (1630).

**Use when:** The user wants to pay approved supplier invoices from their bank account in Accounted instead of a payment file, or to pay the moms or the arbetsgivardeklaration (or any amount) in to the skattekonto after filing. Call with the invoices or skattekonto and the account; then hand the person the Betalningar link (GET /payment-orders/signing-link).
**Do not use for:** A payment file (POST /supplier-payment-batches), marking an invoice paid (mark-paid), or signing: no API or MCP door signs.

**Pitfalls:**
- PAYMENTS_UNAVAILABLE: bank payments are not switched on for the company (no provider, or a sandbox company). Check GET /payment-orders/availability first.
- PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE: the account needs a Swedish IBAN in SEK, enabled, at a bank the provider reaches; details.reason says which.
- PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED: a company's ordinary account at Nordea pays no bankgiro or plusgiro number (nor the skattekonto); call again with details.suggested_cash_account_id, its PlusGiro account, or tell the person to connect one when it is null. Among several invoices such a one is skipped (plusgiro_account_required) and the rest are prepared.
- PAYMENT_DATE_TOO_FAR_AHEAD: execution_date, or the day before the skattekonto due date, is more than twelve months ahead, which the bank refuses; details.latest_execution_date is the last day it takes. Nothing is created and the day is never moved: prepare that payment when its day is nearer. An invoice whose own due date is that far ahead is skipped (payment_date_too_far_ahead).
- PAYMENT_ORDERS_INELIGIBLE: no invoice in the selection is payable; details.skipped names each reason.
- An invoice already in an open bank payment or an active betalfil is skipped (already_in_payment, in_payment_file), never paid twice.
- looks_paid on a dry run line names the open bank transactions of exactly the amount, dated on or after the invoice date and matched to no invoice (at most three): the invoice may have been paid outside Accounted already. Tell the person their dates and texts before they sign. When one is the payment, match it to the invoice (POST /transactions/{id}/match-supplier-invoice) instead of paying again. A warning: the payment can be made all the same.
- use_stated_payee_for pays the account the invoice states instead of the supplier card for the listed invoices; the database then marks the order's payee changed and a person confirms it at approval.
- SEK invoices; another currency only where availability says cross_border (paid abroad from the SEK account under the bank's exchange quote, one payment per BankID); at most 100 invoices per call; execution_date may not be in the past.
- Send supplier_invoice_ids or skattekonto, never both.
- One open payment to Skatteverket per execution_date: an unsigned one takes the amount as an addition (skattekonto.merged_into); a signed one refuses SKATTEKONTO_PAYMENT_ALREADY_IN_PAYMENT, pick another day. VAT and AGI due the same day: source due_date. Paying one alone warns same_due_date_parts.
- source due_date never nets: a declaration asking for nothing (a refund in ruta 49, already paid) is left out and listed in skattekonto.combined.excluded.
- SKATTEKONTO_PAYMENT_NOTHING_DUE: the declaration asks for no payment (details.reason refund, zero, already_paid, period_not_ended; for due_date also no_declaration, nothing_payable) or nothing is due on the skattekonto; skattekonto.amount pays in anyway.
- skattekonto.warnings not_filed: the declaration is not on record as filed; possible_duplicate: a bank payment to the skattekonto of the same amount was made since the period (for an amount without a source, since the month before), one warning per payment: executed or signed (pays_declaration true), or waiting for a person to approve or sign it (pays_declaration false), with its status and requested_execution_date. Tell the person before they sign: one not signed is signed or cancelled on the Betalningar page instead of paying again. When a possible_duplicate has the payment_order_id of merged_into, this amount was added to a payment that already held the same amount, so it now holds it twice: tell the person, who cancels it there unless both are meant. An addition of another amount (moms and AGI due the same day) is no duplicate.
- skattekonto.looks_paid (looks_paid on a dry run): the tax may have been paid in the online bank already. Nothing is refused: ask the person before they sign.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  supplier_invoice_ids?: string[],
  skattekonto?: {
    source?: "next_charge" | "vat_declaration" | "agi" | "due_date",
    period_type?: "monthly" | "quarterly" | "yearly",
    year?: number,
    period?: number,
    month?: number,
    fiscal_period_id?: string,
    due_date?: string,
    amount?: number
  },
  cash_account_id: string,
  execution_date?: string,
  use_stated_payee_for?: string[]
}
```

Example request:
```json
{
  "supplier_invoice_ids": [
    "9e2f…"
  ],
  "cash_account_id": "41b0…"
}
```

Response `200`:
```ts
{
  data: {
    payment_orders: { payment_order_id: string, handle?: string, supplier_invoice_id: string | null, payment_order_batch_id: string | null, status: "draft" | "approved" | "submitted" | "awaiting_signature" | "awaiting_second_signer" | "accepted" | "executed" | "rejected" | "cancelled" | "failed", amount: number, currency: string, requested_execution_date: string, cash_account_id: string, payee: { type: "bankgiro" | "plusgiro" | "bank_account" | "iban", label: string, name: string, source: "invoice" | "supplier" | "skatteverket" | "employee" | "manual", check: "unchecked" | "known" | "new" | "changed" }, reference: { type: "ocr" | "message", value: string }, end_to_end_id: string, provider_status: string | null, provider_error_code: string | null, outcome_unknown: boolean, bank_confirming: boolean, approved_at: string | null, submitted_at: string | null, signed_at: string | null, executed_at: string | null, cancelled_at: string | null, cancelled_by: "person" | "at_bank" | "accounted" | null, last_signing_failure: { code: string, at: string } | null, matched_at: string | null, created_at: string, updated_at: string, supplier_invoice: { supplier_invoice_number: string | null, due_date: string | null, supplier_name: string | null } | null }[],
    skipped: { supplier_invoice_id: string, reason: "not_payable" | "nothing_remaining" | "credit_note" | "foreign_currency" | "payee_missing" | "payee_invalid" | "reference_missing" | "attest_required" | "payment_already_booked" | "payee_unconfirmed" | "payee_rejected" | "not_found" | "in_bank_payment" | "in_payment_file" | "already_in_payment" | "at_payment_provider" | "auto_debit" | "payee_abroad_incomplete" | "abroad_over_reporting_limit" | "abroad_rate_missing" | "plusgiro_account_required" | "payment_date_too_far_ahead" }[],
    warnings: { supplier_invoice_id: string, code: "unattested" | "ocr_invalid" | "payee_changed" | "payee_new" | "date_moved", alternative_payee?: string | null, from?: string, to?: string }[],
    skattekonto?: { source: { kind: "vat_declaration" | "agi", tax_period: string, declared: number, due_date: string | null, filed: boolean, paid_at: string | null } | null, combined?: { due_date: string, total: number, components: { source: "vat_declaration" | "agi", period: string, amount: number }[], excluded: { source: "vat_declaration" | "agi", period: string, declared: number, reason: "refund" | "zero" | "already_paid" | "period_not_ended" }[] } | null, balance: { saldo: number, fetched_at: string | null } | null, warnings: { code: "late" | "date_moved" | "not_filed" | "possible_duplicate" | "same_due_date_parts", due?: string, from?: string, to?: string, payment_order_id?: string, executed_at?: string | null, status?: string, requested_execution_date?: string, pays_declaration?: boolean, source?: "vat_declaration" | "agi", period?: string, parts?: { source: "vat_declaration" | "agi", period: string, amount: number }[], total?: number, replaces_draft?: boolean, suggested_source?: { source: "due_date", due_date: string } }[], looks_paid?: { amount: number, signs: { code: "same_ocr_bank_row", date: string }[] }[], replaced_draft_ids: string[], merged_into?: { payment_order_id: string, status: string, amount: number, total: number } } | null,
    next: { approve: string, sign_in_app: string }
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
    "payment_orders": [
      {
        "payment_order_id": "7c2e…",
        "supplier_invoice_id": "9e2f…",
        "payment_order_batch_id": null,
        "status": "draft",
        "amount": 737.5,
        "currency": "SEK",
        "requested_execution_date": "2026-10-20",
        "cash_account_id": "41b0…",
        "payee": {
          "type": "bankgiro",
          "label": "BG 5050-1055",
          "name": "Derome Bygg AB",
          "source": "supplier",
          "check": "known"
        },
        "reference": {
          "type": "ocr",
          "value": "4400112233"
        },
        "end_to_end_id": "ACC7C2E1A2F3B4C5",
        "provider_status": null,
        "provider_error_code": null,
        "outcome_unknown": false,
        "bank_confirming": false,
        "approved_at": null,
        "submitted_at": null,
        "signed_at": null,
        "executed_at": null,
        "cancelled_at": null,
        "cancelled_by": null,
        "last_signing_failure": null,
        "matched_at": null,
        "created_at": "2026-10-10T09:00:00Z",
        "updated_at": "2026-10-10T09:00:00Z",
        "supplier_invoice": null
      }
    ],
    "skipped": [],
    "warnings": [],
    "skattekonto": null,
    "next": {
      "approve": "/api/v1/companies/{companyId}/payment-orders/approve",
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

### `GET /api/v1/companies/{companyId}/payment-orders/{id}`

**Read one bank payment order.**
`scope:suppliers:read · risk:low · idempotent`

Returns the order with its payee (as the order carries it, with its check), reference, status, the bank's own status and error code, its timestamps, who cancelled it (cancelled_by), how its latest BankID ended unsigned (last_signing_failure) and the supplier invoice it pays.

**Use when:** Checking where one payment stands.
**Do not use for:** Several orders at once (GET /payment-orders).

**Pitfalls:**
- An order of another company answers 404, like one that does not exist.
- provider_status CANC does not say who cancelled: a cancel made in Accounted ends there too. Read cancelled_by.
- cancelled_by at_bank does not say whether the bank or someone in the online bank cancelled it: ask before paying it again.
- Who a payment to an employee goes to (payee.source employee: a salary or an utlägg) takes payroll:read: without it payee.name is "Anställd" and payee.label is "****".

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    payment_order_id: string,
    handle?: string,
    supplier_invoice_id: string | null,
    payment_order_batch_id: string | null,
    status: "draft" | "approved" | "submitted" | "awaiting_signature" | "awaiting_second_signer" | "accepted" | "executed" | "rejected" | "cancelled" | "failed",
    amount: number,
    currency: string,
    requested_execution_date: string,
    cash_account_id: string,
    payee: { type: "bankgiro" | "plusgiro" | "bank_account" | "iban", label: string, name: string, source: "invoice" | "supplier" | "skatteverket" | "employee" | "manual", check: "unchecked" | "known" | "new" | "changed" },
    reference: { type: "ocr" | "message", value: string },
    end_to_end_id: string,
    provider_status: string | null,
    provider_error_code: string | null,
    outcome_unknown: boolean,
    bank_confirming: boolean,
    approved_at: string | null,
    submitted_at: string | null,
    signed_at: string | null,
    executed_at: string | null,
    cancelled_at: string | null,
    cancelled_by: "person" | "at_bank" | "accounted" | null,
    last_signing_failure: { code: string, at: string } | null,
    matched_at: string | null,
    created_at: string,
    updated_at: string,
    supplier_invoice: { supplier_invoice_number: string | null, due_date: string | null, supplier_name: string | null } | null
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
    "payment_order_id": "7c2e…",
    "supplier_invoice_id": "9e2f…",
    "payment_order_batch_id": null,
    "status": "draft",
    "amount": 737.5,
    "currency": "SEK",
    "requested_execution_date": "2026-10-20",
    "cash_account_id": "41b0…",
    "payee": {
      "type": "bankgiro",
      "label": "BG 5050-1055",
      "name": "Derome Bygg AB",
      "source": "supplier",
      "check": "known"
    },
    "reference": {
      "type": "ocr",
      "value": "4400112233"
    },
    "end_to_end_id": "ACC7C2E1A2F3B4C5",
    "provider_status": null,
    "provider_error_code": null,
    "outcome_unknown": false,
    "bank_confirming": false,
    "approved_at": null,
    "submitted_at": null,
    "signed_at": null,
    "executed_at": null,
    "cancelled_at": null,
    "cancelled_by": null,
    "last_signing_failure": null,
    "matched_at": null,
    "created_at": "2026-10-10T09:00:00Z",
    "updated_at": "2026-10-10T09:00:00Z",
    "supplier_invoice": {
      "supplier_invoice_number": "CD3014794407",
      "due_date": "2026-10-20",
      "supplier_name": "Derome Bygg AB"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/payment-orders/{id}/cancel`

**Cancel a bank payment order.**
`scope:suppliers:write · risk:medium · idempotent · dry-run`

Before the bank has the payment (draft, approved) the order is cancelled in Accounted. After that the bank is asked, and the order is cancelled only when the bank confirms the cancel, in its answer or in a status read of the payment right after (an order the bank reports rejected then closes as rejected); any other bank answer leaves the payment where it is and is reported as an error code. An executed payment cannot be cancelled. An order whose bank outcome is unknown is not cancelled here: a person resolves it in Accounted after checking the online bank. Dry-runnable.

**Use when:** A prepared or approved payment should not be made, or a payment the bank holds must be stopped before execution.
**Do not use for:** Un-paying an invoice, or an executed payment (ask the bank to recall it).

**Pitfalls:**
- PAYMENT_CANCEL_NEEDS_SIGNING: the bank wants the cancel signed; cancel it in the online bank.
- PAYMENT_CANCEL_TOO_LATE: executed, or past the bank's cut-off.
- PAYMENT_CANCEL_UNSIGNED_REFUSED: the bank holds the payment unsigned and refused the cancel; nothing is paid unless someone signs it. Retry in 30 minutes; with details.releasable true a person releases it in Accounted (Betalningar).
- PAYMENT_CANCEL_PENDING_UNSIGNED: the bank has not confirmed the cancel of a payment it reports unsigned; nothing is paid unless someone signs it. The status sync (every 15 minutes) applies the bank's cancel; read the order again after it, and cancel again if it is still open. Do not prepare a new payment of the invoice meanwhile.
- PAYMENT_CANCEL_NOT_CONFIRMED: the bank did not confirm; check the payment in the online bank. The order is unchanged.
- PAYMENT_CANCEL_NOT_FOUND_AT_BANK: the bank does not find the payment, which does not show that it is stopped: a signed one may already be paid or be paid later. The order is unchanged. Do not prepare a new payment; a person checks upcoming and completed payments in the online bank, and the cancel is called again later with a new Idempotency-Key.
- PAYMENT_CANCEL_CONFIRMATION_REQUIRED: the bank may hold the payment but its answer was lost; a person resolves the order in Accounted.
- PAYMENT_ORDER_CREATE_IN_PROGRESS: the payment is on its way to the bank right now; wait a few minutes.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { payment_order_id: string, cancelled: boolean, status: string },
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
    "payment_order_id": "7c2e…",
    "cancelled": true,
    "status": "cancelled"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/payment-orders/approve`

**Approve (attest) draft bank payments so they can be signed.**
`scope:suppliers:write · risk:high · idempotent · dry-run · reversible`

Moves draft orders to approved: the attestation that these invoices are to be paid, from this account, to these payees. An order to an account that is new for the supplier or differs from the supplier card (payee.check new or changed) needs its invoice named in confirmed_payee_invoice_ids: one confirmation per invoice, never one flag for a whole selection. Only a person confirms an account. With an agent connection's token (the OAuth token of an MCP connection, which this API also takes) the approval follows accounted_approve_payment_orders: it approves payments to an account paid before (payee.check known, as a payment in to the skattekonto always is) and nothing else. A payment to a new or changed account, or to an employee account no salary was paid to yet (payee.check unchecked), is refused, and a request that names confirmed_payee_invoice_ids is refused before any payment is read or changed. Nothing reaches the bank: signing with BankID happens on the Betalningar page, by a person. All or nothing: a draft that changed meanwhile fails the request. Undo with POST /payment-orders/unapprove. Accounted records the key's user as the approver. When the call relays an approval made in your own system (a client who attested in your portal), name that person in approval_note: it is kept in each payment's history and shown on the Betalningar page.

**Use when:** The person behind the API key has checked the drafts and attests them, or the key relays an approval a person made in your own system (name them in approval_note), before signing in Accounted.
**Do not use for:** Signing (only a person signs, in Accounted) or preparing (POST /payment-orders).

**Pitfalls:**
- PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED, with a key a person created: details.orders lists the payments whose account must be confirmed (id, supplier_invoice_id, payee_check new or changed). Resend with their supplier_invoice_id in confirmed_payee_invoice_ids after a person has checked the account; a payment without an invoice (a manual payment) is approved by a person on Betalningar.
- PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED, with an agent connection's token (an OAuth token, as an MCP client holds), answers as accounted_approve_payment_orders does: details.orders (payment_order_id, supplier_invoice_id, payee_check) lists the payments to an account no person has confirmed (new, changed or unchecked), details.accounts (payee_account, payee_name, payee_source, payment_order_ids) groups them by account, an employee's as "****" and "Anställd" to a key without payroll:read, and details.approve_in_app is the Betalningar page with them. Stage accounted_request_payment_approval once per account (a person approves with their own BankID through its link, or under Att göra) or have a person approve them on Betalningar, and approve the rest here without them.
- PAYMENT_ORDERS_PAYEE_CONFIRMATION_NEEDS_PERSON (403): the token is an agent connection's and the request named confirmed_payee_invoice_ids. Only a person confirms an account: send the approval without them, as above. A key a person created, and a service account's key, approve and confirm as before.
- PAYMENT_ORDERS_WRONG_STATUS: an order is no longer a draft (details.orders); reload and select again.
- SKATTEKONTO_PAYMENT_DAY_TAKEN: a skattekonto draft whose day passed would move onto a day that already has an open skattekonto payment; cancel it and prepare it again (the amount is added to that day's payment).
- Over MCP, accounted_approve_payment_orders stages the same approval for orders to an account paid before (payee.check known) or in to the skattekonto; it never confirms an account. accounted_request_payment_approval stages the approval of the others, one account per proposal, which only a person gives, with their own BankID or in Accounted.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ payment_order_ids: string[], confirmed_payee_invoice_ids?: string[], approval_note?: string }
```

Example request:
```json
{
  "payment_order_ids": [
    "7c2e…"
  ],
  "approval_note": "Approved in our client portal by Anna Berg"
}
```

Response `200`:
```ts
{
  data: { approved_payment_order_ids: string[], sign_in_app: string },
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
    "approved_payment_order_ids": [
      "7c2e…"
    ],
    "sign_in_app": "https://app.accounted.se/payments"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/payment-orders/availability`

**Whether the company can pay through its bank from Accounted, and from which accounts.**
`scope:suppliers:read · risk:low · idempotent`

Answers available (a payment provider serves this installation, the company is on a paid plan and it is not a sandbox), why not when it is false (reason: no_provider, not_in_pilot, subscription, sandbox), the provider, and the company's bank accounts with payable true or a reason (account_disabled, not_sek, iban_missing, bank_unknown, bank_not_supported: the payment provider does not pay from this bank, Svea Bank, Ålandsbanken and Northmill today). signer_known says whether the calling person has a BankID login on file, so signing needs no typed personnummer. IBANs are masked.

**Use when:** Before preparing a bank payment: pick a payable cash_account_id, with pays_giro true for a bankgiro or plusgiro number and the skattekonto.
**Do not use for:** Payment files, which need no provider (GET /supplier-payment-batches/preview).

**Pitfalls:**
- available false means POST /payment-orders answers PAYMENTS_UNAVAILABLE; pay with a payment file instead.
- reason subscription: bank payments are part of the paid plan; the company upgrades under Inställningar, Abonnemang.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    available: boolean,
    reason: "no_provider" | "not_in_pilot" | "subscription" | "sandbox" | null,
    provider: string | null,
    accounts: { cash_account_id: string, name: string | null, ledger_account: string, iban: string | null, bank_name: string | null, payable: boolean, reason: "account_disabled" | "not_sek" | "iban_missing" | "bank_unknown" | "bank_not_supported" | null, pays_giro: boolean }[],
    signer_known: boolean,
    cross_border: boolean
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
    "available": true,
    "reason": null,
    "provider": "open_payments",
    "accounts": [
      {
        "cash_account_id": "41b0…",
        "name": "Företagskonto",
        "ledger_account": "1930",
        "iban": "SE35 **** 0003",
        "bank_name": "Swedbank",
        "payable": true,
        "reason": null,
        "pays_giro": true
      }
    ],
    "signer_known": true,
    "cross_border": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/payment-orders/signing-link`

**The Betalningar page link where a person approves and signs bank payments, with what is waiting there.**
`scope:suppliers:read · risk:low · idempotent`

Answers the URL of the Betalningar page in Accounted (optionally with orders preselected), how many orders wait for approval, how many wait for a BankID signing, how many the bank holds, how many have an unknown bank outcome, and the company's verification at the provider when it answers. Approval and signing are a person's acts in Accounted; no door here does them.

**Use when:** After preparing payments, to hand the person the place where they sign; or to report what is waiting.
**Do not use for:** The orders themselves (GET /payment-orders).

**Pitfalls:**
- verification is null when the provider did not answer in time; it is informational here.
- verification.state says what to do: not_started, link_expired, expiring or expired call for POST /payment-orders/verification/start.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `payment_order_ids` | query | `string` | no | Comma-separated payment_order_id values to preselect on the page; omit for the page as it stands. |

Response `200`:
```ts
{
  data: {
    url: string,
    awaiting_approval: number,
    awaiting_signature: number,
    at_bank: number,
    outcome_unknown: number,
    verification: { status: "valid" | "invalid" | "unknown", valid_until: string | null, state: "not_started" | "form_open" | "awaiting_signatory" | "link_expired" | "valid" | "expiring" | "expired", link_expires_at: string | null } | null,
    note: string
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
    "url": "https://app.accounted.se/payments?orders=7c2e…",
    "awaiting_approval": 1,
    "awaiting_signature": 0,
    "at_bank": 0,
    "outcome_unknown": 0,
    "verification": {
      "status": "valid",
      "valid_until": "2027-10-03",
      "state": "valid",
      "link_expires_at": null
    },
    "note": "Approval and BankID signing happen in Accounted, by a person: open the url. No API or MCP door signs a payment."
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/payment-orders/unapprove`

**Take approved bank payments back to draft.**
`scope:suppliers:write · risk:low · idempotent · dry-run · reversible`

Moves approved orders back to draft so they can be edited or cancelled before signing. Only orders the bank does not have yet (status approved) can go back, and one that is a draft already stays one; anything submitted is cancelled instead (POST /payment-orders/{id}/cancel). All or nothing.

**Use when:** An attested payment should not be signed as it stands.
**Do not use for:** Stopping a payment the bank has (cancel) or removing a draft (cancel).

**Pitfalls:**
- PAYMENT_ORDERS_WRONG_STATUS: an order is neither approved nor a draft (details.unapproved lists what did move).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ payment_order_ids: string[] }
```

Example request:
```json
{
  "payment_order_ids": [
    "7c2e…"
  ]
}
```

Response `200`:
```ts
{
  data: { unapproved_payment_order_ids: string[] },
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
    "unapproved_payment_order_ids": [
      "7c2e…"
    ]
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/payment-orders/usage`

**Bank payments sent and accounts used in a month, against the monthly cap.**
`scope:suppliers:read · risk:low · idempotent`

Counts the payments that reached the provider (an order with a provider payment id) and the accounts they left from, in one month in Stockholm time, against what the company may send per month. A payment counts in the month its signing sent it to the provider, not the month it was drafted. included_payments is what the month includes (10 unless raised for the company) and cap_payments the hard stop: the same number, or a higher safety ceiling once billed_above_included is true and payments above what is included cost unit_price_ore each, billed in arrears. extra_offered says that charge is on offer: a person opens it under Settings → Sources → Bank payments (Fler betalningar), at the price stated there; an agent cannot. byra_name is there when a byrå pays for the company, and then only the byrå's own people open it. subscription_required says it would be, but the company has no subscription of its own (a trial or a free period) and stops at what is included until a person starts one under Settings → Company → Subscription. subscription_starting says the company has one, started during the trial, and stops at what is included until its first charge at the end of the trial; nothing is to be started. remaining_payments is what the month still takes, and a BankID signing that would pass the cap is refused with BANK_PAYMENTS_ALLOWANCE_EXCEEDED. payments_waiting counts payments approved and waiting for a signature (any month): new payments fit in remaining_payments minus payments_waiting. Accounts are counted, not capped. Payment files are not counted. The month defaults to the current one.

**Use when:** Before a batch of bank payments, to see how many the month still takes.
**Do not use for:** Payment files (pain.001): they are not bank payments and are neither counted nor capped.

**Pitfalls:**
- A person opens more under Settings, Sources, Bank payments; no API raises the cap or opens the charge.
- extra_payments counts payments above what is included: billed when billed_above_included, otherwise non-zero only when two signings raced past the cap or the cap was lowered mid-month. The counter is read from the orders, never edited.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `period` | query | `string` | no | YYYY-MM in Stockholm time. Default: the current month. |

Response `200`:
```ts
{
  data: {
    period: string,
    payments_sent: number,
    accounts_used: number,
    included_payments: number,
    included_accounts: number,
    cap_payments: number,
    extra_offered: boolean,
    billed_above_included: boolean,
    subscription_required: boolean,
    subscription_starting: boolean,
    byra_name?: string,
    unit_price_ore: number,
    remaining_payments: number,
    payments_waiting: number,
    extra_payments: number,
    extra_accounts: number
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
    "period": "2026-10",
    "payments_sent": 4,
    "accounts_used": 1,
    "included_payments": 10,
    "included_accounts": 2,
    "cap_payments": 10,
    "extra_offered": false,
    "billed_above_included": false,
    "subscription_required": false,
    "subscription_starting": false,
    "unit_price_ore": 200,
    "remaining_payments": 6,
    "payments_waiting": 0,
    "extra_payments": 0,
    "extra_accounts": 0
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/payment-orders/verification`

**The company's verification (know your customer) at the payment provider, and where it stands.**
`scope:suppliers:read · risk:low · idempotent`

Answers whether the provider has verified the company (status, valid_until) and the derived state: not_started, form_open, awaiting_signatory, link_expired, valid, expiring (within 30 days of valid_until), expired. Payments are refused until the status is valid. The stored answer is used when it is under six hours old; the provider is asked again when it is older or a form is out. A missing, expired or expiring verification is started or renewed with POST /payment-orders/verification/start, which answers a form link (valid 24 h) a signatory fills in and signs.

**Use when:** Bank payments are available but signing is refused for the company, before the first payment, or to see whether a renewal is due.
**Do not use for:** Whether payments are switched on at all (GET /payment-orders/availability).

**Pitfalls:**
- PAYMENT_PROVIDER_UNAVAILABLE is transient: the provider did not answer and nothing was on file; try again shortly.
- state link_expired: the 24-hour form link ran out unsigned; start again rather than re-sending the old link.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    status: "valid" | "invalid" | "unknown",
    valid_until: string | null,
    state: "not_started" | "form_open" | "awaiting_signatory" | "link_expired" | "valid" | "expiring" | "expired",
    link_expires_at: string | null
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
    "status": "valid",
    "valid_until": "2027-10-03",
    "state": "valid",
    "link_expires_at": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/payment-orders/verification/start`

**Start or renew the company's verification at the payment provider and get the form link.**
`scope:suppliers:write · risk:low · dry-run · reversible`

Creates a verification form at the provider and answers its link, which a person fills in and a signatory of the company signs with BankID. The link is valid 24 hours (expires_at); starting again makes a new form and a new link. The state is then form_open, or awaiting_signatory with handoff true (the link goes to a firmatecknare rather than the caller). The provider approves afterwards; read the result with GET /payment-orders/verification. Changes nothing in the books.

**Use when:** GET /payment-orders/verification answers a state of not_started, link_expired, expiring or expired.
**Do not use for:** Checking the status (GET /payment-orders/verification).

**Pitfalls:**
- The link is for a person who may sign for the company; it is not an API. Hand it over once and do not store it.
- A non-signatory can fill the form in and share it with a signatory to sign; pass handoff true when the link is for the signatory.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ handoff?: boolean }
```

Example request:
```json
{
  "handoff": true
}
```

Response `200`:
```ts
{
  data: {
    url: string,
    expires_at: string,
    state: "not_started" | "form_open" | "awaiting_signatory" | "link_expired" | "valid" | "expiring" | "expired"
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
    "url": "https://kyc.openbankingplatform.com/…",
    "expires_at": "2026-10-14T09:00:00.000Z",
    "state": "awaiting_signatory"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/payments/creditor-lookup`

**The name Bankgirot has registered for a bankgiro or plusgiro number, and whether an OCR passes its check.**
`scope:suppliers:read · risk:low · idempotent`

Asks Bankgirot (through the payment provider's premium Bankgiro Lookup) which name is registered for a bankgiro or plusgiro number before money goes there: the check against invoice fraud and typos. With the payment's OCR, ocr_valid says whether the creditor accepts it. Enabled only when the installation has switched the lookups on (OPENPAYMENTS_BANKGIRO_LOOKUP); otherwise enabled is false and nothing is asked. Advice, never a gate: a refusal is a typed reason, and the payment may still be prepared.

**Use when:** Before paying a supplier for the first time, when an invoice states another account than the supplier card, or when a new supplier card carries a giro: compare creditor_name with the supplier name.
**Do not use for:** The company's own giro numbers (GET /payments/giro-numbers). Bank accounts (clearing + account) or IBANs: Bankgirot does not register them.

**Pitfalls:**
- Every enabled call may cost a premium fee at the provider; answers are cached for ten minutes per company and question.
- A name that differs from the supplier card is a reason for a person to check with the supplier, not proof of fraud: companies register trade names.
- reason not_found means Bankgirot knows no such number: check the digits before paying.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `giro` | query | `string` | yes | The bankgiro or plusgiro number, as typed or stored (digits, spaces and dashes). |
| `type` | query | `"bankgiro" \| "plusgiro"` | yes | Which kind of giro number `giro` is. |
| `ocr` | query | `string` | no | The payment's OCR reference, when it has one: the creditor's OCR check runs on it and ocr_valid answers. |
| `invoice_ref` | query | `string` | no | The payment's free reference, sent as a message, when it has no OCR. Ignored when ocr is given. |

Response `200`:
```ts
{
  data: {
    enabled: boolean,
    available: boolean,
    reason: "premium_not_enabled" | "provider_refused" | "not_found" | "invalid_number" | "org_number_missing" | null,
    creditor_name: string | null,
    ocr_valid: boolean | null,
    warnings: { code: string, text: string | null }[]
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
    "enabled": true,
    "available": true,
    "reason": null,
    "creditor_name": "Derome Bygg AB",
    "ocr_valid": true,
    "warnings": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/payments/giro-numbers`

**The bankgiro and plusgiro numbers Bankgirot has registered to the company's own organisationsnummer.**
`scope:companies:read · risk:low · idempotent`

Asks Bankgirot (through the payment provider's premium Bankgiro Lookup) which giro numbers are registered to the company, so the invoice payee (the bankgiro printed on the company's invoices) can be picked from the registry instead of typed. Enabled only when the installation has switched the lookups on (OPENPAYMENTS_BANKGIRO_LOOKUP); otherwise enabled is false and nothing is asked.

**Use when:** Setting up or checking the bankgiro the company prints on its invoices (cash account payee details).
**Do not use for:** A supplier's giro (GET /payments/creditor-lookup). Reading the payee details already saved (GET /cash-accounts).

**Pitfalls:**
- Every enabled call may cost a premium fee at the provider; the answer is cached for ten minutes per company.
- An empty list with available true means Bankgirot has no giro registered to this organisationsnummer.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    enabled: boolean,
    available: boolean,
    reason: "premium_not_enabled" | "provider_refused" | "not_found" | "invalid_number" | "org_number_missing" | null,
    giro_numbers: { number: string, type: "bankgiro" | "plusgiro", name: string | null }[]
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
    "enabled": true,
    "available": true,
    "reason": null,
    "giro_numbers": [
      {
        "number": "5050-1055",
        "type": "bankgiro",
        "name": "Derome Bygg AB"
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

### `POST /api/v1/companies/{companyId}/payments/signing-links`

**Ask someone without an Accounted login to sign approved bank payments with BankID: a signing link.**
`scope:suppliers:write · risk:medium · idempotent · dry-run`

Creates a link, valid 72 hours, to a page at /betala/<token> where the company's firmatecknare sees the basket (payee, amount, date and reference per payment, the account paying, who asked, the note) and signs it with BankID at their bank, without logging in to Accounted. The orders must be approved, from one account and in one currency; if any of them leaves approved before the signing (cancelled, signed or un-approved elsewhere) the page says so and signs nothing. The link can instead ask for the second signature: every order of one signing the bank holds for another signatory (awaiting_second_signer) at a bank that takes that signature through the API (SEB); the page signs as that signatory. The link is consumed when the signing finalises. With recipient_email it is mailed (template payment_signing_request); the url is answered either way. Owners and admins, or the person who prepared every order. Dry-runnable: ?dry_run=true answers the basket and mints nothing.

**Use when:** A byrå or an agent prepared supplier payments and a person approved them, but the client's firmatecknare signs at the bank.
**Do not use for:** Signing in person (the Betalningar page), approving drafts (POST /payment-orders/approve) or payment files.

**Pitfalls:**
- The url carries the credential: hand it to the signer only, once, and do not store it.
- PAYMENT_ORDERS_WRONG_STATUS: an order is not approved (details.orders); approve it first. For the second signature, name every order of the signing that waits (details.missing), and ask again later while the bank has not answered about one of them (details.bank_confirming).
- PAYMENT_SECOND_SIGNATURE_IN_ONLINE_BANK: the bank takes the second signature in its online bank; nothing to sign on a page.
- PAYMENT_SIGNING_LINK_ALREADY_OPEN: another open link covers an order (details.signing_link_ids); cancel it first (POST /payments/signing-links/{id}/cancel).
- PAYMENT_ORDERS_MIXED_ACCOUNTS / PAYMENT_ORDERS_MIXED_CURRENCY: one link is one signing, from one account in one currency.
- PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED: the payments in details.payment_order_ids leave from an account Nordea takes no bankgiro or plusgiro payment from; cancel them and prepare them again from details.suggested_cash_account_id.
- PAYMENT_DATE_TOO_FAR_AHEAD: the payments in details.payment_order_ids are to be paid more than twelve months ahead, which the bank refuses. They stay approved; make the link when their day is nearer.
- INSUFFICIENT_SCOPE: the payments in details.payment_order_ids go to employees, and the page shows who is paid and how much, so a link over them takes payroll:read as well. Make the link without them, or let a person make it in Accounted.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ payment_order_ids: string[], recipient_email?: string | null, note?: string | null }
```

Example request:
```json
{
  "payment_order_ids": [
    "7c2e…"
  ],
  "recipient_email": "anna@example.se",
  "note": "Leverantörsbetalningar för oktober."
}
```

Response `200`:
```ts
{
  data: {
    signing_link_id: string,
    url: string,
    expires_at: string,
    email_sent: boolean,
    order_count: number,
    total_amount: number,
    currency: string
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
    "signing_link_id": "5d1a…",
    "url": "https://app.accounted.se/betala/…",
    "expires_at": "2026-10-17T09:00:00.000Z",
    "email_sent": true,
    "order_count": 1,
    "total_amount": 737.5,
    "currency": "SEK"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/payments/signing-links/{id}/cancel`

**Cancel an open payment signing link: it stops working, and its payments can go in a new link.**
`scope:suppliers:write · risk:low · idempotent · dry-run`

The link opens nothing any more. The payments are not touched: approved ones stay approved, to be signed in Accounted or put in a new link (POST /payments/signing-links). The person who made the link, an owner or an admin. Cancelling twice answers the same. Dry-runnable: ?dry_run=true answers what the link covers and its state, and cancels nothing.

**Use when:** The signer lost the mail with the link or it went to the wrong address, and a new link must be made for the same payments.
**Do not use for:** Stopping a payment (POST /payment-orders/{id}/cancel).

**Pitfalls:**
- The id is signing_link_id from the answer that made the link, or details.signing_link_ids of PAYMENT_SIGNING_LINK_ALREADY_OPEN.
- PAYMENT_SIGNING_LINK_NOT_OPEN: the payments were already signed through the link.
- cancelled does not mean unsigned: when the signer approved in the BankID app and never came back to the page, the link is still open and is cancelled like any other. Read the payments (GET /payment-orders/{id}) before paying one another way.
- The link belongs to the person who made it. When an agent asked for it, that is whoever approved the proposal.
- A BankID signing already started from the link is not stopped at the bank. state in_signing on a dry run says that one was: a new link for its payments is then refused with PAYMENT_ORDERS_WRONG_STATUS until they are approved again. When the bank never says how the signing ended, they are signed again or cancelled in Accounted; the link, if kept, can resume the signing.
- A link for the second signature says second_signature, whether or not a BankID was started. Its payments can go in a new link either way.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { signing_link_id: string, cancelled: true },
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
    "signing_link_id": "5d1a…",
    "cancelled": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/supplier-invoices`

**List supplier invoices for a company.**
`scope:suppliers:read · risk:low · idempotent`

Cursor-paginated supplier-invoice list ordered by created_at DESC, id ASC (newest-registered first; the `invoice_date` column is the seller's invoice date and is filterable via ?date_from / ?date_to but is not the sort key). Filters: status, supplier_id, currency, date_from / date_to (filter by invoice_date).

**Use when:** You need to enumerate registered supplier invoices for an AP dashboard, a payment run, or a leverantörsreskontra reconciliation.
**Do not use for:** Fetching a single supplier invoice: use GET /supplier-invoices/{id}. Listing customer invoices (different resource).

**Pitfalls:**
- ?updated_since returns supplier invoices whose own row changed: attest, payment, crediting and header edits move updated_at. Four things do not: the reported status turning overdue as the due date passes (compare due_date yourself), supplier_name (follow the supplier list's own ?updated_since), open_payment, which is read from the bank payment and payment file records, and an unbooked supplier invoice deleted with DELETE, which leaves no row behind.
- Credit notes (is_credit_note=true) appear in the same list as the originals; filter by status=credited or check the flag to separate.
- remaining_amount is the unpaid portion; a partially_paid SI has remaining_amount > 0.
- status does not say whether an invoice is attested (an attested invoice past its due date is overdue): read approved_at, which kontantmetoden companies leave null (no attest step there), or filter ?status=approved, which returns every attested invoice nothing is paid on, the overdue ones included. ?status=overdue also returns a part-paid invoice past its due date. bank_entered_at is set while a payment entered at the bank by hand has not landed; it clears itself when a payment is recorded on the invoice.
- An invoice a bank payment or a payment file already covers keeps its status (approved, overdue) and remaining_amount until the payment lands: read open_payment, null when nothing covers it. payment_order.provider_status RCVD means the payment waits at the bank unsigned. provider_handoff is there when the invoice is with a connected payment provider to be paid there: no payment file or bank payment takes it until a person has taken it back in Accounted.
- arrival_number is internal book-keeping, not the seller's invoice number: use supplier_invoice_number for matching to received documents.
- Ordering is by created_at (registration time), not invoice_date. A late-registered invoice appears where it was registered: filter on ?date_from / ?date_to when you care about the seller's invoice date.
- Cursor pagination: pass ?cursor=<next_cursor> from the previous response. A stale or tampered cursor is ignored and the first page is returned again.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `status` | query | `"registered" \| "approved" \| "paid" \| "partially_paid" \| "overdue" \| "disputed" \| "credited" \| "reversed"` | no | Only supplier invoices in this status. approved = attested and nothing paid yet, past due or not (the row's status may read overdue). overdue = past due with money left, a part-paid one included (its status reads partially_paid). Every other value matches the stored status. |
| `supplier_id` | query | `string` | no | Only invoices from this supplier (id). |
| `currency` | query | `string` | no | 3-letter ISO 4217 code, uppercase (e.g. SEK, EUR). |
| `date_from` | query | `string` | no | YYYY-MM-DD. Invoices with invoice_date on or after this date. |
| `date_to` | query | `string` | no | YYYY-MM-DD. Invoices with invoice_date on or before this date. |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |
| `updated_since` | query | `string` | no | ISO 8601 timestamp. Return only rows created or changed at or after it, ordered by updated_at then id (oldest change first) instead of the default order. Store the updated_at of the last row you received and pass it back minus a safety margin of a few minutes, and replace the copy you hold of each returned row by its id: a row returned again inside the margin can carry the same updated_at with newer embedded data, such as invoice lines written just after the invoice. |

Response `200`:
```ts
{
  data: { id: string, handle?: string, supplier_id: string, supplier_name: string, arrival_number: number, supplier_invoice_number: string | null, invoice_date: string, due_date: string, status: "registered" | "approved" | "paid" | "partially_paid" | "overdue" | "disputed" | "credited" | "reversed", currency: string, subtotal: number, vat_amount: number, total: number, paid_amount: number, remaining_amount: number, vat_registration_id: string | null, registration_purchase: "local_vat" | "local_reverse_charge" | "eu_acquisition" | "import" | null, is_credit_note: boolean, is_self_billed: boolean, self_billing_number: number | null, self_billing_agreement_ref: string | null, paid_at: string | null, approved_at: string | null, bank_entered_at: string | null, created_at: string, updated_at: string, open_payment: { batch: { id: string, created_at: string } | null, payment_order: { id: string, status: "draft" | "approved" | "submitted" | "awaiting_signature" | "awaiting_second_signer" | "accepted" | "executed" | "rejected" | "cancelled" | "failed", created_at: string, requested_execution_date: string, provider_status: string | null, provider_error_code: string | null } | null, provider_handoff?: { id: string, provider_name: string, status: "sending" | "sent" | "ending", refusal: string | null, created_at: string } | null } | null }[],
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
      "id": "0e9c…",
      "supplier_id": "a8f1…",
      "supplier_name": "Office Depot AB",
      "arrival_number": 42,
      "supplier_invoice_number": "2026-1234",
      "invoice_date": "2026-05-10",
      "due_date": "2026-06-09",
      "status": "registered",
      "currency": "SEK",
      "subtotal": 1000,
      "vat_amount": 250,
      "total": 1250,
      "paid_amount": 0,
      "remaining_amount": 1250,
      "vat_registration_id": null,
      "registration_purchase": null,
      "is_credit_note": false,
      "paid_at": null,
      "approved_at": null,
      "bank_entered_at": null,
      "created_at": "2026-05-13T15:00:00Z",
      "open_payment": null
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

### `POST /api/v1/companies/{companyId}/supplier-invoices`

**Register a new supplier invoice.**
`scope:suppliers:register|suppliers:write · risk:medium · idempotent · dry-run · reversible`

Creates a supplier invoice in `registered` status and posts the registration journal entry under faktureringsmetoden (Debit expense + Debit 2641 Ingående moms / Credit 2440 Leverantörsskulder). Under kontantmetoden no JE is posted at this stage, except for an EU goods acquisition (reverse_charge_kind eu_goods): ML 2023:200 7 kap. 26 § puts its reverse-charge moms in the period the invoice is issued whatever the accounting method, so it is booked like under faktureringsmetoden and its payment clears 2440. Under both methods an EU goods registration is dated on the invoice date, or on the 15th of the month after delivery_date when that is earlier (7 kap. 26 §: the moms belongs at the latest to the period holding that day); send delivery_date to apply it. Under defer_invoice_booking (faktureringsmetoden, Registrera men bokför inte) no JE is posted either: book it afterwards with POST /supplier-invoices/{id}/book. Idempotent (mandatory Idempotency-Key). Dry-runnable.

**Use when:** You're registering an incoming leverantörsfaktura. Use dry-run first to validate VAT calculations + period-lock state before committing.
**Do not use for:** Marking an existing SI as paid (use POST /:id/mark-paid). Issuing a credit note (use POST /:id/credit). Customer invoices (different resource).

**Pitfalls:**
- Idempotency-Key is mandatory.
- A dry run answers the would-be verifikat in preview.verifikat (entry_date, lines with account_number, debit_amount, credit_amount), null when the registration posts none (kontantmetoden, defer_invoice_booking), and refuses what the commit refuses: a line account that is deactivated or not in BAS 2026 returns 400 ACCOUNTS_NOT_IN_CHART. A BAS account merely missing from the chart passes; the commit adds it.
- invoice_date must fall within an open fiscal period: a date covered by a locked period or the company-wide bookkeeping lock returns 400 PERIOD_LOCKED.
- Under faktureringsmetoden the registration JE is posted with the SI row. A failed JE fails the call, and the SI row is taken out again (a JE that was posted is reversed, and its SI row stays with status reversed). When that cannot be done either, the answer is 409 SI_CREATE_KEPT_UNBOOKED with details.supplier_invoice_id: the invoice stays, so do not register it a second time. The message says what to do with it. To create it again after a delete, send a new Idempotency-Key: the old one replays the refusal. When the invoice was paid privately and its expense claim was refused with a code of its own, that code is the answer, and details.supplier_invoice_id says that the invoice stays.
- supplier_id must reference an existing, non-archived supplier in the same company: 404 SUPPLIER_NOT_FOUND otherwise.
- A payment_reference (OCR) already on one other live invoice of the supplier, or on one with the same invoice_date and amount, is registered anyway, never a 409: meta.warnings carries SUPPLIER_INVOICE_REFERENCE_REUSED, on the dry run too, with supplier_invoice_id and details.payment_reference_reused naming that invoice (number or arrival_number, invoice_date, total, voucher, and payment.state: paid, in_payment, partially_paid or unpaid). It may be the same invoice registered twice: check before it is paid. On two or more invoices with other dates or amounts nothing is said: that is how a supplier invoicing through a fakturaservice looks.
- A verifikat dated in a momsperiod whose declaration is already filed is posted anyway (filing locks nothing). Its date is the invoice_date, or for EU goods the 15th of the month after delivery_date when that is earlier, so an invoice dated after a filed period can still post into it. When the verifikat moves a ruta of that period, meta.warnings carries VAT_PERIOD_ALREADY_FILED with details.filed_periods, on the dry run too. The filed declaration may need a correction.
- Rows that deduct more than half the VAT on leasing or hiring a personbil (5615, 5820; ML 13 kap. 22 §) are still registered, and meta.warnings carries PERSONBIL_VAT_ABOVE_HALF, on the dry run too, also when the payment books the invoice (kontantmetoden): show the user its text, which says when the full VAT is right.
- Duplicate (supplier_id, supplier_invoice_number) returns 409 SI_CREATE_DUPLICATE_INVOICE_NUMBER. details.existing names the invoice that holds the number: id, status, paid_at (null until it is paid in full), remaining_amount and voucher (the verifikat it is booked on, e.g. label "A71"; null while it is not booked), so you can tell whether it is paid already. Use the credit flow on the original instead of re-registering with a tweaked number.
- Foreign currency: omit exchange_rate and the server fetches Riksbanken's rate for invoice_date (ML 8 kap 21-23 §); an invoice_date up to a week ahead takes the latest known rate. If no rate can be resolved the create is refused with 400 SI_FX_RATE_MISSING rather than stored unconverted: pass exchange_rate explicitly to proceed. A SEK invoice needs no rate and gets total_sek = total.
- exchange_rate is SEK per 1 unit of the invoice currency and must satisfy 0 < rate < 100000, the same bounds the supplier_invoices CHECK enforces. Out-of-range values return 400 VALIDATION_ERROR; passing an invoice total where a rate belongs is the usual cause.
- Project/cost-center tagging: pass default_dimensions ({"6":"P001"} = project, {"1":"KS01"} = kostnadsställe) for the whole invoice and/or items[].dimensions per line (per-line wins per key). Omitted default_dimensions takes the default_dimensions of the supplier; {} registers the invoice untagged. The registration JE lines are tagged accordingly. When the company has the dimension registry enabled, unknown or archived codes are rejected with 400 DIMENSION_VALIDATION_FAILED: list valid codes via GET /dimensions.
- Tjänstepension invoices (Avanza etc.): set items[].apply_slp=true on the 741x premium line and the registration JE also books särskild löneskatt (debit 7533 / credit 2514 at 24.26% of the line amount) beyond the payable: 2440 stays at the invoice total. apply_slp on a non-741x account returns 400 SI_CREATE_SLP_INVALID_ACCOUNT.
- Underlag: upload the invoice PDF with POST /documents first and pass its id as document_id. The document is stored on the invoice and linked to the registration verifikat. A document that is missing, belongs to another company, or is already linked returns 400 SI_CREATE_INVALID_INPUT.
- Paid privately (eget utlägg): set paid_with_private_funds=true. The invoice is registered as paid and one verifikat books the expense against the payer: the owner (2893 AB, 2018 EF; claimant_name names them) or an employee (employee_id, 2820), or the 28xx account their latest expense claim is on. payment_date is the out-of-pocket date (defaults to invoice_date). inbox_item_id takes the underlag from an inbox item and is only accepted on this path. With reverse charge the verifikat also books the fiktiv moms and basis pair the registration would, and the payer is owed the net. A line on the payer's own account (2820, 2893, 2018, 2890 for a förening member, or their own 28xx) returns 400 EXPENSE_CLAIM_LINE_ON_LIABILITY_ACCOUNT (details.account): the verifikat credits that account itself, so put the line on the account for what was bought. Not combinable with periodisering.
- Begränsat avdrag under omvänd skattskyldighet (ML 2023:200 13 kap. 29 §, e.g. blandad verksamhet): items[].reverse_charge_deduction_share (0 to 1) is the share of the line's self-assessed moms deducted on 2645/2647 (ruta 48). The output moms on 2614/2624/2634 (ruta 30-32) and the basis pair stay whole, the rest of the moms is booked as cost on the line's account, and the payable stays the net. Omitted or 1 = all of it. On an invoice without reverse charge, on a line with an amount of 0 or below, or on a line whose account reports ruta 20-24 itself (4535 and the like) it returns 400 SI_CREATE_INVALID_INPUT (details.reason reverse_charge_deduction_share_without_reverse_charge or reverse_charge_deduction_share_row). Moms the supplier charged is limited with items[].vat_amount instead.
- Reverse charge from a supplier in another EU country books the basis pair as services (4535/4598, momsdeklaration ruta 21) unless reverse_charge_kind says "eu_goods" (4515/4598, ruta 20); the fiktiv moms on 2645/2614 is the same. reverse_charge_kind on an invoice without reverse charge, or from a supplier that is not eu_business, returns 400 SI_CREATE_INVALID_INPUT.
- A purchase reported under the company's VAT registration in another country (GET /vat/registrations): send vat_registration_id and registration_purchase, never vat_treatment, reverse_charge or reverse_charge_kind (400 SI_VAT_REGISTRATION_TREATMENT). items[].vat_rate and items[].reverse_charge_rate are then that country's rates as fractions (0.21), and nothing reaches the Swedish momsdeklaration. local_vat: the VAT charged is debited on the registration's input VAT account; vat_rate omitted is its highest rate, vat_amount may be lower (the rest is cost), and a line with amount 0 and only vat_amount works (VAT paid to Customs). local_reverse_charge, eu_acquisition and import: the supplier charged no VAT, the payable is the net, and the VAT at reverse_charge_rate (omitted: the highest rate) is booked owed and deducted on the registration's accounts; eu_acquisition only for a registration in an EU country. On an import the VAT is worked out on the line amounts: where Customs has another value, book the VAT on the difference in a journal entry on the same two accounts. Services bought from abroad under the main rule stay in the Swedish return, whichever VAT number the seller was given: leave vat_registration_id out. Faktureringsmetoden only (400 SI_VAT_REGISTRATION_CASH_METHOD).
- Periodisering: items[].accrual_period_start + accrual_period_end (and optionally accrual_balance_account: omitted, 2990 (2960 for 84xx) for a period wholly before the invoice month, else a 17xx förutbetald kostnad by cost account) spread the cost over the period under faktureringsmetoden. A 17xx account for a period wholly before the invoice month returns 400 VALIDATION_ERROR: those months are an upplupen kostnad. Refused under kontantmetoden and with reverse charge. A 29xx accrual_balance_account (e.g. 2990) books an upplupen kostnad: a period wholly before the invoice month (a period reaching that month returns 400 VALIDATION_ERROR: split the line), each month booked on its last day (debit cost / credit 29xx) right after the registration, which debits 29xx on the invoice date. A month that is locked, closed, on or before the company lock date or without a fiscal year refuses the whole registration with 400 SI_ACCRUED_COST_PERIOD_LOCKED (details.blocked); nothing is written.
- A company that is not VAT-registered cannot book input VAT: a line with vat_rate or vat_amount above 0 returns 400 SI_CREATE_INVALID_INPUT, and an omitted vat_rate defaults to 0. items[].vat_amount overrides line_total × vat_rate (partial deduction, rounding on the supplier's side).
- VAT is booked per rate the way the invoice states it: on the summed base of each rate (not rounded line by line), or the per-rate figure in vat_breakdown ([{ vat_rate: 0.25, vat_amount: 3864.11 }]) when it lies within half an öre per line of that. The figure is spread over the lines (items[].vat_amount in the response, at most one öre from each line's own rounding) so they sum to it. A figure further off, a rate the lines do not carry or leave out, or a rate with an items[].vat_amount override returns 400 VAT_BREAKDOWN_MISMATCH.
- due_date is optional: omitted, it is invoice_date plus the supplier's default_payment_terms (30 days when unset).
- Självfaktura (self-billing, ML 17 kap 15 §): set is_self_billed=true and omit supplier_invoice_number. The company issues the invoice in the supplier's name: the number comes from the company's own series (company_settings.self_billing_prefix, SF-001, SF-002, ...), and the document (with "Självfakturering", the agreement and the acceptance clause) is archived as the underlag; download it with GET /supplier-invoices/{id}/self-billing-pdf. The agreement is self_billing_agreement_ref, defaulting to the supplier's; none gives 400 SI_SELF_BILL_AGREEMENT_MISSING. A supplier or company card missing a name, address, the seller's VAT number or the buyer's org number gives 400 SI_SELF_BILL_PARTY_INCOMPLETE. SEK only, standard Swedish VAT only, no reverse charge, no document_id, inbox_item_id or paid_with_private_funds: 400 SI_SELF_BILL_UNSUPPORTED (details.reason). To have a person review it before it takes its number, save the same body as a draft with POST /supplier-invoices/self-billing-drafts and issue it later.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  supplier_id: string,
  document_id?: string,
  supplier_invoice_number?: string,
  is_self_billed?: boolean,
  self_billing_agreement_ref?: string,
  invoice_date: string,
  due_date?: string,
  delivery_date?: string | "",
  currency?: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD",
  exchange_rate?: number,
  vat_treatment?: "standard_25" | "reduced_12" | "reduced_6" | "reverse_charge" | "export" | "exempt",
  reverse_charge?: boolean,
  reverse_charge_kind?: "eu_goods" | "eu_services",
  vat_registration_id?: string | null,
  registration_purchase?: "local_vat" | "local_reverse_charge" | "eu_acquisition" | "import" | null,
  payment_reference?: string,
  notes?: string,
  ore_rounding?: boolean,
  paid_with_private_funds?: boolean,
  employee_id?: string | null,
  claimant_name?: string,
  inbox_item_id?: string | null,
  payment_date?: string,
  default_dimensions?: Record<string, string>,
  vat_breakdown?: { vat_rate: 0 | 0.06 | 0.12 | 0.25 | number, vat_amount: number }[],
  items: { description: string, amount?: number, account_number: string, vat_rate?: 0 | 0.06 | 0.12 | 0.25 | number, vat_amount?: number, reverse_charge_rate?: number, reverse_charge_deduction_share?: number, apply_slp?: boolean, vat_code?: string, quantity?: number, unit?: string, unit_price?: number, accrual_period_start?: string | null, accrual_period_end?: string | null, accrual_balance_account?: string | null, dimensions?: Record<string, string> }[]
}
```

Example request:
```json
{
  "supplier_id": "a8f1…",
  "supplier_invoice_number": "2026-1234",
  "invoice_date": "2026-05-10",
  "due_date": "2026-06-09",
  "default_dimensions": {
    "6": "P001"
  },
  "items": [
    {
      "description": "Office supplies",
      "amount": 1000,
      "account_number": "5410",
      "vat_rate": 0.25
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    supplier_id: string,
    arrival_number: number,
    supplier_invoice_number: string,
    invoice_date: string,
    due_date: string,
    status: string,
    currency: string,
    subtotal: number,
    vat_amount: number,
    total: number,
    remaining_amount: number,
    vat_registration_id: string | null,
    registration_purchase: "local_vat" | "local_reverse_charge" | "eu_acquisition" | "import" | null,
    is_credit_note: boolean,
    is_self_billed: boolean,
    self_billing_number: number | null,
    self_billing_agreement_ref: string | null,
    document_id: string | null,
    registration_journal_entry_id: string | null,
    created_at: string,
    items: { id?: string, sort_order: number, description: string, quantity: number, unit: string, unit_price: number, line_total: number, account_number: string, vat_code: string | null, vat_rate: number, vat_amount: number, reverse_charge_rate: number | null, reverse_charge_deduction_share: number | null, vat_account?: string | null, self_assessed_vat_account?: string | null, apply_slp: boolean, dimensions: Record<string, string>, accrual_period_start: string | null, accrual_period_end: string | null, accrual_balance_account: string | null }[]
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
    "id": "0e9c…",
    "supplier_id": "a8f1…",
    "arrival_number": 42,
    "supplier_invoice_number": "2026-1234",
    "status": "registered",
    "total": 1250,
    "registration_journal_entry_id": "7b3a…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/supplier-invoices/{id}`

**Retrieve a single supplier invoice by id.**
`scope:suppliers:read · risk:low · idempotent`

Returns the full supplier-invoice record. Pass ?expand=supplier,items,payments to embed the related rows in the same response, and ?expand=reading for what was read from its document.

**Use when:** You need the full record before approving, paying, or crediting it, for audit trail / reconciliation, or to match it to a purchase (?expand=reading).
**Do not use for:** Listing supplier invoices (use the list endpoint). Customer-invoice lookups (different resource).

**Pitfalls:**
- Credit notes return is_credit_note=true and a credited_invoice_id pointing at the original.
- A self-billing invoice (is_self_billed=true) is one the company issued in the supplier's name: supplier_invoice_number is the company's own series number and the document is GET .../self-billing-pdf.
- registration_journal_entry_id and payment_journal_entry_id let you trace the SI to its bokföring rows; they are null when no JE has been posted (e.g. on a kontantmetoden SI before payment).
- status does not say whether an invoice is attested (an attested invoice past its due date is overdue): read approved_at, which kontantmetoden companies leave null (no attest step there). bank_entered_at is set while a payment entered at the bank by hand has not landed; it clears itself when a payment is recorded on the invoice.
- vat_registration_id set: the purchase is reported under the company's VAT registration in another country (GET /vat/registrations), registration_purchase says how, and the VAT is on that registration's accounts (items[].vat_account, items[].self_assessed_vat_account). It is not in the Swedish momsdeklaration.
- auto_debit true: the supplier takes the payment itself (autogiro, a card or account debit). The invoice is left out of to-pay lists and payments and is settled when the debit is matched to its bank or card row. Set it with PATCH.
- Each row of ?expand=items has its amount without VAT in line_total (what amount is when you create the invoice) and vat_rate as a fraction: 0.25 is 25 %. Its id is the itemId of PATCH /supplier-invoices/{id}/items/{itemId}.
- Match an invoice to a purchase on ?expand=reading, not on items: items are the rows that are booked, often one per VAT rate. reading.fields.purchase_order_reference is your order number and, on an e-invoice, reading.fields.invoice_lines has each line with its quantity and article numbers. The lines read from a PDF or a photo are in extracted_data.lineItems of GET /inbox-items/{reading.inbox_item_id}: inbox_item_id is null when the document never came through the inbox, and then only the document has its lines. A field nothing was read for is left out: suppliers often send no order number.
- reading null with READING_NOT_FOUND in meta.warnings: the invoice has a document, but no reading of it was found. It does not mean that the supplier sent no order number or article numbers: read the document itself (GET /documents/{id}/download).
- In a line of the reading item_net_price is the price of item_price_base_quantity units, not always of one, and invoice_line_net_amount is after the discounts and charges of the line: take the amount as it is, not quantity times price.
- ?expand=reading needs the scope documents:read besides suppliers:read, as the document itself does: 403 INSUFFICIENT_SCOPE without it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `expand` | query | `string` | no | Comma-separated related records to embed: supplier, items, payments, reading. An unknown key returns 400 VALIDATION_ERROR. |

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    supplier_id: string,
    arrival_number: number,
    supplier_invoice_number: string | null,
    invoice_date: string,
    due_date: string,
    received_date: string,
    delivery_date: string | null,
    status: string,
    currency: string,
    exchange_rate: number | null,
    exchange_rate_date: string | null,
    subtotal: number,
    subtotal_sek: number | null,
    vat_amount: number,
    vat_amount_sek: number | null,
    total: number,
    total_sek: number | null,
    vat_treatment: string,
    reverse_charge: boolean,
    reverse_charge_kind: "eu_goods" | "eu_services" | null,
    vat_registration_id: string | null,
    registration_purchase: "local_vat" | "local_reverse_charge" | "eu_acquisition" | "import" | null,
    payment_reference: string | null,
    paid_at: string | null,
    paid_amount: number,
    remaining_amount: number,
    is_credit_note: boolean,
    credited_invoice_id: string | null,
    is_self_billed: boolean,
    self_billing_number: number | null,
    self_billing_agreement_ref: string | null,
    registration_journal_entry_id: string | null,
    payment_journal_entry_id: string | null,
    transaction_id: string | null,
    document_id: string | null,
    notes: string | null,
    default_dimensions: Record<string, string>,
    reversed_at: string | null,
    approved_at: string | null,
    bank_entered_at: string | null,
    auto_debit: boolean,
    created_at: string,
    updated_at: string,
    supplier?: { id: string, name: string, supplier_type: string, email: string | null, org_number: string | null, vat_number: string | null, default_payment_terms: number | null, default_currency: string, bankgiro: string | null, plusgiro: string | null, iban: string | null, bic: string | null, default_expense_account: string | null, archived_at: string | null },
    items?: { id: string, sort_order: number, description: string, quantity: number, unit: string, unit_price: number, line_total: number, account_number: string, vat_code: string | null, vat_rate: number, vat_amount: number, reverse_charge_rate: number | null, reverse_charge_deduction_share: number | null, vat_account: string | null, self_assessed_vat_account: string | null, apply_slp: boolean, dimensions: Record<string, string>, accrual_period_start: string | null, accrual_period_end: string | null, accrual_balance_account: string | null }[],
    payments?: { id: string, payment_date: string, amount: number, currency: string, exchange_rate: number | null, exchange_rate_difference: number | null, journal_entry_id: string | null, transaction_id: string | null, notes: string | null, created_at: string }[],
    reading?: { document_id: string | null, inbox_item_id: string | null, fields: { seller_name?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, seller_legal_registration_identifier?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, seller_vat_identifier?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, seller_country_code?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, document_type?: { value: "receipt" | "supplier_invoice" | "credit_note" | "government_letter" | "other" | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, invoice_type_code?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, invoice_number?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, invoice_issue_date?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, payment_due_date?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, invoice_currency_code?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, amount_due_for_payment?: { value: number | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, vat_breakdown?: { value: { vat_category_rate: number, vat_category_taxable_amount: number, vat_category_tax_amount: number, vat_category_code?: string }[] | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, purchase_order_reference?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, buyer_reference?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, remittance_information?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, payment_account_bankgiro?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, payment_account_plusgiro?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, payment_account_iban?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, payment_service_provider_identifier?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, preceding_invoice_reference?: { value: string | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] }, invoice_lines?: { value: { invoice_line_identifier: string | null, item_name: string, item_description: string | null, invoiced_quantity: number, invoiced_quantity_unit_of_measure_code: string | null, item_net_price: number | null, item_price_base_quantity: number | null, invoice_line_net_amount: number, invoiced_item_vat_category_code: string | null, invoiced_item_vat_rate: number | null, item_sellers_identifier: string | null, item_buyers_identifier: string | null, item_standard_identifier: string | null, item_standard_identifier_scheme: string | null, referenced_purchase_order_line_reference: string | null }[] | null, source: "xml" | "text" | "vision" | "door" | "person", evidence: "exakt" | "stark" | "trolig" | "ditt_val", page?: number, quote?: string, corroborated_by?: ("second_reading" | "supplier_register" | "vat_identifier" | "vat_breakdown" | "declared_kind")[] } }, door: { intake_source: "intake_email" | "mailbox" | "whatsapp" | "upload" | "peppol" | "partner_api" | "mcp" | "migration" | "system" | "bank_feed" | "bank_file" | "sie" | "billo" | "kivra" | "paypal" | "portal" | null, sender: string | null, received_at: string | null }, notes: ("origin_unknown" | "agent_reading" | "structured_source_missing")[] } | null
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
    "id": "0e9c…",
    "supplier_id": "a8f1…",
    "arrival_number": 42,
    "supplier_invoice_number": "2026-1234",
    "status": "registered",
    "currency": "SEK",
    "subtotal": 1000,
    "vat_amount": 250,
    "total": 1250,
    "remaining_amount": 1250,
    "is_credit_note": false,
    "items": [
      {
        "id": "7b20…",
        "sort_order": 0,
        "description": "Kontorsmaterial",
        "quantity": 1,
        "unit": "st",
        "unit_price": 1000,
        "line_total": 1000,
        "vat_rate": 0.25,
        "vat_amount": 250
      }
    ],
    "reading": {
      "document_id": "4f1c…",
      "fields": {
        "purchase_order_reference": {
          "value": "PO-1042",
          "source": "xml",
          "evidence": "exakt"
        },
        "invoice_lines": {
          "value": [
            {
              "item_name": "Kopieringspapper A4",
              "invoiced_quantity": 10,
              "item_net_price": 60,
              "invoice_line_net_amount": 600,
              "item_sellers_identifier": "KP-A4"
            },
            {
              "item_name": "Bläckpenna",
              "invoiced_quantity": 40,
              "item_net_price": 10,
              "invoice_line_net_amount": 400,
              "item_sellers_identifier": "BP-10"
            }
          ],
          "source": "xml",
          "evidence": "exakt"
        }
      }
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/supplier-invoices/{id}`

**Update a registered supplier invoice.**
`scope:suppliers:register|suppliers:write · risk:low · idempotent · dry-run · reversible`

Patches a supplier invoice with the supplied fields. Only allowed on `registered` status: once approved, paid, or credited, the record is effectively immutable from the API's perspective. The one exception is a patch of auto_debit alone ("Dras automatiskt"), taken on any unpaid invoice (registered, approved or overdue), as in the app. Idempotent (mandatory Idempotency-Key). Dry-runnable.

**Use when:** You need to adjust due_date, or attach a payment reference / notes to a registered SI before approval, or attach the underlag of an SI that has none (document_id, e.g. an inbox item's document), or mark an unpaid SI as taken by the supplier itself by autogiro or an account or card debit (auto_debit: true), so it leaves to-pay lists and payments until the debit is matched. Use dry-run to confirm the merged state first.
**Do not use for:** Editing line items (immutable: credit the SI and register a new one). Changing status (use action verbs). Approved/paid/credited SIs (returns 400 SI_NOT_DRAFT), except auto_debit alone on one that is registered, approved or overdue. invoice_date / supplier_invoice_number on an SI that already has a registration verifikat (returns 400 SI_EDIT_VERIFIKAT_LOCKED).

**Pitfalls:**
- Returns 400 SI_NOT_DRAFT when current status !== "registered", unless the patch is auto_debit alone. auto_debit alone on any status but registered, approved or overdue (partially paid, paid, credited, reversed) returns 400 SI_EDIT_INVALID_STATUS.
- auto_debit: true is refused on a credit note (409 SI_AUTO_DEBIT_CREDIT_NOTE) and while a payment file or a bank payment carries the SI (409 SI_AUTO_DEBIT_PAYMENT_UNDER_WAY, details.reason payment_file or bank_payment): it would then be paid twice. Neither refusal applies to false or to the stored value. Changing auto_debit needs suppliers:write (403 INSUFFICIENT_SCOPE for a register-only key). auto_debit books nothing and records no payment.
- invoice_date and supplier_invoice_number are on the posted registration verifikat (entry_date and description). Once registration_journal_entry_id is set, patching them returns 400 SI_EDIT_VERIFIKAT_LOCKED: correct the entry via a rättelse (accounted_correct_entry) or credit the SI and re-register. Resending the unchanged value is accepted.
- An SI under a VAT registration in another country (vat_registration_id) keeps an invoice_date and delivery_date the registration covers: 400 SI_VAT_REGISTRATION_NOT_ACTIVE.
- Patching a field never re-posts the registration JE.
- document_id attaches the underlag of an SI whose document_id is null (registered or moved in without its file): the document_id of an open inbox item. The inbox item leaves the inbox, and the document goes on the SI's verifikat once one is posted (at once in an open period). An SI that has a document answers 409 SI_UNDERLAG_ALREADY_ATTACHED (it is never replaced); a document on a verifikat, another SI or a bank row, a superseded version or one no open inbox item carries answers 409 SI_UNDERLAG_NOT_AVAILABLE with details.reason; an unknown id 404 SI_UNDERLAG_NOT_FOUND.
- A new due_date does not move an open bank payment of the invoice (Betala via banken): the order keeps its requested_execution_date. When that day is not the new due date, meta.warnings carries SI_PAYMENT_DAY_NOT_MOVED with payment_order_id and requested_execution_date, on the dry run too; to pay on the new date, cancel the order (POST /payment-orders/{id}/cancel) and make a new payment. SI_BANK_PAYMENT_CHECK_FAILED when the orders could not be read. The due date changes either way.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  supplier_invoice_number?: string,
  invoice_date?: string,
  due_date?: string,
  delivery_date?: string | "",
  payment_reference?: string,
  notes?: string,
  auto_debit?: boolean,
  document_id?: string
}
```

Example request:
```json
{
  "payment_reference": "OCR-1234567890"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    supplier_id: string,
    arrival_number: number,
    supplier_invoice_number: string | null,
    invoice_date: string,
    due_date: string,
    received_date: string,
    delivery_date: string | null,
    status: string,
    currency: string,
    exchange_rate: number | null,
    exchange_rate_date: string | null,
    subtotal: number,
    subtotal_sek: number | null,
    vat_amount: number,
    vat_amount_sek: number | null,
    total: number,
    total_sek: number | null,
    vat_treatment: string,
    reverse_charge: boolean,
    reverse_charge_kind: "eu_goods" | "eu_services" | null,
    vat_registration_id: string | null,
    registration_purchase: "local_vat" | "local_reverse_charge" | "eu_acquisition" | "import" | null,
    payment_reference: string | null,
    paid_at: string | null,
    paid_amount: number,
    remaining_amount: number,
    is_credit_note: boolean,
    credited_invoice_id: string | null,
    is_self_billed: boolean,
    self_billing_number: number | null,
    self_billing_agreement_ref: string | null,
    registration_journal_entry_id: string | null,
    payment_journal_entry_id: string | null,
    transaction_id: string | null,
    document_id: string | null,
    notes: string | null,
    default_dimensions: Record<string, string>,
    reversed_at: string | null,
    approved_at: string | null,
    bank_entered_at: string | null,
    auto_debit: boolean,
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
    "id": "0e9c…",
    "payment_reference": "OCR-1234567890"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/supplier-invoices/{id}`

**Delete an unbooked, unpaid supplier invoice (no verifikat, no payment).**
`scope:suppliers:write · risk:medium · idempotent · dry-run`

Removes a supplier invoice that never reached the books: status registered, approved or overdue, no registration verifikat, no payment, no accrual schedule, no year-end carry or set-off and no payment-batch row. Its lines go with it. A booked invoice is never deleted: withdraw it with a credit note (POST /supplier-invoices/{id}/credit), which keeps both verifikat in the audit trail (BFL 5 kap 5 §). Idempotent. Dry-runnable.

**Use when:** A supplier invoice was registered by mistake (a duplicate, the wrong company, a quote) under defer_invoice_booking or kontantmetoden, so no verifikat exists yet.
**Do not use for:** Booked invoices (credit them), credit notes (undo the credit on the original: POST /supplier-invoices/{id}/uncredit) or discarding an inbox item (DELETE /inbox-items/{id}).

**Pitfalls:**
- An invoice with a registration verifikat, a payment, an accrual schedule, a kontantmetod year-end carry or a set-off (also after their storno) answers 400 SI_DELETE_HAS_BOOKING with details.reason (registration_journal_entry, payments, accrual_schedule, kontantmetod_carry, setoff).
- A credit note answers 400 SI_DELETE_CREDIT_NOTE; paid, partially paid or credited invoices answer 400 SI_DELETE_INVALID_STATUS.
- An invoice in a payment batch (even a cancelled one) answers 409 SI_DELETE_IN_PAYMENT_BATCH: the batch rows document the payment instruction.
- An invoice that bank matching ever suggested or linked a bank transaction for answers 409 SI_DELETE_HAS_MATCH_HISTORY: the payment match log is append-only and keeps its reference.
- The ankomstnummer the invoice held is not reused.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { supplier_invoice_id: string, deleted: true },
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
    "supplier_invoice_id": "3b4c…",
    "deleted": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/supplier-invoices/{id}/approve`

**Approve a registered or overdue supplier invoice.**
`scope:suppliers:write · risk:low · idempotent · dry-run`

Attests a supplier invoice that has not been approved yet (status `registered` or `overdue`) as the API key's user. With the company's attest policy on (GET /supplier-invoices/attest-policy) only its attesters may attest, the registrant not unless the policy allows it, and in mode `all` the invoice is attested only when every attester has approved: until then the status stays and `attest.remaining_user_ids` names who is left. The resulting status is `approved`, or `overdue` when the invoice is still past its due date. No journal entry is posted here: the registration JE was already booked at :create under accrual (or, under defer_invoice_booking, is posted by POST /supplier-invoices/{id}/book), or is deferred to :mark-paid under cash. Idempotent. Dry-runnable.

**Use when:** A registered SI has been reviewed and you want to mark it ready for payment. With the attest policy on, payments leave an unattested invoice out (attest_required).
**Do not use for:** Posting a journal entry (already done at :create under accrual). Paying the SI (use :mark-paid). Re-approving an already-approved SI (returns 400 SI_APPROVE_NOT_REGISTERED).

**Pitfalls:**
- Idempotency-Key is mandatory.
- Returns 400 SI_APPROVE_NOT_REGISTERED when the invoice is already approved (approved_at set) or sits in a settled status. Use the detail endpoint to inspect status first if unsure.
- Returns 403 ATTEST_NOT_ALLOWED when the attest policy does not let this user attest the invoice (not an attester, or the registrant), and 409 ATTEST_ALREADY_GIVEN when the user already attested it in this round.
- Returns 403 ATTEST_LIMIT_EXCEEDED when the user's attest limit does not cover the invoice and their approval cannot count (details.reason limit), or, with attest levels on, when the lower of the user's limit and the key's unattended ceiling does not cover it (details.reason key_limit). details.limit_sek and details.amount_sek say by how much.
- From the policy's two_step_from_sek two different attesters must approve: the first approval keeps the status and attest.remaining_user_ids names who may give the second.
- A still-past-due invoice comes back with status "overdue", not "approved": approved_at is the attest marker, the status is derived from the due date.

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
    status: "approved" | "overdue" | "registered",
    arrival_number: number,
    supplier_invoice_number: string | null,
    approved_at: string | null,
    attest: { approved: boolean, required: boolean, remaining_user_ids: string[] }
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
    "id": "0e9c…",
    "status": "approved",
    "arrival_number": 42,
    "supplier_invoice_number": "2026-1234",
    "approved_at": "2026-10-14T09:00:00.000Z",
    "attest": {
      "approved": true,
      "required": true,
      "remaining_user_ids": []
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/supplier-invoices/{id}/attestations`

**Where the attest of one supplier invoice stands: who attested, who is left, every decision.**
`scope:suppliers:read · risk:low · idempotent`

Answers whether the attest policy requires attest for the invoice, whether it is satisfied, the attesters who approved in the current round and those whose approval would move it on (with their limits), how many approvals it still needs and whether one must come from an attester whose limit covers the amount, the latest rejection with its comment, the accounts when the cost has moved since an approval, every decision (approved, rejected or withdrawn, who, when, source app / email_link / api / mcp) and whether the API key's user may approve or reject it now. A rejection starts a new round: approvals before it no longer count. With förattest, stage and pre_attest say which step the invoice is at.

**Use when:** An invoice is left out of payment with attest_required, or before attesting.
**Do not use for:** The policy itself (GET /supplier-invoices/attest-policy).

**Pitfalls:**
- An invoice of another company answers 404 SI_NOT_FOUND.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    supplier_invoice_id: string,
    required: boolean,
    satisfied: boolean,
    blocked: boolean,
    approved_at: string | null,
    approved_by: { user_id: string, name: string | null, email: string | null } | null,
    approved: { user_id: string, name: string | null, email: string | null }[],
    remaining: { user_id: string, name: string | null, email: string | null, limit_sek: number | null, stands_in_for: { user_id: string, name: string | null, email: string | null } | null }[],
    amount_sek: number | null,
    steps: 1 | 2,
    approvals_needed: number,
    needs_covering: boolean,
    stage: "pre" | "final" | null,
    pre_attest: { project: string | null, project_name: string | null, done: boolean, approved_by: { user_id: string, name: string | null, email: string | null } | null, attesters: { user_id: string, name: string | null, email: string | null }[] }[],
    acts_for: { user_id: string, name: string | null, email: string | null } | null,
    latest_rejection: { user: { user_id: string, name: string | null, email: string | null }, comment: string | null, decided_at: string, stands: boolean, by_viewer: boolean } | null,
    account_change: { from: string[], to: string[], by: { user_id: string, name: string | null, email: string | null } | null, at: string | null } | null,
    attestations: { attestation_id: string, user: { user_id: string, name: string | null, email: string | null }, decision: "approved" | "rejected" | "withdrawn", comment: string | null, source: "app" | "email_link" | "api" | "mcp", decided_at: string, withdrawn_at: string | null, step: number | null, stage: "pre" | "final" | null, on_behalf_of: { user_id: string, name: string | null, email: string | null } | null }[],
    viewer: { may_approve: boolean, may_reject: boolean, reason: string | null, acts_for?: string, may_withdraw: boolean, may_resubmit: boolean }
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
    "supplier_invoice_id": "0e9c…",
    "required": true,
    "satisfied": false,
    "blocked": false,
    "approved_at": null,
    "approved_by": null,
    "approved": [],
    "remaining": [
      {
        "user_id": "3f0c…",
        "name": "Anna Ek",
        "email": "anna@example.se",
        "limit_sek": null,
        "stands_in_for": null
      }
    ],
    "amount_sek": 12500,
    "steps": 1,
    "approvals_needed": 1,
    "needs_covering": true,
    "stage": null,
    "pre_attest": [],
    "acts_for": null,
    "latest_rejection": null,
    "account_change": null,
    "attestations": [],
    "viewer": {
      "may_approve": false,
      "may_reject": false,
      "reason": "registrant",
      "may_withdraw": false,
      "may_resubmit": false
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/supplier-invoices/{id}/bank-entered`

**Mark a supplier invoice as entered in the internet bank ("inlagd i banken"), or clear the mark.**
`scope:suppliers:write · risk:low · idempotent · dry-run · reversible`

Records that the payment was entered in the bank by hand, so the invoice stops showing as waiting to be paid. A mark, not a payment: it books nothing and changes no amount or status; the payment is still recorded by :mark-paid or the bank match, and the mark clears itself when one of those lands. entered=true needs an unpaid, payable invoice (approved, overdue, partially_paid, and registered where the company has no attest step: kontantmetoden, or no attest policy on; never a credit note); entered=false clears it in any status. Marking an already marked invoice keeps the first timestamp. Idempotent. Dry-runnable.

**Use when:** The user paid the invoice by typing it into the internet bank (not through a betalfil) and wants the list to say so until the bank transaction arrives.
**Do not use for:** Recording the payment itself (POST /supplier-invoices/{id}/mark-paid) or payment batches (betalfil).

**Pitfalls:**
- A registered invoice still waiting for attest (faktureringsmetoden with the attest policy on), a paid or credited invoice, or a credit note, answers 400 SI_BANK_ENTERED_NOT_PAYABLE with details.currentStatus.
- details.reason race means a payment landed between the read and the write: reload.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ entered: boolean }
```

Example request:
```json
{
  "entered": true
}
```

Response `200`:
```ts
{
  data: { supplier_invoice_id: string, bank_entered_at: string | null },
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
    "supplier_invoice_id": "3b4c…",
    "bank_entered_at": "2026-09-06T10:00:00.000Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/supplier-invoices/{id}/book`

**Book a registered supplier invoice that was registered without a verifikat (the deferred Bokför step).**
`scope:suppliers:write · risk:high · idempotent · dry-run`

For companies with defer_invoice_booking=true (Registrera men bokför inte): POST /supplier-invoices registers the invoice without posting anything, and this step posts the registration verifikat afterwards (Debit cost accounts per line + 2641 ingående moms, or fiktiv moms for reverse charge; Credit 2440 Leverantörsskulder; periodiserade lines on 17xx or 29xx with their schedules). Dated on the invoice date. An upplupen kostnad (29xx line) books each month of its period on the last day of that month right after; a month that cannot take the entry refuses the booking with SI_ACCRUED_COST_PERIOD_LOCKED before anything is posted. The invoice is claimed with a compare-and-set, so a concurrent book, payment or credit cancels this entry instead of double-posting. The retained source document is anchored to the verifikat. Idempotent. Dry-runnable: the dry run previews the exact lines and writes nothing.

**Use when:** A supplier invoice is registered, approved or overdue, has no registration_journal_entry_id, and the company books supplier invoices in a separate step (defer_invoice_booking).
**Do not use for:** Paid or partially paid invoices (a payment books the registration first through this step; a kontantmetoden payment books the whole invoice), credit notes, or any supplier invoice under kontantmetoden (booked at payment via :mark-paid).

**Pitfalls:**
- An invoice that already has a registration_journal_entry_id answers 400 SI_BOOK_ALREADY_BOOKED.
- Status other than registered, approved or overdue answers 400 SI_BOOK_INVALID_STATUS with details.currentStatus.
- Under kontantmetoden answers 400 SI_BOOK_CASH_METHOD.
- An invoice without rows (typically one imported from another system) answers 409 SI_BOOK_NO_ROWS, on a dry run too: the registration books the cost and the moms from the rows, and no cost account or moms is guessed. Rows cannot be added to a registered invoice, and putting it right depends on what the API cannot see (an imported verifikat that may already book its cost, its currency, payments prepared for it): do not delete it to create it again on your own, ask the user to contact support.
- A locked or closed period, or an invoice date on or before the company lock date (bookkeeping_locked_through), answers 400 PERIOD_LOCKED with details.reason, details.fiscal_period_id and details.invoice_date. Nothing is generated, so no voucher number is spent: unlock the period (only if the user asked for that correction) and retry.
- An invoice date in the räkenskapsår right after the latest one, at most three months ahead, creates that year with the booking (the dry run names it in journal_entry.opens_fiscal_year), unless the latest is the company's first, is shorter than twelve months and can be extended. Any other date without an open fiscal year answers 400 SI_BOOK_NO_FISCAL_PERIOD.
- Booking does not attest the invoice: :approve is a separate step and may come before or after.
- Settling an unbooked invoice (mark-paid, a bank match, a samlingsbetalning, a link to an existing verifikat) runs this step first and refuses the payment with its code when it refuses: there is no need to call it before paying, and no way to pay around it.
- An invoice moved to another supplier (POST /supplier-invoices/{id}/change-supplier) between this step's read and its claim answers 409 SI_SUPPLIER_CHANGED with details.supplier_id: the verifikat named the old supplier and is cancelled, its number documented as a gap, and the invoice stays unbooked. Read it again and retry.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: {
    supplier_invoice: { id: string, handle?: string, arrival_number: number | null, supplier_invoice_number: string | null, status: string, invoice_date: string, due_date: string | null, currency: string, total: number, registration_journal_entry_id: string | null },
    journal_entry_id: string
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
    "supplier_invoice": {
      "id": "3b4c…",
      "arrival_number": 118,
      "supplier_invoice_number": "55012",
      "status": "approved",
      "invoice_date": "2026-09-03",
      "due_date": "2026-10-03",
      "currency": "SEK",
      "total": 6250,
      "registration_journal_entry_id": "6d7e…"
    },
    "journal_entry_id": "6d7e…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/supplier-invoices/{id}/change-supplier`

**Move an unpaid, unattested supplier invoice to another supplier, correcting the registration verifikat's text inline.**
`scope:suppliers:write · risk:high · idempotent · dry-run · reversible`

Byt leverantör: for a supplier invoice registered on the wrong supplier. Only while nothing has been decided on it: unsettled (registered or overdue), nothing paid, not attested (no attest mark and no approval in the attest round), no payment file, bank payment or "inlagd i banken" mark under way, never a credit note or a självfaktura. The new supplier must be of the same kind (svensk, EU, utanför EU), since the kind decides how the moms is booked, and must not already hold a live invoice with the same number. A posted registration verifikat names the supplier in its text (the motpart, BFL 5 kap 7 §): the text is corrected inside the same verifikat through the inline rättelse, logged with who and when (BFL 5 kap 5 § and 9 §), which only an open, unlocked period takes. Amounts, accounts, lines and dates do not change. The payee check follows the new supplier's card from then on. Idempotent. Dry-runnable: the preview carries the new verifikat text.

**Use when:** A supplier invoice was registered on the wrong supplier (a similar name, a mismatched bank account in the payee alert) and is not yet attested or paid.
**Do not use for:** Attested, paid or credited invoices, a verifikat in a closed or locked period, or a supplier of another kind: credit the invoice (accounted_credit_supplier_invoice) and register its inbox item again on the right supplier. Not for correcting the supplier card itself (accounted_update_supplier).

**Pitfalls:**
- An attested invoice answers 409 SI_CHANGE_SUPPLIER_ATTESTED: an attest is never moved to another payee.
- A payment recorded, or a paid or credited status, answers 409 SI_CHANGE_SUPPLIER_NOT_UNPAID; a payment file, bank payment or the inlagd-i-banken mark answers 409 SI_CHANGE_SUPPLIER_PAYMENT_UNDER_WAY.
- A new supplier of another kind answers 409 SI_CHANGE_SUPPLIER_OTHER_KIND; one already holding the number answers 409 SI_CHANGE_SUPPLIER_DUPLICATE_NUMBER with details.existing.
- A registration verifikat in a closed or locked period, or behind the lock date, answers 409 SI_CHANGE_SUPPLIER_PERIOD_LOCKED, also when its text needs no correction: past a lock only a credit and a new registration correct it.
- A payment or credit that lands between staging and approval answers the refusal the approval reads: 409 SI_CHANGE_SUPPLIER_NOT_UNPAID (an attest: SI_CHANGE_SUPPLIER_ATTESTED).
- The move is one database transaction on the locked invoice, the verifikat text included. A change to the invoice after the approval read it answers 409 SI_CHANGE_SUPPLIER_CONFLICT (read the invoice again and stage anew); a payment row, approval, payment file or bank payment committed before the move answers its own refusal. Every refusal leaves the invoice on its supplier and the verifikat text as it was. A write that comes after the move meets the invoice on the new supplier: a payment file, a payment recorded by mark-paid or a bank match, a Bokför of the registration or a credit, worked out for the old supplier, is refused (409 SI_BATCH_PAYEE_CHANGED, 409 SI_SUPPLIER_CHANGED). A bank payment order checks its payee against the account the invoice states or the new supplier's card. An approval or the inlagd-i-banken mark carries no supplier and lands on the new one.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ supplier_id: string }
```

Example request:
```json
{
  "supplier_id": "7a8b…"
}
```

Response `200`:
```ts
{
  data: {
    supplier_invoice_id: string,
    supplier_id: string,
    previous_supplier_id: string,
    changed: boolean,
    corrected_journal_entry_id: string | null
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
    "supplier_invoice_id": "3b4c…",
    "supplier_id": "7a8b…",
    "previous_supplier_id": "1c2d…",
    "changed": true,
    "corrected_journal_entry_id": "6d7e…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/supplier-invoices/{id}/credit`

**Issue a credit note for a supplier invoice.**
`scope:suppliers:write · risk:high · idempotent · dry-run`

Creates a kreditfaktura that reverses the whole original supplier invoice. When the original reached the ledger the reversing JE is posted on the credit note's date (Debit 2440 / Credit expense + Credit 2641). The original status flips to `credited`; periodisering schedules on it stop. With inbox_item_id (a supplier's credit note in the inbox) the credit note carries that document's date, number and file as underlag, and the item is marked handled. Idempotent. Dry-runnable.

**Use when:** The supplier sent a credit note for a whole registered, approved, partially_paid or paid invoice (pass inbox_item_id when it is in the inbox), or you need to nullify such an invoice (a returned shipment, a vendor dispute resolution). Use dry-run to confirm the totals first.
**Do not use for:** A credit note for PART of an invoice (400 SI_CREDIT_PARTIAL: this always reverses the whole invoice). Editing line items on an unchanged invoice (use PATCH on `registered` SIs). Crediting an already-credited SI (409 SI_CREDIT_ALREADY_CREDITED); undo a credit with POST /supplier-invoices/{id}/uncredit.

**Pitfalls:**
- Idempotency-Key is mandatory.
- An invoice with a bank payment order that is signed or being signed returns 409 SI_BANK_PAYMENT_UNDER_WAY, also under dry-run: the bank still pays it. Cancel the order first; once the money has left, match its bank row to the invoice instead.
- The credit note is dated credit_date, else the inbox item's credit note date, else today (Stockholm). That date must fall in an open fiscal period: a locked one returns 400 SI_CREDIT_PERIOD_LOCKED and is never re-dated for you.
- With inbox_item_id the credit note must be from the invoice's supplier and for its whole total in its currency: otherwise 400 SI_CREDIT_PARTIAL or SI_CREDIT_DOCUMENT_MISMATCH (details carry both totals). A credit_date or document date before the invoice date is a 400 VALIDATION_ERROR.
- The reversal is built from the invoice's stored rows. Rows that do not add up to the invoice total, or no rows at all (typically an invoice imported from another system), return 409 SI_CREDIT_ROWS_MISMATCH with details.rows_payable_sek and details.invoice_payable_sek, on a dry run too and before anything is written. Do not retry: book the credit note as a verifikat of its own (debit 2440 by the invoice total, credit the cost accounts and 2641), then settle a still unpaid invoice against that verifikat in the app or with the MCP tool accounted_link_supplier_invoice_to_voucher.
- Cash basis (kontantmetoden): an unpaid original gets no reversing JE; recognition waits for the refund. The credit-note row is still created so the AP audit trail stays consistent.
- An original that is not in the books is booked first, on its own invoice date, and then reversed by the credit: one registered without a verifikat (defer_invoice_booking), and one whose registration was reversed. The dry run says would_book_original_first. When that booking is refused the credit is refused before anything is written (400 SI_CREDIT_ORIGINAL_PERIOD_LOCKED or SI_CREDIT_ORIGINAL_BOOK_FAILED).
- The original SI is flipped to `credited` regardless of how much of it was already paid; reconcile the bank refund via the transactions endpoints.
- An SI moved to another supplier (POST /supplier-invoices/{id}/change-supplier) while it was credited returns 409 SI_SUPPLIER_CHANGED with details.supplier_id: the credit note named the old supplier, so it is taken back: its verifikat reversed and the credit note marked reversed, or, when no verifikat was posted, the credit note removed. A registration of the original booked first stands (details.registration_journal_entry_id). Read the SI again and retry; a credit note from an inbox item read as the old supplier's then answers SI_CREDIT_DOCUMENT_MISMATCH.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  credit_date?: string,
  supplier_credit_note_number?: string,
  document_id?: string,
  inbox_item_id?: string
}
```

Example request:
```json
{
  "inbox_item_id": "1b2c…"
}
```

Response `200`:
```ts
{
  data: {
    credit_note_id: string,
    original_id: string,
    arrival_number: number,
    supplier_invoice_number: string | null,
    invoice_date: string,
    registration_journal_entry_id: string | null,
    document_id: string | null,
    inbox_item_id: string | null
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
    "credit_note_id": "4d2a…",
    "original_id": "0e9c…",
    "arrival_number": 43,
    "supplier_invoice_number": "K-10045",
    "invoice_date": "2026-09-18",
    "registration_journal_entry_id": "9c2f…",
    "document_id": "4f1c…",
    "inbox_item_id": "1b2c…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/supplier-invoices/{id}/items/{itemId}`

**Move one supplier-invoice line to another account, correcting the registration verifikat inline.**
`scope:suppliers:write · risk:high · idempotent · dry-run · reversible`

Changes the account of one line on an unsettled supplier invoice (registered, approved, overdue). When the invoice has a posted registration verifikat, the same verifikat is corrected inside itself through the inline rättelse (the old line is struck and replaced, split when the verifikat carries one line per account), logged with who and when (BFL 5 kap 5 §); that is only allowed in an open, unlocked period. Without a verifikat only the line changes. A standard BAS account missing from the chart is added. Idempotent. Dry-runnable: the preview carries the planned rättelse lines.

**Use when:** A supplier invoice line was booked on the wrong cost account (e.g. 6580 instead of 6550) and the period is still open.
**Do not use for:** Settled invoices (paid, credited), locked or closed periods (storno through POST /journal-entries/{id}/reverse and a new verifikat), or changing amounts or VAT.

**Pitfalls:**
- A settled invoice answers 409 SI_ITEM_ACCOUNT_SETTLED.
- A locked or closed period answers 409 JOURNAL_RATTELSE_PERIOD_LOCKED: past a lock, storno is the only lawful correction.
- When the verifikat was already corrected by hand and holds no matching line on the old account, the answer is 409 SI_ITEM_ACCOUNT_NO_MATCHING_LINE and nothing changes.
- A foreign-currency line moves the kronor the registration booked (the line at the invoice's stored rate); an invoice without that rate answers 409 SI_ITEM_ACCOUNT_FX_RATE_UNKNOWN and nothing changes.
- A line on an invoice under a VAT registration in another country cannot move to an account the Swedish VAT return reads (400 SI_VAT_REGISTRATION_SWEDISH_ACCOUNT). Where the company owes that VAT itself, a line cannot move to or from 3740, whose rounding carries none (400 SI_VAT_REGISTRATION_ROW_VAT).
- A line moved to leasing or hire of a personbil (5615, 5820) with more than half its VAT deducted (ML 13 kap. 22 §) is still moved, and the answer (and the dry run) carries meta.warnings PERSONBIL_VAT_ABOVE_HALF: show the user its text, which says when the full VAT is right.
- account_number is a STRING ("6550"), never a number.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `itemId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ account_number: string }
```

Example request:
```json
{
  "account_number": "6550"
}
```

Response `200`:
```ts
{
  data: { changed: boolean, corrected?: boolean },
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
    "changed": true,
    "corrected": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/supplier-invoices/{id}/mark-paid`

**Record a payment against a supplier invoice.**
`scope:suppliers:write · risk:medium · idempotent · dry-run`

Books the payment journal entry (Debit 2440 / Credit the payment account under accrual; or Debit expense + Debit 2641 / Credit the payment account under cash) and flips the SI status to `paid` (full settlement) or `partially_paid`. The payment account is `payment_account` when supplied, otherwise 1930 Företagskonto. A booking failure leaves the SI unchanged. Idempotent. Dry-runnable.

**Use when:** You paid a registered or approved leverantörsfaktura through a channel other than the synced bank flow. For bank-matched payments use POST /transactions/{id}/match-supplier-invoice instead: that path also reconciles the bank line.
**Do not use for:** Refunding a payment (the public API does not expose unmark-paid; credit the SI instead). Paying a credited or already-paid SI (returns 409 SI_PAID_ALREADY). Paying a credit note (returns 400 SI_PAID_NOT_PAYABLE with details.reason credit_note).

**Pitfalls:**
- Idempotency-Key is mandatory.
- amount above what the SI still owes returns 400 MATCH_SI_AMOUNT_EXCEEDS_REMAINING with details.remaining_amount and details.excess, and books nothing. Issue a credit note via :credit for over-billing, or book a refund through the transactions endpoints.
- payment_date after today (Swedish calendar day) returns 400 PAYMENT_DATE_IN_FUTURE: a payment is booked on the day the money moved.
- payment_date must fall in an open fiscal period: locked period returns 400 SI_PAID_PERIOD_LOCKED.
- Foreign-currency SIs under accrual: amount is in the invoice currency and the verifikat is in SEK. The SEK cleared off 2440 is read from the ledger (the registration verifikat minus earlier payments), never computed by the caller; an SI with no registration verifikat (migrated) clears at its own exchange_rate, and one with no rate either returns 400 SI_FX_RATE_MISSING. State what the payment cost in SEK with amount_sek (the SEK that left the payment account; the difference to the cleared SEK books on 3960 gain / 7960 loss) or with exchange_rate_difference (cleared SEK minus paid SEK; 0 for none). One of the two is required, not both.
- Foreign-currency SI whose linked vouchers contradict each other (a batch voucher shared with another invoice, payment rows that do not add up to paid_amount, a registration or payment voucher reversed with no single correction), or whose 2440 balance is more than 10% away from remaining_amount x exchange_rate (reason ledger_rate_mismatch: the registration was corrected for something other than the rate), or whose history is longer than one request resolves (reason ledger_history_too_long: more than 50 payment rows or 20 storno hops), returns 409 SI_PAID_SEK_UNRESOLVED with details.reason and books nothing. Check the SEK against the ledger and resend with explicit SEK lines.
- Kontantmetoden company paying an SI that was registered on 2440 (booked at receipt, before a switch of method): the payment clears 2440 like under faktureringsmetoden, so a foreign-currency one needs amount_sek or exchange_rate_difference too. Only an SI never registered gets the cash entry (expense + ingående moms at payment).
- Faktureringsmetoden with defer_invoice_booking (Registrera men bokför inte): an SI registered without its verifikat is booked first by the :book step (Debit cost + 2641 / Credit 2440, dated on the invoice date, periodiseringar included), then the payment clears that 2440. registration_journal_entry_id in the response names it, and the dry run returns it as registration_journal_entry. When the book step refuses (invoice date in a locked period PERIOD_LOCKED, no fiscal year SI_BOOK_NO_FISCAL_PERIOD, a locked accrual month SI_ACCRUED_COST_PERIOD_LOCKED, a partially paid SI SI_BOOK_INVALID_STATUS, an SI without rows 409 SI_BOOK_NO_ROWS), the payment is refused with that code, details.registration_first is true, and nothing is booked.
- 409 VOUCHER_POSTED_NOT_LINKED: the books already hold a payment verifikat for the supplier invoice that it does not name (details.journal_entry_id, details.voucher). Nothing more is booked, under dry-run and with `force: true` too: link it (MCP accounted_link_supplier_invoice_to_voucher, or Koppla in the app) or reverse it (POST /journal-entries/{id}/reverse) first. When a payment row of the invoice already names it, the payment stopped before the invoice counted it: reverse it, since a link answers LINK_SI_VOUCHER_ALREADY_LINKED; the storno keeps the earlier payments.
- 409 PAYMENT_ALREADY_RECORDED: an `amount` equal to a payment with the same payment_date already on the SI. Two equal part payments in one day can both be real, so it is a question: details names the payment on file (journal_entry_id, voucher, amount, recorded_at). When an earlier call got no answer, that is the payment it booked, so stop there. When this is another payment, resend with `expected_journal_entry_id` set to details.journal_entry_id and a fresh Idempotency-Key; `force: true` does not answer it. Also evaluated under dry-run. A payment booked beside another this way is recorded in behandlingshistorik.
- A failure while booking changes nothing: a voucher left without its payment row or status is cancelled and its number documented as a gap (500 SI_PAID_FAILED). Retry the call.
- An SI moved to another supplier (POST /supplier-invoices/{id}/change-supplier) between this request's read and its write returns 409 SI_SUPPLIER_CHANGED with details.supplier_id and records no payment: its verifikat named the old supplier and is cancelled, its number documented as a gap. Read the SI again and retry.
- Cash basis (kontantmetoden) recognizes the expense + ingående moms HERE, not at :create.
- Cash basis: the generated entry books the SI's rows (cost per account, ingående moms per rate). An SI never booked (no registration verifikat) that has no rows, typically one imported from another system, returns 409 SI_CASH_NO_ROWS and books nothing, on a dry run too: no cost account or moms is guessed. Send your own `lines`, or book the payment as a verifikat of its own and link the SI to it with the MCP tool accounted_link_supplier_invoice_to_voucher or in the app (this API has no link endpoint).
- Cash basis + öresavrundning: a SEK invoice with ore_rounding on and an öre-bearing total is paid in whole kronor, so the generated entry credits the payment account with the rounded amount and books the residual on 3740 (no VAT). amount, paid_amount and remaining_amount stay in exact öre. Invoices whose rounding is already an invoice row on 3740 have a whole-krona total and are unaffected.
- payment_account picks the BAS account credited for the payment (the company's primary bank account when omitted, on both the accrual and the cash path). It must be active in the chart of accounts: an unknown or deactivated account returns 400 ACCOUNTS_NOT_IN_CHART and books nothing. It must be a balance-sheet account (BAS class 1-2) other than 2440 (the debt it clears), 1510 (kundfordringar), the 26xx VAT accounts and årets resultat (2099, 2069): any other account, such as the resultatkonto 3740, returns 400 SI_PAID_ACCOUNT_NOT_ALLOWED and books nothing, also when `lines` are sent. 19xx bank or kassa is the ordinary choice, but 1630 (betald via skattekontot) and 2893 / 2018 / 2820 (someone else paid, utlägg) are equally valid, so choosing a balance-sheet account that does not represent where the money actually came from is still the caller's error to avoid. To settle against any other account (an ackord on 3995 or a set-off against 1510, for example), send explicit `lines` and leave payment_account out. Unlike the dashboard dialog, this endpoint does not read the company's last-used payment account: omitting the field always means the primary bank account.
- An invoice with a bank payment order that is signed or being signed (awaiting_signature, awaiting_second_signer, accepted) returns 409 SI_BANK_PAYMENT_UNDER_WAY, also under dry-run and with no force: the bank still pays it. Let that payment settle the invoice, or cancel the order first; once the money has left, match its bank row to the invoice instead.
- Duplicate-payment guard: on a full settlement, if a business bank transaction of the same amount around payment_date carries the supplier name (first distinctive token, so abbreviated bank text such as "HI3G" for Hi3G Access AB counts), returns 409 SI_PAID_LIKELY_DUPLICATE with candidate transactions. A candidate with match_reason `already_booked` is a bank row that is ALREADY a verifikat: do not pay the invoice, correct the double booking instead. Retry with `force: true` only after the user confirms, and with a fresh Idempotency-Key (the original is body-hash bound). Also evaluated under dry-run. A forced full settlement is recorded in behandlingshistorik together with the candidates the guard would have flagged.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  amount?: number,
  payment_date?: string,
  exchange_rate_difference?: number,
  amount_sek?: number,
  notes?: string,
  force?: boolean,
  expected_journal_entry_id?: string,
  payment_account?: string,
  lines?: { account_number: string, debit_amount?: number, credit_amount?: number, line_description?: string, dimensions?: Record<string, string> }[]
}
```

Example request:
```json
{
  "payment_date": "2026-05-13"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    status: "paid" | "partially_paid",
    total: number,
    paid_amount: number,
    remaining_amount: number,
    paid_at: string | null,
    payment_journal_entry_id: string | null,
    registration_journal_entry_id: string | null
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
    "id": "0e9c…",
    "status": "paid",
    "total": 1250,
    "paid_amount": 1250,
    "remaining_amount": 0,
    "paid_at": "2026-05-13",
    "payment_journal_entry_id": "7b3a…",
    "registration_journal_entry_id": "5d1f…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/supplier-invoices/{id}/reject`

**Reject (neka) the attest of a supplier invoice that waits for it, with an optional comment.**
`scope:suppliers:write · risk:low · idempotent · dry-run`

Records the rejection and its comment in the attest trail as the API key's user. The attest round starts over: approvals given so far no longer count, and the attest mail's links for the invoice stop working. The invoice stays registered (or overdue past its due date); nothing is booked or paid. Whoever may approve at some step may reject: with the attest policy on its attesters and förattestants and their substitutes, not the registrant unless the policy allows it. Idempotency-Key is mandatory: a replay answers the first call. Dry-runnable.

**Use when:** An attester does not accept the invoice (wrong amount, not ordered, wrong supplier) and the registrant should look again.
**Do not use for:** Withdrawing a booked invoice (POST /supplier-invoices/{id}/credit) or deleting an unbooked one.

**Pitfalls:**
- ATTEST_NOT_PENDING: the invoice is already attested or settled.
- ATTEST_NOT_ALLOWED: the attest policy does not let this user decide on the invoice.
- FORBIDDEN: no attest policy governs the invoice and this user does not keep the books (details.reason read_only or not_member).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ comment?: string | null }
```

Example request:
```json
{
  "comment": "Fel belopp, kontakta leverantören."
}
```

Response `200`:
```ts
{
  data: { supplier_invoice_id: string, attestation_id: string, status: string },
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
    "supplier_invoice_id": "0e9c…",
    "attestation_id": "9a1b…",
    "status": "registered"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/supplier-invoices/{id}/self-billing-pdf`

**Download the self-billing invoice (självfaktura) PDF.**
`scope:suppliers:read · risk:low · idempotent`

Returns the self-billing invoice the company issued in the supplier's name as application/pdf: "Självfakturering", the number from the company's own series, both parties, the agreement and the acceptance clause. A credit note of one renders as its kreditfaktura.

**Use when:** You need the document of a self-billing invoice (is_self_billed=true) to send to the supplier or archive outside Accounted.
**Do not use for:** An ordinary supplier invoice: its document is the supplier's own, in the document archive (document_id). That answers 404.

**Pitfalls:**
- Only for is_self_billed=true; any other supplier invoice answers 404 SI_NOT_FOUND.
- Rendered from the parties frozen at issue, so later changes to the supplier card or the company settings do not change it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200` (`application/pdf`).

---

### `POST /api/v1/companies/{companyId}/supplier-invoices/{id}/uncredit`

**Undo the credit of a supplier invoice ("Ångra kreditering"): storno the credit note's verifikat and restore the invoice.**
`scope:suppliers:write · risk:high · idempotent · dry-run`

For an original supplier invoice with status credited: posts a storno cancelling the live credit note's verifikat (dated on that verifikat's date, never an edit or delete), marks the credit note reversed (the row is kept for the archive and the ankomstnummer series), and restores the original's status and remaining amount from its payments (paid, partially_paid, overdue, approved when it was attested, else registered, where it waits for attest again). The periodiseringar the credit ended are planned again from the lines of the invoice, the months that have begun booked at once; what could not be planned or booked comes back in warnings. The invoice can be credited again afterwards. An original that is not credited is an idempotent no-op (changed=false); a credit note's own id is refused. Dry-runnable: the preview names the storno and the restored status.

**Use when:** A supplier invoice was credited by mistake and the credit should be taken back.
**Do not use for:** Crediting an invoice (POST /supplier-invoices/{id}/credit), deleting an unbooked invoice (DELETE /supplier-invoices/{id}) or reversing an arbitrary verifikat.

**Pitfalls:**
- Pass the ORIGINAL invoice id, not the credit note's: a credit note's id answers 400 SI_UNCREDIT_CREDIT_NOTE, on a dry run too. details.credited_invoice_id names its original; when it is null the credit note is linked to none and its credit cannot be undone here, so ask the person instead of picking an original. A credit note whose details.credit_note_status is reversed is already undone.
- The credit's standing verifikat (the credit note's own, or the rättelse of it when it was corrected) must lie in an open, unlocked period: otherwise the dry run answers 400 PERIOD_LOCKED and the commit 409 TARGET_PERIOD_LOCKED or TARGET_PERIOD_CLOSED.
- Once the underlag the credit released is booked again (another live supplier invoice, or a posted verifikat holding a copy), the undo answers 409 SI_UNCREDIT_REGISTERED_AGAIN with details.supplier_invoice_id or details.journal_entry_id: undone, the credit would book the purchase twice.
- A credit verifikat already reversed by hand is fine: the row cleanup still runs and reversal_entry_id is null.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: {
    supplier_invoice: { supplier_invoice_id: string, arrival_number: number | null, supplier_invoice_number: string | null, status: string, invoice_date: string, due_date: string | null, currency: string, total: number, remaining_amount: number | null, registration_journal_entry_id: string | null },
    reversal_entry_id: string | null,
    reversed_credit_note_id: string | null,
    changed: boolean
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
    "supplier_invoice": {
      "supplier_invoice_id": "3b4c…",
      "arrival_number": 118,
      "supplier_invoice_number": "55012",
      "status": "approved",
      "invoice_date": "2026-09-03",
      "due_date": "2026-10-03",
      "currency": "SEK",
      "total": 6250,
      "remaining_amount": 6250,
      "registration_journal_entry_id": "6d7e…"
    },
    "reversal_entry_id": "9a8b…",
    "reversed_credit_note_id": "5c6d…",
    "changed": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/supplier-invoices/attest-policy`

**Read the company's attest policy for supplier invoices.**
`scope:suppliers:read · risk:low · idempotent`

Whether the policy is on, the amount in SEK from which attest is required (null = every invoice), the attesters with their limits in SEK (limit_sek, null = no limit), mode any (one attester is enough) or all (every attester who may attest the invoice), whether the person who registered an invoice may attest it, and two_step_from_sek: from that amount two different attesters must approve. Below it one approval by an attester whose limit covers the invoice is enough; at or above it two, at least one with a covering limit, in any order. Ordered steps: with förattest (pre_attesters, project_attesters per project code of dimension 6) every project on an invoice's lines first needs one approval by its attesters (lines without a project of their own by pre_attesters), and only then do the attesters attest; one person's approval counts once per invoice, so a förattestant does not also attest it. substitutes: while a period runs, the substitute attests wherever the attester may, as them. supplier_rules: a supplier set to always needs attest on every invoice whatever the amount, one set to never on none; every other supplier follows threshold_amount. With the policy on, an invoice that needs attest is left out of bank payments and payment files until the policy is satisfied. Kontantmetoden has no attest step and the policy does not apply there.

**Use when:** Before attesting or preparing payments: who may attest, and why an invoice waits.
**Do not use for:** Where one invoice's attest stands (GET /supplier-invoices/{id}/attestations).

**Pitfalls:**
- A company that never saved a policy answers enabled false with no attesters.
- With levels on (a limit or two_step_from_sek), an attest through an API key is capped by the lower of the key user's limit and the key's unattended ceiling.
- A company without förattest and substitutes answers pre_attesters [], project_attesters [] and substitutes [].
- A company without rules per supplier answers supplier_rules [].

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    enabled: boolean,
    threshold_amount: number | null,
    mode: "any" | "all",
    attesters: { user_id: string, name: string | null, email: string | null, limit_sek: number | null }[],
    preparer_may_attest: boolean,
    two_step_from_sek: number | null,
    pre_attesters: { user_id: string, name: string | null, email: string | null }[],
    project_attesters: { project: string, project_name: string | null, attesters: { user_id: string, name: string | null, email: string | null }[] }[],
    supplier_rules: { supplier_id: string, supplier_name: string | null, rule: "always" | "never" }[],
    substitutes: { substitute_id: string, user: { user_id: string, name: string | null, email: string | null }, substitute: { user_id: string, name: string | null, email: string | null }, starts_on: string, ends_on: string, active: boolean }[],
    expense_claims: boolean,
    updated_at: string | null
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
    "enabled": true,
    "threshold_amount": 5000,
    "mode": "any",
    "attesters": [
      {
        "user_id": "3f0c…",
        "name": "Anna Ek",
        "email": "anna@example.se",
        "limit_sek": 50000
      },
      {
        "user_id": "8b2d…",
        "name": "Bo Lind",
        "email": "bo@example.se",
        "limit_sek": null
      }
    ],
    "preparer_may_attest": false,
    "two_step_from_sek": 100000,
    "pre_attesters": [],
    "project_attesters": [
      {
        "project": "P100",
        "project_name": "Kv. Eken",
        "attesters": [
          {
            "user_id": "5a7e…",
            "name": "Cecilia Berg",
            "email": "cecilia@example.se"
          }
        ]
      }
    ],
    "substitutes": [
      {
        "substitute_id": "1c4f…",
        "user": {
          "user_id": "8b2d…",
          "name": "Bo Lind",
          "email": "bo@example.se"
        },
        "substitute": {
          "user_id": "3f0c…",
          "name": "Anna Ek",
          "email": "anna@example.se"
        },
        "starts_on": "2026-12-21",
        "ends_on": "2027-01-06",
        "active": false
      }
    ],
    "updated_at": "2026-10-14T09:00:00.000Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PUT /api/v1/companies/{companyId}/supplier-invoices/attest-policy`

**Save the company's attest policy for supplier invoices.**
`scope:suppliers:write · risk:high · idempotent · dry-run · reversible`

Replaces the policy: enabled, threshold_amount (SEK, null = every invoice), mode any or all, the attesters (company members who may write, or viewers), preparer_may_attest, and optionally two_step_from_sek and limits (the attest limit per attester in SEK; both left as they are when left out), and optionally pre_attesters and project_attesters, the förattest that comes first (left as they are when left out), and optionally supplier_rules, always or never attest per supplier whatever the amount (left as they are when left out). With it on, POST /supplier-invoices/{id}/approve only accepts the attesters (not the registrant unless preparer_may_attest) whose approval can count under their limit, approved_at is set when the policy is satisfied, and payments leave an invoice out until then (attest_required). The policy and the limits are saved together. Owners and admins only. Idempotent. Dry-runnable.

**Use when:** Setting up or changing who attests supplier invoices.
**Do not use for:** Attesting an invoice (POST /supplier-invoices/{id}/approve).

**Pitfalls:**
- ATTEST_POLICY_NO_ATTESTERS: a policy that is on needs at least one attester.
- ATTEST_POLICY_ATTESTER_NOT_MEMBER: every attester must be a member who may write or a viewer; details.user_ids names the others. Someone the saved policy already names who has since left the company (or whose role no longer attests) is dropped instead, with their limit.
- ATTEST_PROJECT_NO_PRE_ATTESTER: with the policy on, a project whose only förattestants were dropped that way needs a new one (or the project removed); details.projects names them.
- ATTEST_POLICY_LIMIT_ONLY_FOR_LEAVER: with the policy on, the only attest limit belonged to someone dropped that way; set a limit for one of the attesters, or two_step_from_sek, and save again.
- ATTEST_POLICY_TWO_STEP_NEEDS_TWO: two_step_from_sek with the policy on needs at least two attesters.
- ATTEST_LIMIT_NOT_ATTESTER: a limit is for an attester; details.user_ids names the others.
- ATTEST_PROJECT_NOT_FOUND: a project in project_attesters is not a code of dimension 6; details.projects names them.
- ATTEST_SUPPLIER_NOT_FOUND: a supplier in supplier_rules is not one of the company's; details.supplier_ids names them.
- A supplier set to never needs no attest on any invoice, however large: its invoices go straight to payment.
- One person approves an invoice once: someone who is both förattestant and attester for an invoice gives one of the two, and the other step needs someone else.
- Keep at least one attester without a limit (null): an invoice above every limit has nobody whose approval covers it.
- FORBIDDEN: only an owner or admin saves the policy.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  enabled: boolean,
  threshold_amount: number | null,
  mode: "any" | "all",
  attesters: string[],
  preparer_may_attest?: boolean,
  two_step_from_sek?: number | null,
  limits?: { user_id: string, max_amount_sek: number | null }[],
  pre_attesters?: string[],
  project_attesters?: { project: string, attesters: string[] }[],
  supplier_rules?: { supplier_id: string, rule: "always" | "never" }[],
  expense_claims?: boolean
}
```

Example request:
```json
{
  "enabled": true,
  "threshold_amount": 5000,
  "mode": "any",
  "attesters": [
    "3f0c…",
    "8b2d…"
  ],
  "preparer_may_attest": false,
  "two_step_from_sek": 100000,
  "limits": [
    {
      "user_id": "3f0c…",
      "max_amount_sek": 50000
    },
    {
      "user_id": "8b2d…",
      "max_amount_sek": null
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    enabled: boolean,
    threshold_amount: number | null,
    mode: "any" | "all",
    attesters: { user_id: string, name: string | null, email: string | null, limit_sek: number | null }[],
    preparer_may_attest: boolean,
    two_step_from_sek: number | null,
    pre_attesters: { user_id: string, name: string | null, email: string | null }[],
    project_attesters: { project: string, project_name: string | null, attesters: { user_id: string, name: string | null, email: string | null }[] }[],
    supplier_rules: { supplier_id: string, supplier_name: string | null, rule: "always" | "never" }[],
    substitutes: { substitute_id: string, user: { user_id: string, name: string | null, email: string | null }, substitute: { user_id: string, name: string | null, email: string | null }, starts_on: string, ends_on: string, active: boolean }[],
    expense_claims: boolean,
    updated_at: string | null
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
    "enabled": true,
    "threshold_amount": 5000,
    "mode": "any",
    "attesters": [
      {
        "user_id": "3f0c…",
        "name": "Anna Ek",
        "email": "anna@example.se",
        "limit_sek": 50000
      },
      {
        "user_id": "8b2d…",
        "name": "Bo Lind",
        "email": "bo@example.se",
        "limit_sek": null
      }
    ],
    "preparer_may_attest": false,
    "two_step_from_sek": 100000,
    "updated_at": "2026-10-14T09:00:00.000Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/supplier-invoices/attest-substitutes`

**Name a substitute for a supplier invoice attester for a period.**
`scope:suppliers:write · risk:high · idempotent · dry-run · reversible`

While the period runs (Stockholm dates, both days included, at most a year), substitute_user_id attests supplier invoices wherever user_id may, as them: in their place in the order (förattest or attest), with their limit. The decision is recorded as the substitute's, for the attester (on_behalf_of), and the attest mail and Att göra reach the substitute. An owner or admin names a substitute for anyone; anyone else only for themselves. Dry-runnable.

**Use when:** An attester will be away (vacation, leave) and invoices must still be attested.
**Do not use for:** Making someone an attester for good (PUT /supplier-invoices/attest-policy).

**Pitfalls:**
- ATTEST_SUBSTITUTE_NOT_MEMBER: both must be members whose attest can count; details.user_ids names the others.
- FORBIDDEN: only an owner or admin names a substitute for someone else.
- ATTEST_SUBSTITUTE_NO_POLICY: the company has never saved an attest policy.
- One person approves an invoice once: a substitute who already approved it in their own name cannot approve it again for the attester.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ user_id: string, substitute_user_id: string, starts_on: string, ends_on: string }
```

Example request:
```json
{
  "user_id": "8b2d…",
  "substitute_user_id": "3f0c…",
  "starts_on": "2026-12-21",
  "ends_on": "2027-01-06"
}
```

Response `200`:
```ts
{
  data: {
    substitute_id: string,
    user_id: string,
    substitute_user_id: string,
    starts_on: string,
    ends_on: string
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
    "substitute_id": "1c4f…",
    "user_id": "8b2d…",
    "substitute_user_id": "3f0c…",
    "starts_on": "2026-12-21",
    "ends_on": "2027-01-06"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/supplier-invoices/attest-substitutes/{id}`

**Remove a substitute for a supplier invoice attester.**
`scope:suppliers:write · risk:low · idempotent · dry-run`

Ends the substitution at once: the substitute no longer attests in the attester's place. What they attested stays. An owner or admin removes any; the attester who is away removes their own. Dry-runnable.

**Use when:** The attester is back early, or the substitute was named by mistake.
**Do not use for:** Changing who attests for good (PUT /supplier-invoices/attest-policy).

**Pitfalls:**
- ATTEST_SUBSTITUTE_NOT_FOUND: no such substitute in this company (or already removed).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: { substitute_id: string, removed: true },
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
    "substitute_id": "1c4f…",
    "removed": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/supplier-invoices/self-billing-drafts`

**List the self-billing drafts waiting to be issued.**
`scope:suppliers:read · risk:low · idempotent`

Returns every self-billing draft (självfaktura prepared without a number) of the company, oldest first: the supplier, the dates, the amounts the registration came to when the draft was saved, and whether an issue is running. A draft holds no number, no verifikat and no document until it is issued.

**Use when:** You prepared self-billing drafts and want to see which still wait to be reviewed and issued.
**Do not use for:** Issued self-billing invoices: they are supplier invoices with is_self_billed=true (GET /supplier-invoices).

**Pitfalls:**
- The amounts are as computed when the draft was saved. The preview document (GET /supplier-invoices/self-billing-drafts/{id}/pdf) and the issue compute them again from the stored registration.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    drafts: { id: string, handle?: string, supplier_id: string, supplier_name: string | null, invoice_date: string, due_date: string, currency: string, subtotal: number, vat_amount: number, total: number, self_billing_agreement_ref: string, issuing: boolean, created_by: string | null, created_at: string }[]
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
    "drafts": [
      {
        "id": "5d1e…",
        "supplier_id": "a8f1…",
        "supplier_name": "Exempel Energi AB",
        "invoice_date": "2026-12-04",
        "due_date": "2027-01-03",
        "currency": "SEK",
        "subtotal": 1000,
        "vat_amount": 250,
        "total": 1250,
        "self_billing_agreement_ref": "Flexavtal 2026",
        "issuing": false,
        "created_by": "9c0d…",
        "created_at": "2026-12-04T09:12:00Z"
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

### `POST /api/v1/companies/{companyId}/supplier-invoices/self-billing-drafts`

**Save a självfaktura as a draft, without a number, for a person to review and issue.**
`scope:suppliers:register|suppliers:write · risk:low · idempotent · dry-run · reversible`

Takes the body POST /supplier-invoices takes for a self-billing invoice (is_self_billed: true, no supplier_invoice_number) and saves it as a draft instead of issuing it. Every rule of the registration is checked now, so a saved draft can be issued as it stands; but no number is drawn from the self-billing series, no verifikat is posted and no document is archived until it is issued (POST /supplier-invoices/self-billing-drafts/{id}/issue). Deleting a draft leaves no gap in the series. Dry-runnable.

**Use when:** A billing system prepares self-billing invoices and a person should review each one (GET .../self-billing-drafts/{id}/pdf, stamped UTKAST) before it is issued.
**Do not use for:** Issuing a självfaktura at once (POST /supplier-invoices with is_self_billed: true) or registering a supplier's own invoice.

**Pitfalls:**
- is_self_billed must be true; any other body answers 400 VALIDATION_ERROR.
- The registration's own refusals answer here too: SI_SELF_BILL_AGREEMENT_MISSING, SI_SELF_BILL_PARTY_INCOMPLETE, SI_SELF_BILL_UNSUPPORTED, PERIOD_LOCKED and the rest of POST /supplier-invoices.
- A suppliers:register key may save and delete drafts; issuing one needs suppliers:write.
- The invoice date is the draft's invoice_date: the issue keeps it, so save the draft with the date it should be issued on.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  supplier_id: string,
  document_id?: string,
  supplier_invoice_number?: string,
  is_self_billed?: boolean,
  self_billing_agreement_ref?: string,
  invoice_date: string,
  due_date?: string,
  delivery_date?: string | "",
  currency?: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD",
  exchange_rate?: number,
  vat_treatment?: "standard_25" | "reduced_12" | "reduced_6" | "reverse_charge" | "export" | "exempt",
  reverse_charge?: boolean,
  reverse_charge_kind?: "eu_goods" | "eu_services",
  vat_registration_id?: string | null,
  registration_purchase?: "local_vat" | "local_reverse_charge" | "eu_acquisition" | "import" | null,
  payment_reference?: string,
  notes?: string,
  ore_rounding?: boolean,
  paid_with_private_funds?: boolean,
  employee_id?: string | null,
  claimant_name?: string,
  inbox_item_id?: string | null,
  payment_date?: string,
  default_dimensions?: Record<string, string>,
  vat_breakdown?: { vat_rate: 0 | 0.06 | 0.12 | 0.25 | number, vat_amount: number }[],
  items: { description: string, amount?: number, account_number: string, vat_rate?: 0 | 0.06 | 0.12 | 0.25 | number, vat_amount?: number, reverse_charge_rate?: number, reverse_charge_deduction_share?: number, apply_slp?: boolean, vat_code?: string, quantity?: number, unit?: string, unit_price?: number, accrual_period_start?: string | null, accrual_period_end?: string | null, accrual_balance_account?: string | null, dimensions?: Record<string, string> }[]
}
```

Example request:
```json
{
  "supplier_id": "a8f1…",
  "is_self_billed": true,
  "invoice_date": "2026-12-04",
  "items": [
    {
      "description": "Lokalhyra december",
      "amount": 1000,
      "account_number": "5010",
      "vat_rate": 0.25
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    supplier_id: string,
    supplier_name: string | null,
    invoice_date: string,
    due_date: string,
    currency: string,
    subtotal: number,
    vat_amount: number,
    total: number,
    self_billing_agreement_ref: string,
    issuing: boolean,
    created_by: string | null,
    created_at: string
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
    "id": "5d1e…",
    "supplier_id": "a8f1…",
    "supplier_name": "Exempel Energi AB",
    "invoice_date": "2026-12-04",
    "due_date": "2027-01-03",
    "currency": "SEK",
    "subtotal": 1000,
    "vat_amount": 250,
    "total": 1250,
    "self_billing_agreement_ref": "Flexavtal 2026",
    "issuing": false,
    "created_by": "9c0d…",
    "created_at": "2026-12-04T09:12:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/supplier-invoices/self-billing-drafts/{id}`

**Read one self-billing draft with the registration it holds.**
`scope:suppliers:read · risk:low · idempotent`

Returns the draft and, as `registration`, the body it was saved with: the same body POST /supplier-invoices takes for a self-billing invoice, which issuing registers.

**Use when:** You need the lines or fields a draft was saved with.
**Do not use for:** An issued self-billing invoice (GET /supplier-invoices/{id}).

**Pitfalls:**
- An issued or deleted draft answers 404 SI_SELF_BILL_DRAFT_NOT_FOUND: issuing removes the draft.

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
    supplier_id: string,
    supplier_name: string | null,
    invoice_date: string,
    due_date: string,
    currency: string,
    subtotal: number,
    vat_amount: number,
    total: number,
    self_billing_agreement_ref: string,
    issuing: boolean,
    created_by: string | null,
    created_at: string,
    registration: Record<string, unknown>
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
    "id": "5d1e…",
    "supplier_id": "a8f1…",
    "supplier_name": "Exempel Energi AB",
    "invoice_date": "2026-12-04",
    "due_date": "2027-01-03",
    "currency": "SEK",
    "subtotal": 1000,
    "vat_amount": 250,
    "total": 1250,
    "self_billing_agreement_ref": "Flexavtal 2026",
    "issuing": false,
    "created_by": "9c0d…",
    "created_at": "2026-12-04T09:12:00Z",
    "registration": {
      "supplier_id": "a8f1…",
      "is_self_billed": true,
      "invoice_date": "2026-12-04",
      "items": [
        {
          "description": "Lokalhyra december",
          "amount": 1000,
          "account_number": "5010",
          "vat_rate": 0.25
        }
      ]
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/supplier-invoices/self-billing-drafts/{id}`

**Delete a self-billing draft. No number was drawn, so the series keeps no gap.**
`scope:suppliers:register|suppliers:write · risk:low · idempotent · dry-run`

Removes a draft that has not been issued. Nothing was numbered, posted or archived for it. Idempotent. Dry-runnable.

**Use when:** A draft is wrong: delete it and save a corrected one.
**Do not use for:** An issued self-billing invoice: correct it with a credit note (POST /supplier-invoices/{id}/credit).

**Pitfalls:**
- A draft being issued right now answers 409 SI_SELF_BILL_DRAFT_BUSY.
- An issued or already deleted draft answers 404 SI_SELF_BILL_DRAFT_NOT_FOUND.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: { id: string, handle?: string, deleted: true },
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
    "id": "5d1e…",
    "deleted": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/supplier-invoices/self-billing-drafts/{id}/issue`

**Issue a self-billing draft: it takes its number from the series and is registered as a supplier invoice.**
`scope:suppliers:write · risk:medium · idempotent · dry-run`

Registers the draft exactly as POST /supplier-invoices registers a self-billing invoice: the number from the company's self-billing series (SF-001, SF-002, ...), the parties frozen as they are now, the registration verifikat (faktureringsmetoden) and the document archived as its underlag. The draft is then removed. Two issues of one draft never make two invoices: a second call while one runs answers 409 SI_SELF_BILL_DRAFT_BUSY, and a draft issued already answers that invoice with already_issued: true. Dry-runnable.

**Use when:** A person has reviewed the draft (its preview document) and it should be issued.
**Do not use for:** Changing a draft: delete it and save a corrected one.

**Pitfalls:**
- Needs suppliers:write: issuing draws the number and posts the verifikat.
- Every refusal of POST /supplier-invoices applies as of now (a locked period, a supplier card missing an address or VAT number): the draft stays and can be issued once it is fixed.
- The invoice date is the draft's invoice_date.
- An issued self-billing invoice is never deleted; correct it with a credit note.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: {
    draft_id: string,
    supplier_invoice_id: string,
    supplier_invoice_number: string | null,
    self_billing_number: number | null,
    status: string,
    document_id: string | null,
    registration_journal_entry_id: string | null,
    already_issued: boolean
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
    "draft_id": "5d1e…",
    "supplier_invoice_id": "0e9c…",
    "supplier_invoice_number": "SF-007",
    "self_billing_number": 7,
    "status": "registered",
    "document_id": "3b4c…",
    "registration_journal_entry_id": "7b3a…",
    "already_issued": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/supplier-invoices/self-billing-drafts/{id}/pdf`

**Download the preview of a self-billing draft (stamped UTKAST).**
`scope:suppliers:read · risk:low · idempotent`

Returns the draft as application/pdf: the självfaktura as it would print if it were issued now, with the parties as they are today, stamped UTKAST and with "Tilldelas vid utfärdande" where the number from the self-billing series will go.

**Use when:** A person reviews a self-billing draft before it is issued.
**Do not use for:** The document of an issued self-billing invoice: GET /supplier-invoices/{id}/self-billing-pdf.

**Pitfalls:**
- The registration is checked as it would be on issue: a draft that could not be issued now (a locked period, a supplier card missing its address or VAT number) answers that refusal instead of a document.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200` (`application/pdf`).

---

### `GET /api/v1/companies/{companyId}/supplier-payment-batches`

**List supplier payment batches (betalfiler), newest first, with settlement progress.**
`scope:suppliers:read · risk:low · idempotent`

Returns the company's payment batches, newest first, cursor-paginated: status, total, item count, how many member invoices are settled (derived from the live invoices), download count and the member supplier_invoice_ids. Pass next_cursor from the answer as cursor to get the next page; it is null on the last page.

**Use when:** Checking which betalfiler exist, whether one has been downloaded, or which invoices are already in an active batch.
**Do not use for:** The lines of one batch (GET /supplier-payment-batches/{id}).

**Pitfalls:**
- next_cursor rides in data (not meta): pass it back as ?cursor= until it is null.
- settled_count counts invoices with nothing left to pay, however they were settled; a created batch is not proof the bank executed it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `status` | query | `"created" \| "cancelled" \| "all"` | no | created (active), cancelled, or all (default). |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). |
| `cursor` | query | `string` | no | next_cursor from the previous page. Omit for the first page. |

Response `200`:
```ts
{
  data: {
    supplier_payment_batches: { supplier_payment_batch_id: string, handle?: string, format: "pain001" | "bg_lb", status: "created" | "cancelled", currency: string, total_amount: number, item_count: number, settled_count: number, msg_id: string, file_generated_at: string | null, download_count: number, created_at: string, cancelled_at: string | null, supplier_invoice_ids: string[] }[],
    next_cursor: string | null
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
    "supplier_payment_batches": [
      {
        "supplier_payment_batch_id": "5b0c…",
        "format": "pain001",
        "status": "created",
        "currency": "SEK",
        "total_amount": 12500,
        "item_count": 2,
        "settled_count": 0,
        "msg_id": "ACCOUNTED-5566778899-B5B0C1A2F",
        "file_generated_at": null,
        "download_count": 0,
        "created_at": "2026-09-25T09:00:00Z",
        "cancelled_at": null,
        "supplier_invoice_ids": [
          "9e2f…",
          "0a7d…"
        ]
      }
    ],
    "next_cursor": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/supplier-payment-batches`

**Create a supplier payment file (betalfil: pain.001, or an LB file for Svea Bank) for one or more supplier invoices.**
`scope:suppliers:write · risk:high · idempotent · dry-run`

Creates a payment batch: an immutable snapshot of one credit transfer per invoice (amount, payment date, the supplier's bankgiro / plusgiro / bank account, OCR or invoice-number reference) and the company's own bank details as debtor, with a pain.001 MsgId fixed at creation. The file takes the form the company's bank accepts (format: pain001, or bg_lb, Bankgirot's LB file, for Svea Bank, which takes no pain.001). Every invoice is re-read and re-checked inside one transaction, so an invoice settled or already batched meanwhile is refused. Books nothing and marks nothing paid. Download the file with GET /supplier-payment-batches/{id}/file and upload it in the bank, where the payments are signed; afterwards settle each invoice with mark-paid or bank matching. Idempotent. Dry-runnable.

**Use when:** The user wants to pay approved supplier invoices through their bank's file upload (typically the weekly or monthly payment run).
**Do not use for:** Marking invoices paid (POST /supplier-invoices/{id}/mark-paid), paying salaries (salary-runs/{id}/payment-file) or sending anything to the bank: this only produces the file.

**Pitfalls:**
- Money leaves the company's account once the file is uploaded and signed in the bank: preview first (POST /supplier-payment-batches/preview) and check amounts, payees and looks_paid (an invoice that may be paid already; the dry run's items carry it too).
- An invoice already in an active batch answers 409 SI_BATCH_DUPLICATE_INVOICE with details.invoices; resend with confirm_already_batched true only when paying it twice is intended, otherwise cancel the old batch.
- Incomplete company bank details answer 400 SI_BATCH_DEBTOR_INCOMPLETE; details.missing is iban, bic, org_number, swedbank_ids, nordea_signer_id, nordea_agreement_id or bankgiro. iban and bic concern the paying account, the company's primary bank account (the one salaries are booked on), named in details.account: fill in its IBAN or BIC under Inställningar → Fakturor, Bankkonton för kundfakturor. The rest are company settings: swedbank_ids means a Swedbank company lacks swedbank_signer_id or swedbank_corporate_pay_id, nordea_signer_id that a Nordea company lacks its Signer ID, nordea_agreement_id that it has the Signer ID but lacks its CCM agreement id, bankgiro that a Svea Bank company lacks the bankgiro its LB file is sent from.
- An ineligible invoice fails the whole request with 400 SI_BATCH_INELIGIBLE_INVOICE and a reason per invoice; amount above the remaining amount answers 400 SI_BATCH_AMOUNT_EXCEEDS_REMAINING.
- A Swedbank company (swedbank_signer_id set, or swedbank_ids missing) can only pay bank accounts in a file: a bankgiro or plusgiro payee is ineligible with reason swedbank_iso2_giro_payee. A Svea Bank company's LB file pays bankgiro and plusgiro only: a bank-account payee is ineligible with reason lb_bank_account_payee. Leave those invoices out (the preview already does) and create the batch with the rest.
- A payment_date in the past is moved to today (banks reject passed execution dates). Only SEK invoices; at most 100 per batch.
- Between two requests (dry run, then create) a supplier's bank details can change: pass expected_payees from the dry run's items (payee.fingerprint, amount) and create answers 409 SI_BATCH_PAYEE_CHANGED instead of paying a changed account. A staged MCP create is pinned this way automatically.
- An invoice moved to another supplier (POST /supplier-invoices/{id}/change-supplier) after create read it answers 409 SI_BATCH_PAYEE_CHANGED for that invoice, with or without expected_payees: its payee was worked out for the old supplier. Preview again and create the batch from the new preview.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  format?: "pain001" | "bg_lb",
  items: { supplier_invoice_id: string, amount?: number, payment_date?: string }[],
  confirm_already_batched?: boolean,
  expected_payees?: { supplier_invoice_id: string, payee_fingerprint: string, amount: number }[]
}
```

Example request:
```json
{
  "items": [
    {
      "supplier_invoice_id": "9e2f…"
    },
    {
      "supplier_invoice_id": "0a7d…",
      "amount": 5000
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    supplier_payment_batch_id: string,
    handle?: string,
    msg_id: string,
    format: "pain001" | "bg_lb",
    status: "created",
    currency: string,
    total_amount: number,
    item_count: number,
    created_at: string,
    file: { filename: string, download: string }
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
    "supplier_payment_batch_id": "5b0c…",
    "msg_id": "ACCOUNTED-5566778899-B5B0C1A2F",
    "format": "pain001",
    "status": "created",
    "currency": "SEK",
    "total_amount": 12500,
    "item_count": 2,
    "created_at": "2026-09-25T09:00:00Z",
    "file": {
      "filename": "betalfil_20260925_5b0c1a2f.xml",
      "download": "/api/v1/companies/{companyId}/supplier-payment-batches/{supplier_payment_batch_id}/file"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/supplier-payment-batches/{id}`

**Read one supplier payment batch (betalfil) with its lines and live settlement.**
`scope:suppliers:read · risk:low · idempotent`

Returns the batch, the company bank details it debits (as snapshotted at creation), and one line per invoice: amount, payment date, payee, reference, and the invoice's live status and remaining amount. file names the download filename, its content type and the v1 path that serves the file (available only while the batch is not cancelled).

**Use when:** Checking what a betalfil pays, or which of its invoices are settled.
**Do not use for:** Getting the file itself: GET /supplier-payment-batches/{id}/file.

**Pitfalls:**
- The payee and amount per line are the snapshot the file pays, even if the supplier's details changed since.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    supplier_payment_batch_id: string,
    handle?: string,
    format: "pain001" | "bg_lb",
    status: "created" | "cancelled",
    currency: string,
    total_amount: number,
    item_count: number,
    settled_count: number,
    msg_id: string,
    file_generated_at: string | null,
    download_count: number,
    created_at: string,
    cancelled_at: string | null,
    supplier_invoice_ids: string[],
    debtor: { name: string, iban: string, bic: string },
    items: { supplier_payment_batch_item_id: string, supplier_invoice_id: string, supplier_invoice_number: string | null, arrival_number: number | null, amount: number, payment_date: string, payee_name: string, payee: { type: "bankgiro" | "plusgiro" | "bank_account", label: string }, reference: { type: "ocr" | "invoice_number", value: string }, invoice_status: string | null, remaining_amount: number | null, settled: boolean }[],
    file: { filename: string, content_type: "application/xml" | "text/plain", available: boolean, download: string }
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
    "supplier_payment_batch_id": "5b0c…",
    "format": "pain001",
    "status": "created",
    "currency": "SEK",
    "total_amount": 12500,
    "item_count": 2,
    "settled_count": 0,
    "msg_id": "ACCOUNTED-5566778899-B5B0C1A2F",
    "file_generated_at": null,
    "download_count": 0,
    "created_at": "2026-09-25T09:00:00Z",
    "cancelled_at": null,
    "supplier_invoice_ids": [
      "9e2f…",
      "0a7d…"
    ],
    "debtor": {
      "name": "Testbolaget AB",
      "iban": "SE35 **** 0003",
      "bic": "ESSESESS"
    },
    "items": [
      {
        "supplier_payment_batch_item_id": "71c4…",
        "supplier_invoice_id": "9e2f…",
        "supplier_invoice_number": "CD3014794407",
        "arrival_number": 12,
        "amount": 7500,
        "payment_date": "2026-10-01",
        "payee_name": "Derome Bygg AB",
        "payee": {
          "type": "bankgiro",
          "label": "BG 5050-1055"
        },
        "reference": {
          "type": "invoice_number",
          "value": "CD3014794407"
        },
        "invoice_status": "approved",
        "remaining_amount": 7500,
        "settled": false
      }
    ],
    "file": {
      "filename": "betalfil_20260925_5b0c1a2f.xml",
      "content_type": "application/xml",
      "available": true,
      "download": "/api/v1/companies/{companyId}/supplier-payment-batches/{supplier_payment_batch_id}/file"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/supplier-payment-batches/{id}/cancel`

**Cancel (makulera) a supplier payment batch.**
`scope:suppliers:write · risk:medium · idempotent · dry-run`

Marks an active batch cancelled: Accounted stops serving its file and its invoices can go into a new batch. The batch and its lines are kept (they are underlag for the payment instruction). A file already uploaded to the bank is NOT recalled: stop those payments in the bank. Cannot be undone; create a new batch instead. Idempotent. Dry-runnable.

**Use when:** A betalfil was created by mistake or with wrong amounts, before (or instead of) uploading it.
**Do not use for:** Stopping a payment the bank already has (do that in the bank) or un-paying an invoice.

**Pitfalls:**
- An already cancelled batch answers 409 SI_BATCH_ALREADY_CANCELLED.
- download_count above 0 means the file may already be at the bank: check there too.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { supplier_payment_batch_id: string, status: "cancelled", cancelled_at: string | null },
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
    "supplier_payment_batch_id": "5b0c…",
    "status": "cancelled",
    "cancelled_at": "2026-09-25T10:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/supplier-payment-batches/{id}/file`

**Download the payment file (pain.001, or the LB file for Svea Bank) of a supplier payment batch.**
`scope:suppliers:write · risk:low · idempotent`

Returns the batch's payment file inline as `content` (a string), with filename, content_type, charset and sha256, in the same shape as the salary payment file: pain.001 XML written as UTF-8, or Bankgirot's LB file (format bg_lb, text/plain) written as ISO 8859-1. The file regenerates from the stored batch, so every download is byte-identical (same MsgId) and the bank's duplicate detection works. Each call records the download on the batch (file_generated_at, download_count). Upload the file in the bank's file channel, where the payments are signed; nothing is sent to the bank by this call and nothing is booked.

**Use when:** The batch is created and the user (or their payment operator) needs the file to upload in the bank.
**Do not use for:** Creating the batch (POST /supplier-payment-batches) or marking invoices paid (mark-paid after the bank executed).

**Pitfalls:**
- Write `content` to `filename` in `charset` (UTF-8 for pain001, ISO 8859-1 for bg_lb with its CRLF line endings), exactly as returned; do not re-indent or re-encode the file.
- A cancelled batch answers 409 SI_BATCH_CANCELLED: its file is never served again.
- Uploading the same file twice is caught by most banks through the MsgId, but not all: check download_count and the bank before re-uploading.
- Needs suppliers:write although it is a GET: the file is a payment instruction and the download is recorded.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    supplier_payment_batch_id: string,
    format: "pain001" | "bg_lb",
    filename: string,
    content_type: "application/xml" | "text/plain",
    charset: "utf-8" | "iso-8859-1",
    content: string,
    sha256: string,
    msg_id: string,
    item_count: number,
    total_amount: number,
    currency: string,
    download_count: number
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
    "supplier_payment_batch_id": "5b0c…",
    "format": "pain001",
    "filename": "betalfil_20260925_5b0c1a2f.xml",
    "content_type": "application/xml",
    "charset": "utf-8",
    "content": "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Document xmlns=\"urn:iso:std:iso:20022:tech:xsd:pain.001.001.03\">…",
    "sha256": "3f9a…",
    "msg_id": "ACCOUNTED-5566778899-B5B0C1A2F",
    "item_count": 2,
    "total_amount": 12500,
    "currency": "SEK",
    "download_count": 1
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/supplier-payment-batches/preview`

**Check which supplier invoices can go into a payment file (betalfil), with amounts, payees and warnings.**
`scope:suppliers:read · risk:low · idempotent`

Evaluates the given supplier invoices exactly as create will: eligible lines with the default amount (the remaining amount), payment date (the due date, the banking day before it when it falls on a weekend or holiday, or today when that has passed), payee (bankgiro, plusgiro or bank account from the supplier) and reference (OCR when valid, else the invoice's payment reference as written as a message, else the invoice number), plus non-blocking warnings; excluded invoices with the reason; the file form the company's bank takes (format: pain001, or bg_lb for Svea Bank); and whether the company's own bank details are complete. The file pays from the company's primary bank account, the account salaries are booked on, with that account's IBAN and BIC; org number, and the bankgiro an LB file is sent from, come from company settings. Reads only; creates nothing.

**Use when:** Before creating a payment batch, to see what would be paid and what blocks it.
**Do not use for:** Creating the batch (POST /supplier-payment-batches) or listing unpaid supplier invoices (GET /supplier-invoices).

**Pitfalls:**
- Excluded reasons: not_payable (draft, paid, credited...), nothing_remaining, credit_note, foreign_currency (only SEK), payee_missing / payee_invalid (fix the supplier's bankgiro, plusgiro or clearing + account number), reference_missing (no payment reference and no supplier invoice number: add one of them to the invoice), payee_unconfirmed / payee_rejected (the invoice states bank details the supplier card lacks and a person has not approved them, or rejected them: a person decides in Accounted under Att göra; accounted_confirm_supplier_payee stages the approval), attest_required (the attest policy of the company requires attest for the invoice and it has not been given: an attester approves it first), payment_already_booked (the books hold a payment verifikat the invoice does not name: link or reverse it first), not_found, in_bank_payment, at_payment_provider (handed over to a connected payment provider to be paid there: a person takes it back in Accounted before it is paid another way), swedbank_iso2_giro_payee (the company pays through Swedbank, whose ISO 2.0 file agreement pays to bank accounts only: a supplier with a bankgiro or plusgiro is left out; pay those invoices with a bank payment or in the internet bank), lb_bank_account_payee (the company's bank takes only an LB file, which here pays to bankgiro and plusgiro only: a supplier paid to a bank account is left out; pay it in the internet bank).
- debtor_ok false means create will refuse with SI_BATCH_DEBTOR_INCOMPLETE: debtor_missing names what to fill in (iban or bic: the paying account, named in debtor_account, has no IBAN or its bank cannot be determined; fill it in on that account under Inställningar → Fakturor, Bankkonton för kundfakturor, or make another account primary under Pengar → Konton och saldo. org_number, swedbank_ids: a Swedbank company's swedbank_signer_id and swedbank_corporate_pay_id, which Swedbank assigns and refuses a file without, nordea_signer_id and nordea_agreement_id: a Nordea company's Signer ID and CCM agreement id, which Nordea assigns and refuses a file without (nordea_signer_id is named while the Signer ID is missing, nordea_agreement_id when only the agreement id is), or bankgiro: the company's bankgiro, which an LB file is sent from).
- already_batched is a warning here but a refusal at create unless confirm_already_batched is true: paying the same invoice twice is the risk.
- looks_paid names the open bank transactions of exactly the amount, dated on or after the invoice date and matched to no invoice (at most three): the invoice may have been paid outside Accounted already. Tell the user their dates and texts before the batch is created. When one is the payment, match it to the invoice (POST /transactions/{id}/match-supplier-invoice) instead of paying again. A warning: the batch can be created all the same.
- Only SEK invoices; at most 100 per call.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Request body:
```ts
{ format?: "pain001" | "bg_lb", supplier_invoice_ids: string[] }
```

Example request:
```json
{
  "supplier_invoice_ids": [
    "9e2f…"
  ]
}
```

Response `200`:
```ts
{
  data: {
    eligible: { supplier_invoice_id: string, supplier_name: string, supplier_invoice_number: string | null, amount: number, payment_date: string, payee: { type: "bankgiro" | "plusgiro" | "bank_account", label: string }, reference: { type: "ocr" | "invoice_number", value: string }, warnings: ("unattested" | "already_batched" | "ocr_invalid" | "payee_city_missing")[], active_supplier_payment_batch_id: string | null, looks_paid: { code: "unmatched_bank_row", transaction_id: string, date: string, text: string }[] }[],
    excluded: { supplier_invoice_id: string, reason: "not_payable" | "nothing_remaining" | "credit_note" | "foreign_currency" | "payee_missing" | "payee_invalid" | "reference_missing" | "attest_required" | "payment_already_booked" | "auto_debit" | "payee_unconfirmed" | "payee_rejected" | "not_found" | "in_bank_payment" | "at_payment_provider" | "swedbank_iso2_giro_payee" | "lb_bank_account_payee" }[],
    format: "pain001" | "bg_lb",
    total_amount: number,
    currency: "SEK",
    debtor_ok: boolean,
    debtor_missing: "iban" | "bic" | "org_number" | "swedbank_ids" | "nordea_signer_id" | "nordea_agreement_id" | "bankgiro" | null,
    debtor_account: { cash_account_id: string | null, name: string | null, ledger_account: string, iban_last4: string | null, no_payment_files?: true } | null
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
    "eligible": [
      {
        "supplier_invoice_id": "9e2f…",
        "supplier_name": "Derome Bygg AB",
        "supplier_invoice_number": "CD3014794407",
        "amount": 737.5,
        "payment_date": "2026-10-01",
        "payee": {
          "type": "bankgiro",
          "label": "BG 5050-1055"
        },
        "reference": {
          "type": "invoice_number",
          "value": "CD3014794407"
        },
        "warnings": [
          "payee_city_missing"
        ],
        "active_supplier_payment_batch_id": null,
        "looks_paid": [
          {
            "code": "unmatched_bank_row",
            "transaction_id": "3c1d…",
            "date": "2026-09-22",
            "text": "INTERNET BET 1"
          }
        ]
      }
    ],
    "excluded": [],
    "format": "pain001",
    "total_amount": 737.5,
    "currency": "SEK",
    "debtor_ok": true,
    "debtor_missing": null,
    "debtor_account": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/suppliers`

**List suppliers for a company.**
`scope:suppliers:read · risk:low · idempotent`

Returns active suppliers in created-first order. Pass ?include_archived=true to include archived rows. Use ?search to match against name or org_number.

**Use when:** You need a supplier roster: for building a UI picker, resolving a supplier_id before registering a supplier invoice, or syncing an external AP system.
**Do not use for:** Fetching a single supplier you already know the id of: use GET /api/v1/companies/{companyId}/suppliers/{id}. Customers are a separate resource.

**Pitfalls:**
- ?updated_since includes archived suppliers only with include_archived=true: archiving is a change to the row (archived_at set), and the default filter hides archived rows from the feed too.
- Archived suppliers are hidden by default; the dashboard makes the same choice.
- org_number identifies legal entities only: suppliers currently have no `individual` type, so the field is Bolagsverket public-record data when present.
- vat_number is stored as supplied; unlike customers, suppliers are not auto-validated against VIES on create. Validate externally if the integration requires it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `supplier_type` | query | `"swedish_business" \| "eu_business" \| "non_eu_business"` | no | Only suppliers of this type. |
| `search` | query | `string` | no | Case-insensitive match on the name (anywhere) or the org number (prefix), 1-200 characters. |
| `include_archived` | query | `"true" \| "false"` | no | true also returns archived suppliers. Default: false. |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |
| `updated_since` | query | `string` | no | ISO 8601 timestamp. Return only rows created or changed at or after it, ordered by updated_at then id (oldest change first) instead of the default order. Store the updated_at of the last row you received and pass it back minus a safety margin of a few minutes, and replace the copy you hold of each returned row by its id: a row returned again inside the margin can carry the same updated_at with newer embedded data, such as invoice lines written just after the invoice. |

Response `200`:
```ts
{
  data: { id: string, handle?: string, name: string, supplier_type: "swedish_business" | "eu_business" | "non_eu_business", email: string | null, org_number: string | null, vat_number: string | null, default_payment_terms: number, default_currency: string, party_id?: string | null, archived_at: string | null, created_at: string, updated_at: string }[],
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
      "id": "a8f1…",
      "name": "Office Depot AB",
      "supplier_type": "swedish_business",
      "email": "invoices@officedepot.example",
      "org_number": "5566778899",
      "vat_number": "SE556677889901",
      "default_payment_terms": 30,
      "default_currency": "SEK",
      "archived_at": null,
      "created_at": "2026-04-12T08:30:00Z"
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

### `POST /api/v1/companies/{companyId}/suppliers`

**Create a supplier.**
`scope:suppliers:write · risk:low · idempotent · dry-run · reversible`

Creates a new supplier for the company. Bankgiro (with its Luhn check digit), plusgiro, IBAN and BIC are format-checked, since payment files read them. Omitted supplier_type is swedish_business. Requires Idempotency-Key (UUID). Supports ?dry_run=true: the dry run answers the would-be record without id and timestamps.

**Use when:** You need to register a new supplier before booking supplier invoices against them. Use dry-run first to catch validation errors before committing.
**Do not use for:** Updating an existing supplier (PATCH instead). Creating customers (different resource).

**Pitfalls:**
- Idempotency-Key is mandatory: calls without it return 400 VALIDATION_ERROR.
- org_number is not unique. A number an active supplier already has still creates a second supplier, and meta.warnings then holds SUPPLIER_DUPLICATE_ORG_NUMBER with details.existing_supplier (id and name) for a key that holds suppliers:read. The dry run warns too: read it first, and use the supplier it names.
- A Swedish-shaped org_number is stored as the 10-digit key; a foreign registration number is stored as sent.
- Unlike customers, suppliers carry no `vat_number_validated` flag: vat_number is stored as supplied without VIES verification. Validate externally if your workflow requires it.
- default_expense_account is a BAS account number (e.g. "5410"); the value is stored as-is and used as the suggested debit account when supplier invoices are booked.
- default_dimensions ({"<sie_dim_no>":"<code>"}, codes from GET /dimensions) tags every new supplier invoice of the supplier that sends no default_dimensions of its own; with dimensions enabled an unknown or archived code returns 400 DIMENSION_VALIDATION_FAILED.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  name: string,
  supplier_type?: "swedish_business" | "eu_business" | "non_eu_business",
  email?: string,
  phone?: string,
  address_line1?: string,
  address_line2?: string,
  postal_code?: string,
  city?: string,
  country?: string,
  org_number?: string,
  vat_number?: string,
  bankgiro?: string,
  plusgiro?: string,
  bank_account?: string,
  iban?: string,
  bic?: string,
  bank_name?: string | null,
  clearing_number?: string,
  account_number?: string,
  default_expense_account?: string,
  default_payment_terms?: number,
  default_currency?: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD" | null,
  self_billing_agreement_ref?: string,
  auto_debit?: boolean,
  default_dimensions?: Record<string, string>,
  notes?: string
}
```

Example request:
```json
{
  "name": "Office Depot AB",
  "supplier_type": "swedish_business",
  "email": "invoices@officedepot.example",
  "org_number": "556677-8899",
  "bankgiro": "123-4567",
  "default_expense_account": "5410",
  "default_payment_terms": 30,
  "default_currency": "SEK"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    name: string,
    supplier_type: string,
    email: string | null,
    phone: string | null,
    address_line1: string | null,
    address_line2: string | null,
    postal_code: string | null,
    city: string | null,
    country: string,
    org_number: string | null,
    vat_number: string | null,
    bankgiro: string | null,
    plusgiro: string | null,
    bank_account: string | null,
    clearing_number: string | null,
    account_number: string | null,
    iban: string | null,
    bic: string | null,
    bank_name: string | null,
    default_expense_account: string | null,
    default_payment_terms: number,
    default_currency: string,
    self_billing_agreement_ref: string | null,
    notes: string | null,
    party_id: string | null,
    archived_at: string | null,
    created_at: string,
    updated_at: string,
    auto_debit: boolean,
    default_dimensions: Record<string, string>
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
    "id": "0e9c…",
    "name": "Office Depot AB",
    "supplier_type": "swedish_business",
    "email": "invoices@officedepot.example",
    "phone": null,
    "address_line1": "Box 123",
    "address_line2": null,
    "postal_code": "111 22",
    "city": "Stockholm",
    "country": "SE",
    "org_number": "5566778899",
    "vat_number": "SE556677889901",
    "bankgiro": "123-4567",
    "plusgiro": null,
    "bank_account": null,
    "clearing_number": null,
    "account_number": null,
    "iban": null,
    "bic": null,
    "bank_name": null,
    "default_expense_account": "5410",
    "default_payment_terms": 14,
    "default_currency": "SEK",
    "default_dimensions": {
      "1": "KS01"
    },
    "notes": null,
    "party_id": null,
    "archived_at": null,
    "created_at": "2026-04-12T08:30:00Z",
    "updated_at": "2026-04-12T08:30:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/suppliers/{id}`

**Retrieve a single supplier by id.**
`scope:suppliers:read · risk:low · idempotent`

Returns the full supplier record. Pass ?expand=supplier_invoices to embed any open supplier invoices (registered / approved / partially_paid / overdue / disputed) for the supplier in the same response. Pass ?expand=party to embed the party (motpart) behind the supplier: legal name, org and VAT number, country, the SCB company-register summary (status, legal form, industry, seat, size, registrations, contact details, fetched date) and what the ledger has seen for it.

**Use when:** You need the full supplier record: address, payment terms, banking details, default expense account: before booking a supplier invoice or syncing to an external AP system.
**Do not use for:** Listing suppliers (use the list endpoint). Looking up customer or employee records (different resources).

**Pitfalls:**
- archived_at is non-null when the supplier has been soft-deleted; the supplier is still queryable by id but excluded from default lists.
- Banking fields (bankgiro / plusgiro / iban / bic) are stored as supplied; no Luhn or IBAN check is performed at this layer.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `expand` | query | `string` | no | Comma-separated related records to embed: supplier_invoices, party. An unknown key returns 400 VALIDATION_ERROR. |

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    name: string,
    supplier_type: string,
    email: string | null,
    phone: string | null,
    address_line1: string | null,
    address_line2: string | null,
    postal_code: string | null,
    city: string | null,
    country: string,
    org_number: string | null,
    vat_number: string | null,
    bankgiro: string | null,
    plusgiro: string | null,
    bank_account: string | null,
    iban: string | null,
    bic: string | null,
    bank_name: string | null,
    clearing_number: string | null,
    account_number: string | null,
    default_expense_account: string | null,
    default_payment_terms: number,
    default_currency: string,
    self_billing_agreement_ref: string | null,
    auto_debit: boolean,
    default_dimensions: Record<string, string>,
    notes: string | null,
    party_id: string | null,
    archived_at: string | null,
    created_at: string,
    updated_at: string,
    supplier_invoices?: { id: string, supplier_invoice_number: string | null, arrival_number: number, invoice_date: string, due_date: string, status: string, currency: string, total: number, remaining_amount: number }[],
    party?: { id: string, display_name: string, legal_name: string | null, org_number: string | null, vat_number: string | null, country: string | null, kind: string, status: "confirmed" | "suggested", roles: { supplier_id: string | null, customer_id: string | null }, registry: { legal_name: string | null, legal_form: string | null, status: { label: string, active: boolean } | null, warning: string | null, registrations: { f_tax: boolean | null, vat: boolean | null, employer: boolean | null }, industry: { code: string, label: string } | null, seat: string | null, registered_at: string | null, active_since: string | null, active_until: string | null, employees_band: string | null, turnover: { band: string, year: string | null } | null, workplaces: number | null, contact: { email: string | null, phone: string | null, address: { co: string | null, street: string | null, postal_code: string | null, city: string | null } | null }, vat_number: string | null, fetched_at: string | null } | null, ledger: { occurrences: number, expense_sek: number, revenue_sek: number, first_seen: string | null, last_seen: string | null, dominant_account: string | null } | null, identities: { scheme: string, value: string, status: string, seen_count: number }[] } | null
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
    "id": "a8f1…",
    "name": "Office Depot AB",
    "supplier_type": "swedish_business",
    "email": "invoices@officedepot.example",
    "org_number": "556677-8899",
    "bankgiro": "123-4567",
    "default_expense_account": "5410",
    "default_payment_terms": 30,
    "default_currency": "SEK",
    "archived_at": null,
    "created_at": "2026-04-12T08:30:00Z",
    "updated_at": "2026-04-30T11:22:09Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/suppliers/{id}`

**Partially update a supplier.**
`scope:suppliers:write · risk:medium · idempotent · dry-run · reversible`

Patches the supplier with the fields sent; every field is optional and the rest stay as they are. An empty string clears a text field (null for email and default_expense_account). archived_at: null un-archives a supplier archived with DELETE. An archived supplier's identifying fields (name, type, org and VAT number, address, bank details) are räkenskapsinformation and cannot change until it is un-archived. The dry run answers the would-be supplier with `changes` (each changed field, from and to) and `payment_details_changed`. Idempotent (mandatory Idempotency-Key). Dry-runnable.

**Use when:** A supplier needs other contact details, address, payment details (bankgiro, plusgiro, clearing and account number, IBAN, BIC), VAT number, default expense account, default dimensions, payment terms or notes, e.g. a supplier imported from SIE with only a name and a bankgiro. Dry-run first to confirm the change.
**Do not use for:** Archiving a supplier (DELETE sets archived_at). Creating one (POST /suppliers). Merging duplicates: there is no merge; archive the duplicate once its invoices are closed.

**Pitfalls:**
- Idempotency-Key is mandatory; calls without it return 400.
- An empty body returns 400 VALIDATION_ERROR.
- org_number is not unique and is not compared with other suppliers here: a number another supplier has is stored without a warning.
- An archived supplier refuses a change to an identifying field with 400 VALIDATION_ERROR (details.field archived_at, details.offending_fields); send archived_at: null first.
- Changing default_expense_account does not rebook earlier supplier invoices: only future bookings pick up the new default.
- default_dimensions replaces the whole bag ({} clears it) and, like the default account, only tags supplier invoices registered after the change; with dimensions enabled an unknown or archived code returns 400 DIMENSION_VALIDATION_FAILED.
- A Swedish bank account payee is clearing_number + account_number; bank_account is free text that payment files only read with an explicit clearing number.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  name?: string,
  supplier_type?: "swedish_business" | "eu_business" | "non_eu_business",
  email?: string | null,
  phone?: string,
  address_line1?: string,
  address_line2?: string,
  postal_code?: string,
  city?: string,
  country?: string,
  org_number?: string,
  vat_number?: string,
  bankgiro?: string,
  plusgiro?: string,
  bank_account?: string,
  iban?: string,
  bic?: string,
  bank_name?: string | null,
  clearing_number?: string,
  account_number?: string,
  default_expense_account?: string | null,
  default_payment_terms?: number,
  default_currency?: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD" | null,
  self_billing_agreement_ref?: string | null,
  auto_debit?: boolean,
  default_dimensions?: Record<string, string>,
  notes?: string,
  archived_at?: null
}
```

Example request:
```json
{
  "default_payment_terms": 14,
  "notes": "New payment terms agreed 2026-05-12."
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    name: string,
    supplier_type: string,
    email: string | null,
    phone: string | null,
    address_line1: string | null,
    address_line2: string | null,
    postal_code: string | null,
    city: string | null,
    country: string,
    org_number: string | null,
    vat_number: string | null,
    bankgiro: string | null,
    plusgiro: string | null,
    bank_account: string | null,
    clearing_number: string | null,
    account_number: string | null,
    iban: string | null,
    bic: string | null,
    bank_name: string | null,
    default_expense_account: string | null,
    default_payment_terms: number,
    default_currency: string,
    self_billing_agreement_ref: string | null,
    notes: string | null,
    party_id: string | null,
    archived_at: string | null,
    created_at: string,
    updated_at: string,
    auto_debit: boolean,
    default_dimensions: Record<string, string>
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
    "id": "0e9c…",
    "name": "Office Depot AB",
    "supplier_type": "swedish_business",
    "email": "invoices@officedepot.example",
    "phone": null,
    "address_line1": "Box 123",
    "address_line2": null,
    "postal_code": "111 22",
    "city": "Stockholm",
    "country": "SE",
    "org_number": "5566778899",
    "vat_number": "SE556677889901",
    "bankgiro": "123-4567",
    "plusgiro": null,
    "bank_account": null,
    "clearing_number": null,
    "account_number": null,
    "iban": null,
    "bic": null,
    "bank_name": null,
    "default_expense_account": "5410",
    "default_payment_terms": 14,
    "default_currency": "SEK",
    "default_dimensions": {
      "1": "KS01"
    },
    "notes": "New payment terms agreed 2026-05-12.",
    "party_id": null,
    "archived_at": null,
    "created_at": "2026-04-12T08:30:00Z",
    "updated_at": "2026-05-12T09:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/suppliers/{id}`

**Archive a supplier (soft-delete).**
`scope:suppliers:write · risk:medium · idempotent · dry-run · reversible`

Sets archived_at on the supplier; the record is preserved (supplier invoices and audit history remain intact) but excluded from default list responses. To un-archive, PATCH archived_at back to null. Idempotent: archiving an already-archived supplier is a no-op. Dry-runnable.

**Use when:** You want to remove a supplier from active rosters without losing their history. Idempotent: re-archiving is safe.
**Do not use for:** Permanently deleting a supplier with all history: the public API does not expose hard-delete. GDPR erasure requests go through a dedicated workflow.

**Pitfalls:**
- Idempotency-Key is mandatory.
- A supplier with any open supplier invoice (registered / approved / partially_paid / overdue / disputed) cannot be archived: returns 409 SUPPLIER_HAS_INVOICES. Close the invoices first. This protects BFL 7 kap audit: the supplier record is the canonical source of seller name/address for invoice reissuance.
- 204 No Content is returned on success: there is no response body to parse.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `204`.

---

### `POST /api/v1/companies/{companyId}/suppliers/bulk-create`

**Create up to 50 suppliers in one call (partial-success).**
`scope:suppliers:write · risk:low · idempotent · dry-run · reversible`

Bulk-create endpoint mirroring /customers/bulk-create. Each supplier is validated and inserted independently: per-item failures do not roll back items that succeeded. Returns a results array plus a summary. Idempotent over the whole batch. Dry-runnable.

**Use when:** You're importing a roster of suppliers from another AP system, or seeding a fresh company with its existing vendor list. Use dry-run first to validate the batch.
**Do not use for:** Updating existing suppliers: PATCH /suppliers/{id} once per supplier. Bulk uploads of > 50 suppliers: split into pages of 50. Transactional all-or-nothing imports: passing all_or_nothing: true returns 501 NOT_IMPLEMENTED.

**Pitfalls:**
- Idempotency-Key is mandatory and covers the WHOLE batch. A retried bulk-create returns the cached full response: it does not retry only the failed items.
- Passing all_or_nothing: true returns 501 NOT_IMPLEMENTED. Today only partial-success batches exist; omit the flag or pass false.
- org_number is not unique. An item whose number an active supplier already has is still created, and its warnings then hold SUPPLIER_DUPLICATE_ORG_NUMBER with details.existing_supplier (id and name) for a key that holds suppliers:read. The dry run warns too, but compares each item with the register only, not with the other items of the batch.
- No VIES validation runs per item; vat_number is stored as supplied. Validate externally if your workflow requires it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  suppliers: { name: string, supplier_type?: "swedish_business" | "eu_business" | "non_eu_business", email?: string, phone?: string, address_line1?: string, address_line2?: string, postal_code?: string, city?: string, country?: string, org_number?: string, vat_number?: string, bankgiro?: string, plusgiro?: string, bank_account?: string, iban?: string, bic?: string, bank_name?: string | null, clearing_number?: string, account_number?: string, default_expense_account?: string, default_payment_terms?: number, default_currency?: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD" | null, self_billing_agreement_ref?: string, auto_debit?: boolean, default_dimensions?: Record<string, string>, notes?: string }[],
  all_or_nothing?: boolean
}
```

Example request:
```json
{
  "suppliers": [
    {
      "name": "Office Depot AB",
      "supplier_type": "swedish_business",
      "org_number": "556677-8899"
    },
    {
      "name": "Cloud Hosting GmbH",
      "supplier_type": "eu_business",
      "vat_number": "DE123456789"
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    results: { ok: boolean, request_index: number, data?: unknown, warnings?: { code: string, message_sv: string, message_en: string, details?: unknown }[], error?: { code: string, message: string, details?: unknown } }[],
    summary: { total: number, succeeded: number, failed: number }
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
    "results": [
      {
        "ok": true,
        "request_index": 0,
        "data": {
          "id": "0e9c…",
          "name": "Office Depot AB"
        }
      },
      {
        "ok": true,
        "request_index": 1,
        "data": {
          "id": "4d2a…",
          "name": "Cloud Hosting GmbH"
        }
      }
    ],
    "summary": {
      "total": 2,
      "succeeded": 2,
      "failed": 0
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```
