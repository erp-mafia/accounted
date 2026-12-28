<!-- GENERATED FILE, do not edit. Source: lib/api/v1 registry + scripts/api-skill/overlays. Regenerate with `npm run apiskill:generate`. -->

# Capital events (Bolaget) endpoints

Dividends from the stämma decision to the payout, split per holder from the aktiebok and checked against fritt eget kapital (ABL 17:3), the KU31 status per income year, aktieägartillskott (K2 15.5-15.6) and nyemission, fondemission and minskning av aktiekapitalet with their Bolagsverket deadlines. Every booking posts through the bookkeeping engine and is high risk. The KU31 file itself carries personnummer and is downloaded in Accounted only. Every endpoint answers 404 BOLAGET_DISABLED outside the rollout.

Conventions (auth, envelope, pagination, dry-run, idempotency, standard errors)
are in SKILL.md and are not repeated per endpoint.

### `POST /api/v1/companies/{companyId}/capital-changes`

**Record a nyemission, fondemission or minskning av aktiekapitalet, with its allotment and its filing deadlines.**
`scope:companies:write · risk:medium · idempotent · dry-run`

Records the decision and the change of aktiekapital (kvotvärde x shares when omitted). A nyemission's överkurs goes to the fri överkursfond unless premium_bound_amount puts part of it in the bunden (ABL 13:4). A nyemission's allotment goes into the aktiebok genast (ABL 13:18). Raises the deadlines: nyemission 6 months (13:27), fondemission genast (12:10), minskning 4 months (20:19) and the notice to the holders (20:18). Nothing is booked: POST /capital-changes/{id}/book. Dry-runnable.

**Use when:** The stämma (or the board under an authorisation) decided to change the aktiekapital.
**Do not use for:** A share transfer (POST /share-register/events) or a dividend (POST /dividends).

**Pitfalls:**
- The allotment must add up to share_count.
- Fondemission and minskning shares are entered in the aktiebok after registration.
- CAPITAL_BOARD_APPROVAL_MISSING: a nyemission the board decided enters the aktiebok only with stamma_approved_on (ABL 13:32); record it without allotments until then.
- CAPITAL_REPAYMENT_NOT_REPORTED (warning): a minskning för återbetalning is reported to Skatteverket, on KU31 without indragning of shares (utdelning) or on KU32 with it (inlösen); Accounted makes neither, nor the K10 lines, yet.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  kind: "nyemission" | "fondemission" | "minskning",
  decided_on: string,
  decided_by: "arsstamma" | "extra_stamma" | "styrelse",
  decision_id?: string | null,
  document_id?: string | null,
  share_class_id?: string | null,
  share_count: number,
  share_capital_amount?: number | null,
  price_per_share?: number | null,
  premium_bound_amount?: number | null,
  subscription_start?: string | null,
  subscription_end?: string | null,
  source_account?: "2085" | "2086" | "2091" | "2097" | null,
  purpose?: "forlusttackning" | "aterbetalning" | "fri_fond" | null,
  allotments?: { party_id?: string | null, name?: string | null, kind?: "person" | "company" | null, org_number?: string | null, share_count: number }[] | null,
  allotted_on?: string | null,
  stamma_approved_on?: string | null,
  note?: string | null
}
```

Example request:
```json
{
  "kind": "nyemission",
  "decided_on": "2026-09-01",
  "decided_by": "extra_stamma",
  "share_count": 100,
  "price_per_share": 1000,
  "allotments": [
    {
      "party_id": "9c1e…",
      "share_count": 100
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    capital_change_id: string,
    kind: "nyemission" | "fondemission" | "minskning",
    share_capital_amount: number,
    premium_amount: number,
    premium_bound_amount: number,
    share_register_event_ids: string[]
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
    "capital_change_id": "5e6f…",
    "kind": "nyemission",
    "share_capital_amount": 2500,
    "premium_amount": 97500,
    "share_register_event_ids": [
      "7a2b…"
    ]
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/capital-changes/{id}/book`

**Book a capital change: a nyemission's payment (D bank / K 2082, 2087, 2097), or the registration of any change.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run`

step payment (nyemission only): D bank / K 2082 Ej registrerat aktiekapital, 2087 Bunden överkursfond (the part the decision put there) and 2097 Fri överkursfond. step registration on the Bolagsverket registration day: nyemission D 2082 / K 2081 (13:29; payment must be booked first, 13:28), fondemission D the fund / K 2081 (12:10), minskning D 2081 / K 2091 or 2890 (20:20). Dry-runnable.

**Use when:** The subscription money came in, or Bolagsverket registered the change.
**Do not use for:** Recording the decision (POST /capital-changes).

**Pitfalls:**
- CAPITAL_CHANGE_NOT_PAID: book the payment before the registration.
- CAPITAL_STEP_IN_PROGRESS: an earlier try may still be under way. Wait 15 minutes; one that posted nothing is then taken back by the next try, sent with a new Idempotency-Key.
- CAPITAL_VOUCHER_UNLINKED: a posted verifikat that no change names looks like this step. Check it and reverse it before booking again, with a new Idempotency-Key.
- CAPITAL_REPAYMENT_NOT_REPORTED (warning) on the registration of a minskning för återbetalning: KU31 or KU32 and the K10 lines for it are not made by Accounted yet.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ step: "payment" | "registration", date: string, bank_account?: string | null }
```

Example request:
```json
{
  "step": "registration",
  "date": "2026-10-01"
}
```

Response `200`:
```ts
{
  data: {
    capital_change_id: string,
    step: "payment" | "registration",
    journal_entry_id: string,
    status: "decided" | "registered" | "cancelled"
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
    "capital_change_id": "5e6f…",
    "step": "registration",
    "journal_entry_id": "7a2b…",
    "status": "registered"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/capital-events`

**Read the capital events: dividends with the split per holder, aktieägartillskott, and nyemission, fondemission and minskning.**
`scope:companies:read · risk:low · idempotent`

Every dividend from the stämma decision to the payout (status decided, booked, paid) with each holder's part from the aktiebok on the decisive day; every aktieägartillskott, villkorat or not, and its repayments; every change of aktiekapital with its registration. Names and masked identities only.

**Use when:** You need what was paid to whom, the dividends of a year, or whether an emission is registered and paid.
**Do not use for:** The aktiebok (GET /share-register) or the KU31 status of a year (GET /ku31/{year}).

**Pitfalls:**
- A dividend with status decided is not booked yet: nothing is in the ledger.
- has_personnummer false means KU31 cannot be made until the personnummer is added in Accounted.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    dividends: { dividend_id: string, decided_on: string, decided_by: "arsstamma" | "extra_stamma", origin: "register" | "ledger", status: "decided" | "booked" | "paid" | "cancelled", unposted_step: "decision" | "payout" | null, amount_per_share: number | null, total_amount: number, record_date: string, record_date_basis: "decision_date" | "payment_date" | "other", payment_date: string, paid_on: string | null, source_account: string | null, prudence_confirmed: boolean, decision_id: string | null, decision_entry_id: string | null, payout_entry_id: string | null, note: string | null, holders: { party_id: string, name: string, kind: "person" | "company", identity: string | null, has_personnummer: boolean | null, share_count: number, amount: number }[] }[],
    contributions: { shareholder_contribution_id: string, kind: "contribution" | "repayment", party_id: string, name: string, holder_kind: "person" | "company", identity: string | null, has_personnummer: boolean | null, promised_on: string, amount: number, conditional: boolean, repays_contribution_id: string | null, decided_on: string | null, decided_by: string | null, decision_id: string | null, counter_account: string | null, journal_entry_id: string | null, status: "registered" | "booked" | "cancelled", origin: "register" | "ledger", note: string | null }[],
    capital_changes: { capital_change_id: string, kind: "nyemission" | "fondemission" | "minskning", kind_label: string, decided_on: string, decided_by: "arsstamma" | "extra_stamma" | "styrelse", decision_id: string | null, share_count: number, share_capital_amount: number, price_per_share: number | null, premium_amount: number, premium_bound_amount: number, source_account: string | null, purpose: string | null, target_account: string | null, registered_on: string | null, stamma_approved_on: string | null, payment_entry_id: string | null, registration_entry_id: string | null, status: "decided" | "registered" | "cancelled", allotments: { party_id: string | null, name: string, share_count: number, amount: number, share_register_event_id: string | null }[], note: string | null }[]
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
    "dividends": [
      {
        "dividend_id": "4d1e…",
        "decided_on": "2026-05-01",
        "status": "paid",
        "total_amount": 100000,
        "holders": [
          {
            "name": "Anna Ek",
            "amount": 100000
          }
        ]
      }
    ],
    "contributions": [],
    "capital_changes": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/dividends`

**Record a dividend decided by the bolagsstämma and split it over the holders of the aktiebok.**
`scope:companies:write · risk:medium · idempotent · dry-run`

Records the decision (amount per share or a total, betalningsdag, which day decides the recipients) and one part per holder from the aktiebok on that day, rounded to the öre (a total is split by largest remainder). Checks it against fritt eget kapital on the last balance sheet less later transfers (ABL 17:3) and warns. Nothing is booked: book it with POST /dividends/{id}/book. Dry-runnable.

**Use when:** The stämma decided a dividend.
**Do not use for:** Booking (POST /dividends/{id}/book) or a dividend already in the ledger before the aktiebok existed (the "who received" step in Accounted).

**Pitfalls:**
- DIVIDEND_NO_HOLDERS: the aktiebok has no holders on the decisive day; register the shares first.
- A warning DIVIDEND_EXCEEDS_FREE_EQUITY means booking will be refused (ABL 17:3).
- DIVIDEND_ABOVE_BOARD_PROPOSAL: an årsstämma dividend above the board's proposal recorded in the årsredovisning (ABL 18:1).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  decided_on: string,
  decided_by: "arsstamma" | "extra_stamma",
  decision_id?: string | null,
  document_id?: string | null,
  amount_per_share?: number | null,
  total_amount?: number | null,
  share_class_ids?: string[] | null,
  record_date_basis?: "decision_date" | "payment_date" | "other" | null,
  record_date?: string | null,
  payment_date?: string | null,
  prudence_confirmed?: boolean | null,
  note?: string | null
}
```

Example request:
```json
{
  "decided_on": "2026-05-01",
  "decided_by": "arsstamma",
  "amount_per_share": 100,
  "payment_date": "2026-05-15",
  "prudence_confirmed": true
}
```

Response `200`:
```ts
{
  data: {
    dividend_id: string,
    status: "decided" | "booked" | "paid" | "cancelled",
    total_amount: number,
    record_date: string,
    payment_date: string,
    distributions: { party_id: string, share_count: number, amount: number }[]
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
    "dividend_id": "4d1e…",
    "status": "decided",
    "total_amount": 100000,
    "record_date": "2026-05-01",
    "payment_date": "2026-05-15",
    "distributions": [
      {
        "party_id": "9c1e…",
        "share_count": 1000,
        "amount": 100000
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

### `POST /api/v1/companies/{companyId}/dividends/{id}/book`

**Book a decided dividend: D 2098 (or 2091) / K 2898 on the decision day, and freeze the split per holder.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run`

Posts the decision through the bookkeeping engine on the decision day: debit 2098 Vinst eller förlust från föregående år while it holds the amount, else 2091 Balanserat resultat, credit 2898 Outtagen vinstutdelning. The split is refreshed from the aktiebok once more and then frozen. Refused above the fritt eget kapital on the latest adopted balance sheet (ABL 17:3), with no balance sheet before the decision in the books, and in a locked period. Dry-runnable.

**Use when:** A dividend is recorded with status decided.
**Do not use for:** The payout (POST /dividends/{id}/pay).

**Pitfalls:**
- DIVIDEND_EXCEEDS_FREE_EQUITY: lower the dividend; the stämma must decide again.
- DIVIDEND_STATUS_INVALID with origin ledger: the dividend is in the ledger already and its record was saved by half; cancel it and record who received it again.
- DIVIDEND_STEP_PERIOD_LOCKED: an earlier call stopped halfway and the fiscal year was locked since; the user unlocks it first.
- DIVIDEND_STEP_IN_PROGRESS: an earlier call claimed this step and posted nothing yet; wait 15 minutes and call again with a new Idempotency-Key, which books it once.
- DIVIDEND_VOUCHER_UNLINKED: a posted verifikat no dividend names seems to be this decision; reverse it first, or leave the dividend as it is.
- CAPITAL_EQUITY_UNCHECKED: no balance sheet before the decision is in the books; enter the earlier year or its opening balances first.
- DIVIDEND_FOREIGN_HOLDER: a recipient is resident abroad (a foreign address or a foreign id in the aktiebok); kupongskatt is not handled, so the dividend is not booked in Accounted.
- A locked or closed period refuses the posting; the decision day decides the period.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ source_account?: "2091" | "2098" | null, prudence_confirmed?: boolean | null }
```

Example request:
```json
{}
```

Response `200`:
```ts
{
  data: {
    dividend_id: string,
    status: "decided" | "booked" | "paid" | "cancelled",
    decision_entry_id: string,
    source_account: "2091" | "2098",
    total_amount: number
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
    "dividend_id": "4d1e…",
    "status": "booked",
    "decision_entry_id": "7a2b…",
    "source_account": "2098",
    "total_amount": 100000
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/dividends/{id}/cancel`

**Cancel a dividend: withdraw a decided one, or undo a booked one by storno of its decision verifikat. A paid one is refused while its payout stands.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run`

A decided dividend is withdrawn. A booked one is undone the one way the law allows (BFL 5 kap. 5 §): its decision verifikat is reversed by storno through the engine, on its own date, and the storno is recorded as the dividend moves to cancelled. A paid one is refused while its payout verifikat stands (the owners repay a paid dividend under ABL 17:6, booked on its own); when the payout was recorded by mistake and its verifikat is reversed first, the cancel takes that storno and reverses the decision. A dividend recorded from the ledger ("who received") posted nothing of its own: its record is withdrawn and the verifikat stay. A cancelled dividend leaves KU31, the K10 underlag and the fritt eget kapital check. Dry-runnable: the preview names the verifikat to reverse.

**Use when:** A dividend was recorded or booked by mistake, or the stämma decision fell away.
**Do not use for:** Changing the amount of a dividend: cancel it and record the decision again.

**Pitfalls:**
- A locked or closed period refuses the storno; the verifikat date decides the period.
- DIVIDEND_CANCEL_CORRECTED: a verifikat was corrected by a rättelse; reverse the rättelse first.
- DIVIDEND_PAID_NOT_CANCELLABLE: the payout verifikat stands; a paid dividend is repaid (ABL 17:6), or the mistaken payout verifikat is reversed first.
- Calling again after a failure resumes: a verifikat already reversed is taken with its storno.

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
    dividend_id: string,
    status: "decided" | "booked" | "paid" | "cancelled",
    decision_reversal_entry_id: string | null,
    payout_reversal_entry_id: string | null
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
    "dividend_id": "4d1e…",
    "status": "cancelled",
    "decision_reversal_entry_id": "9f0a…",
    "payout_reversal_entry_id": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/dividends/{id}/pay`

**Mark a booked dividend paid: book D 2898 / K bank, or link the payout verifikat already booked from the bank.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run`

With journal_entry_id, links a posted verifikat that debits 2898 (what the bank feed books as Utbetald utdelning) instead of booking a second one; otherwise posts the payout through the engine on paid_on (the betalningsdag when omitted). Booking is refused while unlinked verifikat already pay the dividend's amount on 2898, one or several adding up to it give or take less than a krona for each, unless book_new is true. With more than twelve such verifikat to choose from, a set of some of them can be missed. A verifikat belongs to one dividend only. The KU31 deadline for the year is raised. Dry-runnable.

**Use when:** The dividend left the bank.
**Do not use for:** A dividend not yet booked (POST /dividends/{id}/book first).

**Pitfalls:**
- DIVIDEND_PAYOUT_ALREADY_BOOKED: details.candidates lists the payout verifikat already in the ledger; link one with journal_entry_id. Amounts that differ from the dividend are a guess: check that they pay this one before linking, and book a new payout with book_new when they do not. When several pay it with rounded amounts, the others can still block KU31 and K10 until the amounts add up to the öre: record no recipients for those, or the dividend is counted twice.
- DIVIDEND_PAYOUT_ENTRY_INVALID: the linked verifikat is not posted or does not debit 2898.
- DIVIDEND_ENTRY_TAKEN: another dividend already names that verifikat.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  paid_on?: string | null,
  bank_account?: string | null,
  journal_entry_id?: string | null,
  book_new?: boolean | null
}
```

Example request:
```json
{
  "paid_on": "2026-05-15"
}
```

Response `200`:
```ts
{
  data: {
    dividend_id: string,
    status: "decided" | "booked" | "paid" | "cancelled",
    payout_entry_id: string,
    paid_on: string,
    linked: boolean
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
    "dividend_id": "4d1e…",
    "status": "paid",
    "payout_entry_id": "8c3d…",
    "paid_on": "2026-05-15",
    "linked": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/ku31/{year}`

**Read the KU31 status of an inkomstår: who received a dividend, what is reported, what still blocks the file.**
`scope:companies:read · risk:low · idempotent`

The dividends with a betalningsdag in the year (booked or paid), each recipient with the amount and the whole kronor field 574 reports, who is left out (Swedish legal persons), the fåmansföretag answer (field 061 or 062) and the blockers. The file itself is downloaded in Accounted by an owner or administrator: it carries personnummer.

**Use when:** Before 31 January, to see whether KU31 for last year can be filed and what is missing.
**Do not use for:** Getting the file: there is no machine door for it.

**Pitfalls:**
- KU31_PERSONNUMMER_MISSING: the person's personnummer is added in Accounted (Aktiebok), never through the API.
- A recipient with reason foreign_resident is taxed by kupongskatt and left out of the file without blocking it.
- KU31_UNBOOKED_DIVIDEND: a dividend with a betalningsdag in the year is only decided; book or cancel it first. One recorded from the ledger and saved by half is refused by the booking: cancel it and record the recipients again.
- KU31_LEDGER_PAYOUT: a payout on 2898 in the year (ledger_payouts) has no recipients; accounted_record_ledger_dividend stages who received it, starting from the aktiebok's split (or Bolaget, Kapital in Accounted). Not when it pays a dividend decided in the register (accounted_create_dividend), such as one transfer in December with the rest in January: that dividend is in KU31 already and would be in it twice.
- KU31_EQUITY_PAYOUT (a warning): a verifikat debits 2091 or 2098 against an asset (equity_payouts) and no dividend names it. Ask whether it was a dividend not already in the register; if so, record who received it with accounted_record_ledger_dividend, or the file leaves it out.
- KU31_UNPAID_DIVIDEND (a warning): a verifikat moved fritt eget kapital to 2898 in the year, it belongs to no dividend the register has for the year, and all or part of it was unpaid when the year ended. Ask when it could be drawn: that is the year it is income, paid or not (IL 42 kap. 12 §), usually the day of the bolagsstämma. In this year and paid since: record who received it on its payout with accounted_record_ledger_dividend, decided_on being the day it was decided and paid_on the day it could be drawn, in this year; already recorded with days in a later year, cancel that record and record it again. In this year and still unpaid: the file leaves it out, so the company reports it by hand.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `year` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    income_year: number,
    deadline: string,
    schema_version: string,
    file_supported: boolean,
    dividends: { dividend_id: string, decided_on: string, payment_date: string, status: string, total_amount: number, origin: string }[],
    unbooked_dividends: number,
    ledger_payouts: { journal_entry_id: string, voucher: string, entry_date: string, description: string, amount: number, account: string }[],
    equity_payouts: { journal_entry_id: string, voucher: string, entry_date: string, description: string, amount: number, account: string }[],
    recipients: { party_id: string, name: string, kind: "person" | "company", identity: string | null, amount: number, reported_amount: number, reported: boolean, reason: "legal_person" | "foreign_resident" | "personnummer_missing" | null }[],
    withdrawals: { specification_number: number, identity: string, name: string, party_id: string | null, last_in_file_at: string, withdrawn_in_file_at: string | null, never_filed: boolean }[],
    famansforetag: boolean | null,
    famansforetag_derivation: { derived: boolean, top_four_votes_pct: number, holders: number },
    contact: { name: string | null, phone: string | null, email: string | null },
    last_generated_at: string | null,
    blockers: { code: string, message_sv: string, party_id?: string }[],
    warnings: { code: string, message_sv: string, vouchers?: string, amount?: number }[],
    ready: boolean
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
    "income_year": 2026,
    "deadline": "2027-02-01",
    "ready": false,
    "blockers": [
      {
        "code": "KU31_FAMANS_UNANSWERED",
        "message_sv": "Svara på om bolaget är ett fåmansföretag..."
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

### `POST /api/v1/companies/{companyId}/shareholder-contributions`

**Register and book an aktieägartillskott (villkorat or ovillkorat), or the repayment of a villkorat one; or register one that is in the ledger already.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run`

A tillskott is booked to balanserat resultat when promised (K2 15.5): D bank (or 1685 while only promised) / K 2093 Erhållna aktieägartillskott. A repayment of a villkorat tillskott (K2 15.6) is a value transfer: it books D 2093 / K bank only on a stämma decision (decided_by, decided_on) and within the fritt eget kapital on the decision day (ABL 17:3). With already_booked nothing is posted: a tillskott or repayment that is in the ledger already, such as in the ingående balans after an SIE import, enters the register, so that a later repayment can point at it. Name the shareholder by party_id or by name. Dry-runnable.

**Use when:** A shareholder put money into the company without shares or a loan, a villkorat tillskott is repaid, or the ledger holds a tillskott on 2093 that the register does not.
**Do not use for:** A loan from the owner (a liability on 2393/2893) or a nyemission (POST /capital-changes).

**Pitfalls:**
- CONTRIBUTION_NOT_CONDITIONAL: only a villkorat tillskott is repaid.
- CONTRIBUTION_REPAYMENT_EXCEEDS: more than what is left of the tillskott.
- CONTRIBUTION_REPAYMENT_DECISION_MISSING: a repayment needs the stämma (decided_by arsstamma or extra_stamma) and its decided_on.
- CONTRIBUTION_REPAYMENT_EXCEEDS_FREE_EQUITY: the fritt eget kapital on the decision day does not cover it.
- CONTRIBUTION_ALREADY_BOOKED: the same shareholder, day and amount is booked already, most often by this request when its answer was lost. Only for another payment: send the ids a dry run gives in same_booked_contribution_ids as besides_contribution_ids, with a new Idempotency-Key.
- CAPITAL_STEP_IN_PROGRESS: an earlier try may still be under way. Wait 15 minutes; one that posted nothing is then taken back by the next try, sent with a new Idempotency-Key.
- A tillskott in an imported ingående balans or an earlier verifikat needs already_booked: true; without it the amount is booked a second time.
- already_booked: enter each tillskott with its original amount and day, then each repayment made since, with its stämma decision. A repayment entered so is not checked against the fritt eget kapital, but it lowers what is left for the next one. One entered wrong is removed in Accounted (Bolaget, Kapital).
- CONTRIBUTION_ABOVE_LEDGER (warning): the register holds more than the balance on 2093. Check the amount, and whether an earlier repayment is missing; enter that one first.
- CAPITAL_VOUCHER_UNLINKED: a posted verifikat that no contribution names looks like this one. Check it and enter this one with already_booked: true, with a new Idempotency-Key.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  kind?: "contribution" | "repayment" | null,
  party_id?: string | null,
  holder_name?: string | null,
  holder_kind?: "person" | "company" | null,
  holder_org_number?: string | null,
  promised_on: string,
  amount: number,
  conditional?: boolean | null,
  repays_contribution_id?: string | null,
  decided_on?: string | null,
  decided_by?: "arsstamma" | "extra_stamma" | "styrelse" | null,
  decision_id?: string | null,
  document_id?: string | null,
  already_booked?: boolean | null,
  counter_account?: string | null,
  besides_contribution_ids?: string[] | null,
  note?: string | null
}
```

Example request:
```json
{
  "party_id": "9c1e…",
  "promised_on": "2026-03-01",
  "amount": 50000,
  "conditional": true
}
```

Response `200`:
```ts
{
  data: {
    shareholder_contribution_id: string,
    kind: "contribution" | "repayment",
    party_id: string,
    amount: number,
    journal_entry_id: string | null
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
    "shareholder_contribution_id": "2f4a…",
    "kind": "contribution",
    "party_id": "9c1e…",
    "amount": 50000,
    "journal_entry_id": "7a2b…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```
