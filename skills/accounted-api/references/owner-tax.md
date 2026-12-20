<!-- GENERATED FILE, do not edit. Source: lib/api/v1 registry + scripts/api-skill/overlays. Regenerate with `npm run apiskill:generate`. -->

# Owner tax (Bolaget) endpoints

The K10 underlag per owner and income year under the 3:12 rules from 2026 (grundbelopp, lönebaserat utrymme, interest on the omkostnadsbelopp, dividend and sparat utdelningsutrymme, each line with its source), the owner loan register with the loan prohibition check (ABL 21 kap.), the 21:10 special list and the ledger reconciliation, and the KU20 status for interest paid to owners. Nothing books. The KU20 file carries personnummer and is downloaded in Accounted only. Every endpoint answers 404 BOLAGET_DISABLED outside the rollout.

Conventions (auth, envelope, pagination, dry-run, idempotency, standard errors)
are in SKILL.md and are not repeated per endpoint.

### `GET /api/v1/companies/{companyId}/k10/{year}`

**Read the K10 underlag per delägare for an inkomstår: gränsbelopp, lönebaserat utrymme, dividend and sparat utdelningsutrymme.**
`scope:payroll:read · risk:low · idempotent`

For every natural-person holder: shares at the start of the year (aktiebok), the grundbelopp (4 IBB split per share, one per owner in all: split by the holdings when the owner has kvalificerade andelar in other fåmansföretag), the lönebaserat utrymme from the payroll's cash pay the year before (50 % of the owner's share above 8 IBB, for makar on both their shares together and split per share, at most 50 times the highest cash pay of the owner or a närstående, one person's and not the sum), interest on the omkostnadsbelopp above 100 000 kr, the dividend received, and what is carried forward. Each line names its source. The 3:12 rules after SFS 2025:1361; inkomstår 2026 onward.

**Use when:** An owner asks how much dividend is taxed at 20 %, or prepares K10.
**Do not use for:** Deciding a dividend (POST /dividends) or the company's own tax (INK2).

**Pitfalls:**
- The owner files K10; this is the underlag. Figures the books do not hold (sparat utdelningsutrymme, an omkostnadsbelopp from before the aktiebok) are entered with PUT /k10/{year}/owners/{party_id}.
- supported false: the year's inkomstbasbelopp or statslåneränta is not in Accounted yet, or the year is before the 2026 rules.
- unbooked_dividends: book each (POST /dividends/{id}/book) or cancel it. One recorded from the ledger and saved by half is refused there: cancel it and record the recipients again.
- K10_EQUITY_PAYOUT (a warning on every owner with a K10 here): a verifikat debits 2091 or 2098 against an asset and no dividend names it. Ask whether it was a dividend not already in the register; if so, record who received it, or the underlag leaves it out.
- K10_UNPAID_DIVIDEND (a warning on every owner with a K10 here): a verifikat moved fritt eget kapital to 2898 in the year, it belongs to no dividend the register has for the year, and all or part of it was unpaid when the year ended. Ask when it could be drawn: that is the year it is income, paid or not (IL 42 kap. 12 §), usually the day of the bolagsstämma. In this year and paid since: record who received it on its payout with accounted_record_ledger_dividend, decided_on being the day it was decided and paid_on the day it could be drawn, in this year; already recorded with days in a later year, cancel that record and record it again. In this year and still unpaid: the underlag leaves it out, so the owner adds it by hand.
- unlinked_dividend_payouts: a dividend booked on 2898 without the dividend register counts 0 kr for every owner until its recipients are entered. Of a dividend already in the register, book the decision if it is not booked and link the payout to it (POST /dividends/{id}/pay with journal_entry_id) instead; beside one already marked paid, its amount, payment_date or payout verifikat does not fit.
- applies false: the aktiebok holds no shares at the start of the year, or the company is not a fåmansföretag (confirmed under KU31, or as the aktiebok suggests): owners is empty.
- result null: the owner answered that the shares are not kvalificerade andelar (IL 57:4).
- The takbelopp (90 IBB) is shared by the owner and the närstående in the same närståendekrets, per company and year (IL 57:20 a); each underlag gives its owner the whole of it. K10_SERVICE_CEILING_SHARED: makar who both take dividend in tjänst together pass it.
- K10_REPAYMENT_NOT_INCLUDED: a minskning av aktiekapitalet för återbetalning registered in the year is not in the underlag yet.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `year` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    income_year: number,
    supported: boolean,
    supported_years: number[],
    unsupported_reason_sv: string | null,
    start_date: string,
    famansforetag: { value: boolean | null, confirmed: boolean, top_four_votes_pct: number },
    applies: boolean,
    not_applicable: "aktiebok_missing" | "not_famansforetag" | null,
    not_applicable_reason_sv: string | null,
    total_shares_at_start: number,
    payroll: { year: number, total: number, runs: number, opening_balance_amount: number, employees: number },
    payroll_ledger: { salary_cost: number | null, group_shares: number | null },
    owners: { party_id: string, name: string, identity: string | null, shares_at_start: number, dividend_received: number, inputs: { saved_dividend_space: number, cost_basis_override: number | null, payroll_base_override: number | null, own_pay_override: number | null, other_holdings_pct: number | null, spouse_party_id: string | null, qualified: boolean | null, note: string | null, updated_at: string | null }, inputs_saved: boolean, spouse: { party_id: string, name: string } | null, qualified: { value: boolean | null, source: "owner" | "pay" | null }, cost_basis: { register_amount: number, contributions_amount: number, amount: number, complete: boolean, gaps_sv: string[] }, result: { lines: { key: "ownership_share" | "basic_amount_company" | "basic_amount" | "payroll_base" | "payroll_owner_share" | "payroll_spouse_share" | "payroll_deduction" | "wage_space_before_cap" | "own_pay" | "own_pay_cap" | "wage_space" | "cost_basis" | "cost_basis_threshold" | "interest_rate" | "capital_interest" | "annual_limit" | "saved_space_brought_forward" | "total_limit" | "dividend" | "dividend_within_limit" | "dividend_capital_taxable" | "dividend_service" | "dividend_above_ceiling" | "saved_space_carried_forward", label_sv: string, amount: number, unit: "sek" | "percent", source: "register" | "payroll" | "ledger" | "owner" | "rule" | "computed", detail_sv: string }[], basic_amount: number, wage_space: number, capital_interest: number, annual_limit: number, total_limit: number, dividend: number, dividend_within_limit: number, dividend_service: number, dividend_above_ceiling: number, saved_space_carried_forward: number } | null, blankett: { blankett: string, edition: string, filoverforing_opens: string, fields: { point: string | null, code: string, label_sv: string, value: number }[], owner_completes_sv: string[] } | null, warnings: { code: string, message_sv: string }[] }[],
    unbooked_dividends: number,
    unlinked_dividend_payouts: { journal_entry_id: string, voucher: string, entry_date: string, description: string, amount: number }[],
    company_holders: { party_id: string, name: string, shares: number }[]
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
    "supported": true,
    "owners": [
      {
        "party_id": "9c1e…",
        "name": "Anna Ek",
        "result": {
          "total_limit": 750000,
          "saved_space_carried_forward": 650000
        }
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

### `PUT /api/v1/companies/{companyId}/k10/{year}/owners/{partyId}`

**Save what a delägare enters for the K10 underlag of a year: sparat utdelningsutrymme, an omkostnadsbelopp, a löneunderlag or own pay that differs from the payroll.**
`scope:companies:write · risk:low · idempotent · dry-run · reversible`

Upserts the owner's figures for the inkomstår (omitted fields keep their value; null clears an override) and answers the recomputed underlag. Nothing is booked or filed. Dry-runnable.

**Use when:** The owner gives last year's sparat utdelningsutrymme, or the K10 shows a warning that a figure is missing.
**Do not use for:** Changing the aktiebok or the payroll: correct them where they are kept.

**Pitfalls:**
- K10_OWNER_NOT_FOUND: the party held no shares at the start of the year and received no dividend in it.
- K10_SPOUSE_INVALID: the spouse must be another delägare of the company who held shares at the start of the year and is not paired with someone else.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `year` | path | `string` | yes |  |
| `partyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  saved_dividend_space?: number | null,
  cost_basis_override?: number | null,
  payroll_base_override?: number | null,
  own_pay_override?: number | null,
  other_holdings_pct?: number | null,
  qualified?: boolean | null,
  spouse_party_id?: string | null,
  note?: string | null
}
```

Example request:
```json
{
  "party_id": "9c1e…",
  "income_year": 2026,
  "saved_dividend_space": 120000
}
```

Response `200`:
```ts
{
  data: {
    party_id: string,
    income_year: number,
    inputs: { saved_dividend_space: number, cost_basis_override: number | null, payroll_base_override: number | null, own_pay_override: number | null, other_holdings_pct: number | null, spouse_party_id: string | null, qualified: boolean | null, note: string | null, updated_at: string | null },
    result: { lines: { key: "ownership_share" | "basic_amount_company" | "basic_amount" | "payroll_base" | "payroll_owner_share" | "payroll_spouse_share" | "payroll_deduction" | "wage_space_before_cap" | "own_pay" | "own_pay_cap" | "wage_space" | "cost_basis" | "cost_basis_threshold" | "interest_rate" | "capital_interest" | "annual_limit" | "saved_space_brought_forward" | "total_limit" | "dividend" | "dividend_within_limit" | "dividend_capital_taxable" | "dividend_service" | "dividend_above_ceiling" | "saved_space_carried_forward", label_sv: string, amount: number, unit: "sek" | "percent", source: "register" | "payroll" | "ledger" | "owner" | "rule" | "computed", detail_sv: string }[], basic_amount: number, wage_space: number, capital_interest: number, annual_limit: number, total_limit: number, dividend: number, dividend_within_limit: number, dividend_service: number, dividend_above_ceiling: number, saved_space_carried_forward: number } | null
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
    "party_id": "9c1e…",
    "income_year": 2026,
    "inputs": {
      "saved_dividend_space": 120000
    },
    "result": {
      "total_limit": 870000
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/ku20/{year}`

**Read the KU20 status of an inkomstår: interest the company paid to natural persons on their loans, the tax withheld, and what blocks the file.**
`scope:companies:read · risk:low · idempotent`

Per recipient the year's interest (field 503) and tax withheld (field 001) in whole kronor, whether field 061 is marked (a delägare in a fåmansföretag), the 30 % withheld on interest to every natural person (SFL 10:15), and the blockers. The file itself is downloaded in Accounted by an owner or administrator: it carries personnummer.

**Use when:** Before 31 January, to see whether KU20 for last year can be filed.
**Do not use for:** Getting the file: there is no machine door for it. KU31 (GET /ku31/{year}) for dividends.

**Pitfalls:**
- KU20_NO_RECIPIENTS: enter the year's interest per loan first (POST /owner-loans/{id}/interest).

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
    file_supported: boolean,
    famansforetag: { value: boolean | null, confirmed: boolean },
    recipients: { party_id: string, name: string, identity: string | null, interest: number, tax_withheld: number, reported_interest: number, reported_tax: number, delagare: boolean, expected_tax: number, reason: "personnummer_missing" | null }[],
    withdrawals: { specification_number: number, identity: string, name: string, party_id: string | null, last_in_file_at: string, withdrawn_in_file_at: string | null, never_filed: boolean }[],
    legal_person_interest: number,
    contact: { name: string | null, phone: string | null, email: string | null },
    blockers: { code: string, message_sv: string, party_id?: string }[],
    warnings: { code: string, message_sv: string, party_id?: string }[],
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
        "code": "KU20_CONTACT_MISSING",
        "message_sv": "Ange kontaktperson…"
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

### `GET /api/v1/companies/{companyId}/owner-loans`

**Read the owner loan register: loans and security between the company and its owners, board, VD and related persons, with the låneförbud check and the ledger reconciliation.**
`scope:companies:read · risk:low · idempotent`

Every loan with its counterparty (name and masked identity), direction, BAS account, principal and outstanding, terms, the ABL 21 kap. assessment (in the circle, the exception, whether it goes on the 21:10 special list) and the interest per year; and per account, the register against the ledger balance on as_of, with 1360-1368, 1680, 1685, 2393 and 2893 scanned even without a registered loan (a debit on 2893 means a närstående owes the company). Read-only.

**Use when:** Before booking a payment to or from an owner, at year end, or when asked whether a loan to an owner is allowed.
**Do not use for:** Aktieägartillskott (GET /capital-events) or ordinary supplier debts.

**Pitfalls:**
- loan_ban.status prohibited is a warning: the check cannot see every relation; the person decides.
- A reconciliation difference means the register or the ledger needs an update; nothing is corrected automatically.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `as_of` | query | `string \| null` | no | The day to reconcile on (YYYY-MM-DD); today when omitted. |

Response `200`:
```ts
{
  data: {
    as_of: string,
    loans: { owner_loan_id: string, party: { party_id: string, name: string, kind: "person" | "company", identity: string | null }, related_to: { party_id: string, name: string } | null, kind: "loan" | "security", direction: "lends" | "borrows", relation: "none" | "group_insider" | "related_person" | "controlled_entity", relation_detail: string | null, account: string | null, principal: number, outstanding: number, interest_rate: number | null, start_date: string, maturity_date: string | null, terms: string | null, document_id: string | null, exception: "none" | "group_company" | "business_loan" | "dispensation", exception_note: string | null, status: "active" | "repaid" | "cancelled", repaid_on: string | null, note: string | null, loan_ban: { status: "not_applicable" | "outside_circle" | "exception" | "prohibited", circle: ("holder" | "board" | "ceo" | "group_insider" | "related_person" | "controlled_entity")[], exception: "group_company" | "business_loan" | "dispensation" | "small_holding" | null, special_list: boolean, warnings: { code: string, message_sv: string, message_en: string }[] }, interest: { income_year: number, interest_amount: number, tax_withheld: number }[] }[],
    reconciliation: { account: string, register_amount: number, ledger_amount: number | null, difference: number | null, matches: boolean | null, owner_loan_ids: string[], flag: "owed_by_related" | "unregistered" | null }[],
    flagged: number,
    ledger_flagged: number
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
    "as_of": "2026-12-31",
    "loans": [
      {
        "owner_loan_id": "2f4a…",
        "direction": "borrows",
        "account": "2893",
        "outstanding": 200000
      }
    ],
    "reconciliation": [
      {
        "account": "2893",
        "register_amount": 200000,
        "ledger_amount": 200000,
        "matches": true
      }
    ],
    "flagged": 0
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/owner-loans`

**Register a loan between the company and an owner, board member, VD or related person, or security the company gave for one; checked against the låneförbud (ABL 21 kap.).**
`scope:companies:write · risk:medium · idempotent · dry-run`

Records the counterparty, direction, BAS account (1685 or 2893 when omitted), principal, interest, terms and the exception claimed. A loan from the company to someone in the ABL 21:1 circle without an exception is warned about (LOAN_BAN_PROHIBITED), never refused. Nothing is booked: the payout is booked as any verifikat. Dry-runnable.

**Use when:** An owner lends money to the company, or the company lends to or guarantees for an insider.
**Do not use for:** Aktieägartillskott (POST /shareholder-contributions) or dividends.

**Pitfalls:**
- OWNER_LOAN_ACCOUNT_INVALID: a loan the company gives sits on 1360-1368 or 1680-1689, one it takes on 2390-2399 or 2890-2899.
- A personnummer is never sent: name a new person, and the personnummer is added in Accounted.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  party_id?: string | null,
  party_name?: string | null,
  party_kind?: "person" | "company" | null,
  party_org_number?: string | null,
  kind?: "loan" | "security" | null,
  direction: "lends" | "borrows",
  relation?: "none" | "group_insider" | "related_person" | "controlled_entity" | null,
  related_to_party_id?: string | null,
  relation_detail?: string | null,
  account?: string | null,
  principal: number,
  outstanding?: number | null,
  interest_rate?: number | null,
  start_date: string,
  maturity_date?: string | null,
  terms?: string | null,
  document_id?: string | null,
  exception?: "none" | "group_company" | "business_loan" | "dispensation" | null,
  exception_note?: string | null,
  note?: string | null
}
```

Example request:
```json
{
  "party_id": "9c1e…",
  "direction": "borrows",
  "principal": 200000,
  "interest_rate": 5,
  "start_date": "2026-03-01"
}
```

Response `200`:
```ts
{
  data: {
    owner_loan_id: string,
    party_id: string,
    kind: "loan" | "security",
    direction: "lends" | "borrows",
    account: string | null,
    principal: number,
    outstanding: number,
    loan_ban: { status: "not_applicable" | "outside_circle" | "exception" | "prohibited", exception: "group_company" | "business_loan" | "dispensation" | "small_holding" | null, special_list: boolean }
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
    "owner_loan_id": "2f4a…",
    "party_id": "9c1e…",
    "kind": "loan",
    "direction": "borrows",
    "account": "2893",
    "principal": 200000,
    "outstanding": 200000,
    "loan_ban": {
      "status": "not_applicable",
      "exception": null,
      "special_list": false
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/owner-loans/{id}`

**Update an owner loan: outstanding after a repayment, terms, the exception claimed, or mark it repaid or cancelled.**
`scope:companies:write · risk:medium · idempotent · dry-run`

Changes only what is sent (null clears a field). Status repaid needs repaid_on and sets outstanding to 0; cancelled is for a loan registered by mistake and is final. The låneförbud check runs again and warns. Nothing is booked. Dry-runnable.

**Use when:** An owner loan was partly or fully repaid, or its terms changed.
**Do not use for:** The year's interest (POST /owner-loans/{id}/interest).

**Pitfalls:**
- OWNER_LOAN_STATUS_INVALID: a cancelled loan does not change.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  relation?: "none" | "group_insider" | "related_person" | "controlled_entity" | null,
  related_to_party_id?: string | null,
  relation_detail?: string | null,
  account?: string | null,
  principal?: number | null,
  outstanding?: number | null,
  interest_rate?: number | null,
  maturity_date?: string | null,
  terms?: string | null,
  document_id?: string | null,
  exception?: "none" | "group_company" | "business_loan" | "dispensation" | null,
  exception_note?: string | null,
  status?: "active" | "repaid" | "cancelled" | null,
  repaid_on?: string | null,
  note?: string | null
}
```

Example request:
```json
{
  "owner_loan_id": "2f4a…",
  "status": "repaid",
  "repaid_on": "2026-11-30"
}
```

Response `200`:
```ts
{
  data: {
    owner_loan_id: string,
    status: "active" | "repaid" | "cancelled",
    outstanding: number,
    loan_ban: { status: "not_applicable" | "outside_circle" | "exception" | "prohibited", exception: "group_company" | "business_loan" | "dispensation" | "small_holding" | null, special_list: boolean }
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
    "owner_loan_id": "2f4a…",
    "status": "repaid",
    "outstanding": 0,
    "loan_ban": {
      "status": "not_applicable",
      "exception": null,
      "special_list": false
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/owner-loans/{id}/interest`

**Record the interest on an owner loan for an inkomstår and the tax withheld: the figures KU20 reports.**
`scope:companies:write · risk:low · idempotent · dry-run · reversible`

Upserts the year's interest paid (company borrows) or received (company lends) and the preliminary tax withheld. Warns when 30 % was not withheld on interest the company pays to a natural person (SFL 10:15, 11:25), owner or not. Nothing is booked. Dry-runnable.

**Use when:** At year end, before KU20, or when the interest was paid.
**Do not use for:** Booking the interest (a verifikat on 8400-8499 or 8300-8399).

**Pitfalls:**
- The tax withheld cannot exceed the interest.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ income_year: number, interest_amount: number, tax_withheld?: number | null, note?: string | null }
```

Example request:
```json
{
  "owner_loan_id": "2f4a…",
  "income_year": 2026,
  "interest_amount": 8000,
  "tax_withheld": 2400
}
```

Response `200`:
```ts
{
  data: { owner_loan_id: string, income_year: number, interest_amount: number, tax_withheld: number },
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
    "owner_loan_id": "2f4a…",
    "income_year": 2026,
    "interest_amount": 8000,
    "tax_withheld": 2400
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```
