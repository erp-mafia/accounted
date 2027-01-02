<!-- GENERATED FILE, do not edit. Source: lib/api/v1 registry + scripts/api-skill/overlays. Regenerate with `npm run apiskill:generate`. -->

# Periods and registers endpoints

Fiscal periods and their lock/close/year-end lifecycle (async operations), accrual schedules (periodiseringar: re-plan the months not yet posted), the BAS chart of accounts, cost-center/project dimensions, the compliance pre-flight check, the company's deadlines (list them, tick one off), reading filed VAT declarations (and beslut) from Skatteverket, the register of prior years' tax losses (underskott, IL 40 kap.) per fiscal year, and the company's commitments: agreements with their expected payments, ställda säkerheter and eventualförpliktelser, and the group structure. Under K3: the deferred tax inputs of a year, the 18.7 model for own development, and the transition to K3 (kap. 35: start, relief and note facts, commit).

Conventions (auth, envelope, pagination, dry-run, idempotency, standard errors)
are in SKILL.md and are not repeated per endpoint.

### `PATCH /api/v1/companies/{companyId}/accounting-policies`

**Choose the K3 model for internally generated intangible assets: expense or capitalise (punkt 18.7).**
`scope:companies:write · risk:medium · idempotent · dry-run · reversible`

K3 punkt 18.7: a company applies either the kostnadsföringsmodell (expense) or the aktiveringsmodell (capitalise) to all its own development. Only the aktiveringsmodell lets own development be capitalised on 1010/1019, and a capitalised amount is moved to the fond för utvecklingsutgifter at year-end (ÅRL 4:2). K3 companies only. Switching away from capitalise while capitalised own development is on the register is a change of accounting policy (K3 kap. 10) and is refused. Owners and admins only. Dry-runnable.

**Use when:** A K3 company starts capitalising own development, or states that it expenses it.
**Do not use for:** Purchased intangibles (always capitalised on 1090/1099) or K2 companies (own development is always expensed).

**Pitfalls:**
- 422 DEVELOPMENT_MODEL_REFUSED for a K2 company or a switch away from capitalise with own development capitalised.
- 403 FORBIDDEN for a member who is not an owner or admin.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ development_expenditure_model: "expense" | "capitalise" }
```

Example request:
```json
{
  "development_expenditure_model": "capitalise"
}
```

Response `200`:
```ts
{
  data: { development_expenditure_model: "expense" | "capitalise" },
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
    "development_expenditure_model": "capitalise"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/accounts`

**List chart-of-accounts entries (BAS chart).**
`scope:reports:read · risk:low · idempotent`

Returns the company's own chart of accounts (kontoplan), ordered by account_number, which is the BAS sequence (a longer sub-account number such as 19301 sorts directly after 1930). This is not the full BAS 2026 catalogue: a new company starts with a small set of accounts seeded for its company form, and standard BAS accounts join the chart when the user activates them, when an import brings them in, or automatically the first time a verifikat posts to one. Filter with ?class=<0-9>, the first digit of account_number: 1 assets; 2 equity, untaxed reserves and liabilities; 3 operating revenue; 4 goods, materials and subcontracted services; 5 external expenses for premises, leasing, energy, consumables, repairs, vehicles, freight, travel, and advertising and PR; 6 other external expenses such as selling costs, office supplies, telecom, insurance, administration, accounting, IT and consulting services, and hired staff; 7 personnel costs, plus write-downs and depreciation (77xx-78xx); 8 financial items, year-end appropriations (88xx), and tax and the year's result (89xx). Classes 0 and 9 are outside BAS's 1-8 (free for company use) and appear only on internal accounts, typically carried over from an imported chart. Only active accounts are returned by default; pass ?active=false to include deactivated ones.

**Use when:** You need account numbers and names to render verifikation tables, build a custom report, check that an account is active before booking to it, or look up an account's type, normal balance, SRU code or VAT defaults.
**Do not use for:** Fetching balances: use the trial-balance report. Creating, editing, deactivating or deleting accounts: POST /accounts, PATCH and DELETE /accounts/{number}, POST /accounts/activate and /accounts/deactivate.

**Pitfalls:**
- account_number is a STRING: "1930", not 1930. BAS numbers have four digits; a chart imported from another system can also carry longer sub-account numbers such as "19301".
- An account missing from this list is not necessarily unusable. Posting to a standard BAS 2026 account that is not in the chart adds it automatically; posting to a deactivated account, or to a non-BAS number the chart does not contain, fails with ACCOUNTS_NOT_IN_CHART.
- is_system_account=true marks the accounts seeded when the company was created (such as 1510, 1930, 2440, 2611 and 3001). They cannot be deleted and bulk deactivation skips them, but they can still be renamed and deactivated one at a time.
- normal_balance belongs to the account, not to account_type: contra accounts go against their type, such as 1219 (accumulated depreciation, an asset with a credit balance) and 3730 (discounts given, revenue with a debit balance).
- default_vat_rate is a fraction (0, 0.06, 0.12 or 0.25), not a percentage. default_vat_treatment overrides the built-in BAS mapping for the momsdeklaration and is null unless someone set it; it can only be set on class 3 (sales treatments) and classes 4-6 (reverse-charge purchase treatments).
- sort_order is a stored display hint, not a sequence to rely on: every account seeded at company creation carries 0. The list already comes in BAS order.
- Deactivated accounts are excluded by default; pass ?active=false to include them. A deactivated account keeps its history and balances but cannot be used on new verifikat.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `class` | query | `string` | no | Account class, the first digit of account_number (0-9). BAS uses 1-8; 0 and 9 appear only on internal accounts, typically carried over from an imported chart. |
| `active` | query | `"true" \| "false"` | no | false also returns deactivated accounts. Default: active accounts only. |

Response `200`:
```ts
{
  data: {
    accounts: { account_number: string, account_name: string, account_class: number, account_group: string, account_type: "asset" | "equity" | "liability" | "untaxed_reserves" | "revenue" | "expense", normal_balance: "debit" | "credit", is_system_account: boolean, is_active: boolean, description: string | null, default_vat_code: string | null, default_vat_rate: number | null, default_vat_treatment: "standard_25" | "reduced_12" | "reduced_6" | "exempt" | "reverse_charge_domestic" | "reverse_charge_eu_goods" | "reverse_charge_eu_services" | "reverse_charge_non_eu_services" | "export_goods" | "export_services" | "vmb" | "rental_voluntary" | "oss" | "triangulation_eu_goods" | "own_use" | "import_goods" | "foreign_registration" | null, sru_code: string | null, sort_order: number | null }[]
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
    "accounts": [
      {
        "account_number": "1930",
        "account_name": "Företagskonto / checkkonto",
        "account_class": 1,
        "account_group": "19",
        "account_type": "asset",
        "normal_balance": "debit",
        "is_system_account": true,
        "is_active": true,
        "description": null,
        "default_vat_code": null,
        "default_vat_rate": null,
        "default_vat_treatment": null,
        "sru_code": "7281",
        "sort_order": 0
      },
      {
        "account_number": "3001",
        "account_name": "Försäljning inom Sverige, 25 % moms",
        "account_class": 3,
        "account_group": "30",
        "account_type": "revenue",
        "normal_balance": "credit",
        "is_system_account": true,
        "is_active": true,
        "description": null,
        "default_vat_code": null,
        "default_vat_rate": 0.25,
        "default_vat_treatment": null,
        "sru_code": "7410",
        "sort_order": 0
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

### `POST /api/v1/companies/{companyId}/accounts`

**Add an account to the chart of accounts (kontoplan).**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Adds an account to the company's kontoplan. A BAS 2026 number needs nothing but the number: name, account_type, normal_balance, description and SRU code are prefilled from the catalogue, and anything you send wins. A number outside BAS 2026 must name account_name, account_type and normal_balance. account_class and account_group derive from the number. A default_vat_treatment without a default_vat_rate derives the booking rate. Idempotent. Dry-runnable.

**Use when:** A verifikat needs an account the chart does not carry: a company-specific sub-account, or a BAS account the company has not used yet.
**Do not use for:** Reactivating a deactivated account (PATCH is_active=true, or POST /accounts/activate) or bulk-adding standard BAS accounts (POST /accounts/activate).

**Pitfalls:**
- account_number is a STRING of exactly 4 digits: "5410", not 5410.
- The account_type must fit the class, the first digit: 1 asset; 2 equity, liability or untaxed_reserves (21xx only); 3 revenue; 4-7 expense; 8 revenue or expense. A mismatch returns 400 ACCOUNT_TYPE_CLASS_CONFLICT.
- A number already in the chart returns 409 ACCOUNT_EXISTS, or ACCOUNT_EXISTS_INACTIVE when it was deactivated: reactivate it instead.
- default_vat_rate is a fraction (0, 0.06, 0.12, 0.25), not a percentage.
- vat_box (momsruta override) only fits 26xx VAT accounts other than 2650.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  account_number: string,
  account_name?: string,
  account_type?: "asset" | "equity" | "liability" | "revenue" | "expense" | "untaxed_reserves",
  normal_balance?: "debit" | "credit",
  description?: string,
  default_vat_code?: string,
  default_vat_rate?: 0,
  default_vat_treatment?: "standard_25",
  vat_box?: "10",
  sru_code?: string
}
```

Example request:
```json
{
  "account_number": "5410"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    account_number: string,
    account_name: string,
    account_class: number,
    account_group: string,
    account_type: "asset" | "equity" | "liability" | "revenue" | "expense" | "untaxed_reserves",
    normal_balance: "debit" | "credit",
    plan_type: string | null,
    is_active: boolean,
    is_system_account: boolean,
    description: string | null,
    default_vat_code: string | null,
    default_vat_rate: number | null,
    default_vat_treatment: "standard_25" | "reduced_12" | "reduced_6" | "exempt" | "reverse_charge_domestic" | "reverse_charge_eu_goods" | "reverse_charge_eu_services" | "reverse_charge_non_eu_services" | "export_goods" | "export_services" | "vmb" | "rental_voluntary" | "oss" | "triangulation_eu_goods" | "own_use" | "import_goods" | "foreign_registration" | null,
    vat_box: "10" | "11" | "12" | "30" | "31" | "32" | "48" | "60" | "61" | "62" | null,
    sru_code: string | null,
    sort_order: number | null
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
    "id": "8d0e…",
    "account_number": "5410",
    "account_name": "Förbrukningsinventarier",
    "account_class": 5,
    "account_group": "54",
    "account_type": "expense",
    "normal_balance": "debit",
    "plan_type": "full_bas",
    "is_active": true,
    "is_system_account": false,
    "description": null,
    "default_vat_code": null,
    "default_vat_rate": null,
    "default_vat_treatment": null,
    "vat_box": null,
    "sru_code": "7321",
    "sort_order": 5410
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/accounts/{number}`

**Edit or deactivate an account in the chart of accounts.**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Sparse update of one kontoplan account: name, description, VAT defaults (code, booking rate, treatment), momsruta override (vat_box), SRU code and is_active (false deactivates it: history and balances stay, new verifikat cannot use it). An empty string or null clears a text field. The number, class, type and normal balance are fixed: an account that should be something else is a new account. A treatment without a rate derives the booking rate only when none is stored. Idempotent. Dry-runnable.

**Use when:** An account needs a clearer name, other VAT defaults or SRU mapping, or should stop (or start again) being offered for bookings.
**Do not use for:** Removing an unused account (DELETE) or deactivating many at once (POST /accounts/deactivate).

**Pitfalls:**
- The path takes the account number as a STRING, e.g. /accounts/5410.
- At least one field must be sent: an empty body returns 400 ACCOUNT_NOTHING_TO_UPDATE.
- default_vat_treatment must fit the class (400 ACCOUNT_VAT_TREATMENT_CLASS); null restores the BAS mapping.
- vat_box only fits 26xx VAT accounts other than 2650; null restores the BAS momsruta.
- The momsdeklaration reads an account by its settings as they are now, filed periods included: when a change of default_vat_treatment, default_vat_rate, vat_box or the name of a sales account (class 3) changes how it is read while the account has lines in a period already filed, the dry run's preview.warnings and the answer's warnings carry ACCOUNT_VAT_CHANGE_FILED_PERIODS naming those periods. The change is saved anyway.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `number` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  account_name?: string,
  description?: string,
  default_vat_code?: string,
  default_vat_rate?: 0,
  default_vat_treatment?: "standard_25",
  vat_box?: "10",
  sru_code?: string,
  is_active?: boolean
}
```

Example request:
```json
{
  "account_name": "Verktyg och inventarier"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    account_number: string,
    account_name: string,
    account_class: number,
    account_group: string,
    account_type: "asset" | "equity" | "liability" | "revenue" | "expense" | "untaxed_reserves",
    normal_balance: "debit" | "credit",
    plan_type: string | null,
    is_active: boolean,
    is_system_account: boolean,
    description: string | null,
    default_vat_code: string | null,
    default_vat_rate: number | null,
    default_vat_treatment: "standard_25" | "reduced_12" | "reduced_6" | "exempt" | "reverse_charge_domestic" | "reverse_charge_eu_goods" | "reverse_charge_eu_services" | "reverse_charge_non_eu_services" | "export_goods" | "export_services" | "vmb" | "rental_voluntary" | "oss" | "triangulation_eu_goods" | "own_use" | "import_goods" | "foreign_registration" | null,
    vat_box: "10" | "11" | "12" | "30" | "31" | "32" | "48" | "60" | "61" | "62" | null,
    sru_code: string | null,
    sort_order: number | null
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
    "id": "8d0e…",
    "account_number": "5410",
    "account_name": "Verktyg och inventarier",
    "account_class": 5,
    "account_group": "54",
    "account_type": "expense",
    "normal_balance": "debit",
    "plan_type": "full_bas",
    "is_active": true,
    "is_system_account": false,
    "description": null,
    "default_vat_code": null,
    "default_vat_rate": null,
    "default_vat_treatment": null,
    "vat_box": null,
    "sru_code": "7321",
    "sort_order": 5410
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/accounts/{number}`

**Delete an account nothing has been booked on.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run`

Removes an account from the kontoplan. Refused for system accounts and for any account with journal lines in this company, on any entry status including drafts (BFL: a verifikat is immutable and its lines must keep resolving to an account). Deactivate those with PATCH is_active=false instead. Idempotent. Dry-runnable.

**Use when:** An account was added by mistake, or an imported chart carries accounts the company never used.
**Do not use for:** Retiring an account that has been used: deactivate it (PATCH is_active=false).

**Pitfalls:**
- An account with any journal line returns 409 ACCOUNT_IN_USE with details.usage_count.
- System accounts (seeded at company creation) return 400 ACCOUNT_SYSTEM_DELETE.
- A standard BAS account can be re-added later with POST /accounts or POST /accounts/activate.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `number` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { deleted: true, account_number: string },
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
    "account_number": "5410"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/accounts/activate`

**Activate BAS accounts in bulk.**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Makes each listed account bookable: a standard BAS 2026 number missing from the chart is added from the catalogue, a deactivated account is reactivated, an active one is skipped. Numbers that are neither in the chart nor in BAS 2026 are reported in `unknown`, not refused: add those one at a time with POST /accounts. Idempotent. Dry-runnable.

**Use when:** A booking failed with ACCOUNTS_NOT_IN_CHART, or you want a set of standard BAS accounts available before importing or booking.
**Do not use for:** A company-specific account outside BAS 2026 (POST /accounts with name, type and normal balance).

**Pitfalls:**
- account_numbers are STRINGS: ["5410", "6570"].
- Up to 2000 numbers per call; duplicates are counted once.
- Check `unknown` in the answer: those numbers were not added.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ account_numbers: string[] }
```

Example request:
```json
{
  "account_numbers": [
    "5410",
    "6570"
  ]
}
```

Response `200`:
```ts
{
  data: {
    accounts: { account_number: string }[],
    activated: number,
    reactivated: number,
    skipped: number,
    unknown: string[]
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
    "accounts": [
      {
        "account_number": "5410"
      }
    ],
    "activated": 1,
    "reactivated": 0,
    "skipped": 1,
    "unknown": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/accounts/deactivate`

**Deactivate accounts in bulk.**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Deactivates each listed account so it stops being offered for new bookings; history and balances stay. System accounts are always skipped, and accounts with journal lines, or in a VAT registration in another country, are skipped unless include_used=true (deactivating a used account hides its balance from the kontoplan). Already inactive numbers are counted, numbers not in the chart reported in `unknown`. Idempotent. Dry-runnable.

**Use when:** Tidying a chart imported from a previous system, where hundreds of accounts were never posted to.
**Do not use for:** Removing accounts for good (DELETE /accounts/{number}, unused accounts only).

**Pitfalls:**
- account_numbers are STRINGS.
- include_used defaults to false: used accounts come back in skipped_used.
- Reactivate with POST /accounts/activate or PATCH is_active=true.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ account_numbers: string[], include_used?: boolean }
```

Example request:
```json
{
  "account_numbers": [
    "6991",
    "7699"
  ]
}
```

Response `200`:
```ts
{
  data: {
    accounts: { account_number: string }[],
    deactivated: number,
    skipped_system: string[],
    skipped_used: string[],
    skipped_inactive: number,
    unknown: string[]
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
    "accounts": [
      {
        "account_number": "6991"
      }
    ],
    "deactivated": 1,
    "skipped_system": [],
    "skipped_used": [
      "7699"
    ],
    "skipped_inactive": 0,
    "unknown": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/accounts/oss-countries`

**Say which EU country each OSS account is for (unionsordningen).**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Sets the country, and for a sales account the VAT rate, that an OSS account is for, so the OSS underlag places the verifikat booked on it per country and rate without a webshop order behind them. A sales account is a class 3 account with VAT code oss: it takes one other EU country and that country's rate in percent. A VAT account is a 26xx account other than 2650: it takes the country whose OSS output VAT it holds, or EU when one account is shared by every country, and no rate. country null clears the account. Every account is checked before any is written: one that cannot take what it is given refuses the call. No verifikat changes. Idempotent. Dry-runnable.

**Use when:** A company books OSS sales on one account per country and rate (invoices, vouchers booked by hand, a ledger imported from another system) and the OSS underlag lists those verifikat as unaccounted. The underlag's accounts list names the accounts and what their names suggest.
**Do not use for:** Webshop orders booked through a Shopify country rule: the order row carries the country. The Swedish momsdeklaration: set default_vat_treatment or vat_box with PATCH /accounts/{number}.

**Pitfalls:**
- account_number and country are STRINGS. The country is two capital letters ("DE") and never SE.
- vat_rate is a percentage (19, 25.5), not a fraction, and belongs to sales accounts only.
- A class 3 account needs VAT code oss first (PATCH /accounts/{number} default_vat_treatment=oss).
- A VAT account that names no country is not read as OSS VAT: the sales booked with it then show no VAT.
- The name of an account is only a suggestion: check the country and the rate before setting them.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ accounts: { account_number: string, country: string | null, vat_rate?: number | null }[] }
```

Example request:
```json
{
  "accounts": [
    {
      "account_number": "3106",
      "country": "DE",
      "vat_rate": 19
    },
    {
      "account_number": "2670",
      "country": "EU"
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    accounts: { account_number: string, account_name: string, kind: "sales" | "vat", oss_country: string | null, oss_vat_rate: number | null }[],
    updated: number,
    unchanged: number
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
    "accounts": [
      {
        "account_number": "3106",
        "account_name": "Försäljning OSS Tyskland 19 %",
        "kind": "sales",
        "oss_country": "DE",
        "oss_vat_rate": 19
      },
      {
        "account_number": "2670",
        "account_name": "Utgående moms OSS",
        "kind": "vat",
        "oss_country": "EU",
        "oss_vat_rate": null
      }
    ],
    "updated": 2,
    "unchanged": 0
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/accrual-schedules`

**Create a periodisering by hand for an amount on 17xx/29xx that no invoice line in Accounted carries, with monthly catch-up.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run · reversible`

Ny periodisering. Spreads amount_sek over calendar months with the same installments and catch-up as an invoice plan. For a deferral (förutbetald kostnad on 17xx, förutbetald intäkt on 29xx) amount_sek is what remains to dissolve: it may not exceed the balance left on balance_account (from its latest ingående balans on, after every month already dissolved, by Accounted, by hand or by an imported voucher from an earlier system) less the months not yet posted of other active plans on the account, nor what the origin verifikat or ingående balans put there. Start at the first month not yet dissolved. An upplupen kostnad (29xx) or intäkt (17xx) has no such limit. release_day sets the day each month books on, the first month included (1-31, clamped to the month end, so 31 is the last day; the first of the month when omitted). Months already begun post at approval, a deferral's once its day has come; the rest post through the nightly accrual run. Dry-runnable: the dry run answers each month with the day it books on (booking_date; null for a month already due that no open period can take), and available_sek, and writes nothing.

**Use when:** A migration brought a running periodisering whose remaining months must keep dissolving, or a bank booking or the ingående balans put an annual insurance, licence or rent on 17xx/29xx without an invoice line in Accounted.
**Do not use for:** An invoice line in Accounted (periodisera on that line), changing an existing plan (replan it), or undoing one (cancel it).

**Pitfalls:**
- For a migrated plan give the REMAINING amount and the first month not yet dissolved: the earlier system's dissolutions are already in the books, and booking a month twice is refused with 400 ACCRUAL_BALANCE_EXCEEDED (details.available_sek says what is left).
- Without origin_journal_entry_id a deferral comes from the ingående balans: 400 ACCRUAL_OPENING_BALANCE_MISSING when the account has none. A reversed origin is refused (ACCRUAL_ORIGIN_REVERSED).
- Give either months (1-120) or period_end. The amount is split in öre over every calendar month and sums exactly to amount_sek. target_account must be a resultatkonto, 3xxx-8xxx.
- Give release_day here when the first month should not book on the first: a month already posted keeps its date in a re-plan.
- Reversing the origin verifikat later cancels the plan and stornoes the months it posted.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  direction: "expense" | "revenue",
  amount_sek: number,
  balance_account: string,
  target_account: string,
  period_start: string,
  months?: number,
  period_end?: string,
  release_day?: number | null,
  description: string,
  dimensions?: Record<string, string>,
  origin_journal_entry_id?: string
}
```

Example request:
```json
{
  "direction": "expense",
  "amount_sek": 6000,
  "balance_account": "1790",
  "target_account": "6570",
  "period_start": "2026-07-01",
  "months": 6,
  "release_day": 31,
  "description": "Årsavgift bankpaket, resterande månader",
  "origin_journal_entry_id": "5b1e…"
}
```

Response `200`:
```ts
{
  data: {
    accrual_schedule_id: string,
    source_kind: "manual",
    direction: "expense" | "revenue",
    balance_account: string,
    target_account: string,
    total_amount: number,
    period_start: string,
    period_end: string,
    months: number,
    origin_journal_entry_id: string | null,
    posting_floor_date: string,
    release_day: number | null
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
    "accrual_schedule_id": "7f3c…",
    "source_kind": "manual",
    "direction": "expense",
    "balance_account": "1790",
    "target_account": "6570",
    "total_amount": 6000,
    "period_start": "2026-07-01",
    "period_end": "2026-12-31",
    "months": 6,
    "origin_journal_entry_id": "5b1e…",
    "posting_floor_date": "2026-01-10",
    "release_day": 31
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/accrual-schedules/{id}/cancel`

**Undo a periodisering set up by hand: cancel its months not yet posted and storno the months it posted.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run`

Ångra periodisering. The months not yet posted are cancelled and every month the plan posted is stornoed (dated today when today lies in that month's fiscal year, else on the month's own date), so the whole amount is back on the balance account. Only a manual plan: an invoice's plan is cancelled by crediting the invoice, and is taken here only to finish a credit that left a month unreversed. Dry-runnable: the dry run lists the months it would cancel and reverse.

**Use when:** A manual periodisering was set up wrong (amount, accounts, months), or the item it spreads no longer exists.
**Do not use for:** Booking the rest now (Lös upp nu), moving the end or the booking day (replan it), or an invoice's plan (credit the invoice).

**Pitfalls:**
- A month whose storno fails (a locked or closed year) keeps the plan active with failed_reversals > 0 and a last_error on the month that says what to do. Then cancel again: only the months still standing are reversed.
- Reversing the origin verifikat runs the same undo on its own.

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
    accrual_schedule_id: string,
    status: "cancelled" | "active",
    cancelled_months: number,
    reversed_entries: number,
    failed_reversals: number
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
    "accrual_schedule_id": "7f3c…",
    "status": "cancelled",
    "cancelled_months": 4,
    "reversed_entries": 2,
    "failed_reversals": 0
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/accrual-schedules/{id}/replan`

**Re-plan the months of a periodisering that are not yet posted (a new period end, the day each month books on), or rename it.**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Ändra periodisering. Posted months and their verifikat stay exactly as they are; what remains (total minus posted) is split equally over the calendar months of the new period that have no posted month, the same split a new schedule gets. release_day sets the day each month books on (1-31, clamped to the month end, so 31 is the last day; null is the first of the month). Months whose day has already come are booked at once. description renames the periodisering: months already posted keep their text, and a new name alone moves and posts nothing. A deferral only (förutbetald kostnad 17xx, förutbetald intäkt 29xx): an upplupen kostnad is refused. Dry-runnable: the dry run answers the months before and after and writes nothing.

**Use when:** The service period of a periodiserad invoice line changed (a contract ends early or runs longer), or the months should book on the day the period starts, e.g. the 14th for a rent running 14th to 13th. Also to rename a running periodisering.
**Do not use for:** Changing months already posted (correct those verifikat, or credit the invoice), booking the whole remainder now (Lös upp nu), or an upplupen kostnad on 29xx.

**Pitfalls:**
- period_end must be on or after the last posted month and leave at least one unposted month: 400 ACCRUAL_REPLAN_INVALID with details.reason otherwise.
- A schedule a credit is still settling (cancelled months) or that is not active cannot be re-planned.
- A month the posting run books between the dry run and the commit makes the commit answer 409 ACCRUAL_REPLAN_CONFLICT: re-read and retry.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ period_end?: string, release_day?: number | null, description?: string }
```

Example request:
```json
{
  "period_end": "2027-06-30",
  "release_day": 14
}
```

Response `200`:
```ts
{
  data: {
    accrual_schedule_id: string,
    period_start: string,
    period_end_before: string,
    period_end_after: string,
    release_day_before: number | null,
    release_day_after: number | null,
    description_before: string | null,
    description_after: string | null,
    remaining_amount: number,
    before: { period_month: string, amount: number, booking_date: string }[],
    after: { period_month: string, amount: number, booking_date: string }[],
    posted_now?: number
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
    "accrual_schedule_id": "7f3c…",
    "period_start": "2026-07-01",
    "period_end_before": "2026-12-31",
    "period_end_after": "2027-06-30",
    "release_day_before": null,
    "release_day_after": 14,
    "description_before": "Lokalhyra",
    "description_after": "Lokalhyra",
    "remaining_amount": 4000,
    "before": [
      {
        "period_month": "2026-11-01",
        "amount": 2000,
        "booking_date": "2026-11-01"
      }
    ],
    "after": [
      {
        "period_month": "2026-11-01",
        "amount": 500,
        "booking_date": "2026-11-14"
      }
    ],
    "posted_now": 0
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/agreement-obligations`

**List the payments the agreements say fall due, oldest first, with whether each arrived in the bank.**
`scope:companies:read · risk:low · idempotent`

From 60 days back by default (from, to narrow it). status expected: not seen yet; matched: a bank transaction (transaction_id) has the amount and date; missed: nothing arrived two weeks after the due date. Observation only: nothing is booked from these rows.

**Use when:** You need the upcoming payments of the company's agreements, or to see which rent or instalment was missed.
**Do not use for:** Supplier invoices or bank payments (they have their own lists).

**Pitfalls:**
- COMMITMENTS_UNAVAILABLE: Avtal och åtaganden is switched on company by company and is not on for this company (GET /capabilities says so under the year-end module); support switches it on, and a self-hosted instance lists the company in BOLAGET_COMPANY_IDS.
- AGREEMENT_NOT_FOUND: agreement_id is not an agreement of the company.
- An employment agreement (kind employment) says what an employee is paid, so it takes payroll:read as well: a key without it gets 403 INSUFFICIENT_SCOPE when it asks for one, and the lists leave it out.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `agreement_id` | query | `string` | no | Only this agreement's payments. |
| `status` | query | `"expected" \| "matched" \| "missed" \| "waived"` | no |  |
| `from` | query | `string` | no | yyyy-MM-dd, default 60 days back. |
| `to` | query | `string` | no | yyyy-MM-dd, inclusive. |

Response `200`:
```ts
{
  data: {
    obligations: { obligation_id: string, agreement_id: string, agreement_title: string, kind: string, due_on: string, amount: number, currency: string, direction: "out" | "in", status: "expected" | "matched" | "missed" | "waived", amount_is_estimate: boolean, transaction_id: string | null }[]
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
    "obligations": [
      {
        "obligation_id": "c1d2…",
        "agreement_id": "6b2e…",
        "agreement_title": "Hyresavtal kontor Vasagatan",
        "kind": "payment",
        "due_on": "2026-11-01",
        "amount": 12500,
        "currency": "SEK",
        "direction": "out",
        "status": "expected",
        "amount_is_estimate": false,
        "transaction_id": null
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

### `GET /api/v1/companies/{companyId}/agreements`

**List the company's agreements (rent, leases, loans, subscriptions, insurance, permits, IP, domains, guarantees and more) with the next payment and the notice and end dates.**
`scope:companies:read · risk:low · idempotent`

Both the agreements registered by hand (origin manual) and the ones the archive read from documents (origin derived). next_payment is observed against the bank daily and never booked from; notice_deadline and end_deadline are the dates in Viktiga datum.

**Use when:** You need to know what the company has signed: what it pays and when, and when something must be terminated or renewed.
**Do not use for:** Booking payments (the agreements never post) or reading the agreement text (read the linked document).

**Pitfalls:**
- COMMITMENTS_UNAVAILABLE: Avtal och åtaganden is switched on company by company and is not on for this company (GET /capabilities says so under the year-end module); support switches it on, and a self-hosted instance lists the company in BOLAGET_COMPANY_IDS.
- An employment agreement (kind employment) says what an employee is paid, so it takes payroll:read as well: a key without it gets 403 INSUFFICIENT_SCOPE when it asks for one, and the lists leave it out.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `status` | query | `"active" \| "ended"` | no | Only active or ended agreements. |
| `kind` | query | `"rental" \| "lease" \| "loan" \| "subscription" \| "insurance" \| "employment" \| "shareholder" \| "investment" \| "customer" \| "permit" \| "ip_right" \| "domain" \| "guarantee" \| "other"` | no | Only this kind. |
| `origin` | query | `"derived" \| "manual"` | no | Only derived or manual agreements. |

Response `200`:
```ts
{
  data: {
    agreements: { agreement_id: string, kind: string, origin: "derived" | "manual", title: string, status: "active" | "ended", counterparty_party_id: string | null, counterparty_name: string | null, starts_on: string | null, ends_on: string | null, notice_months: number | null, renewal_terms: string | null, amount: number | null, currency: string, period: "monthly" | "quarterly" | "yearly" | "one_time" | null, first_due_on: string | null, principal: number | null, interest_rate: number | null, document_id: string | null, source_document_id: string | null, notes: string | null, direction: "out" | "in", amount_is_estimate: boolean, next_payment: { due_on: string, amount: number, currency: string, status: "expected" | "matched" | "missed" | "waived", direction: "out" | "in", amount_is_estimate: boolean } | null, notice_deadline: { due_date: string, title: string } | null, end_deadline: { due_date: string, title: string } | null }[]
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
    "agreements": [
      {
        "agreement_id": "6b2e…",
        "kind": "rental",
        "origin": "manual",
        "title": "Hyresavtal kontor Vasagatan",
        "status": "active",
        "counterparty_party_id": null,
        "counterparty_name": "Fastighets AB Kvarnen",
        "starts_on": "2026-01-01",
        "ends_on": "2028-12-31",
        "notice_months": 9,
        "renewal_terms": "Förlängs tre år i taget",
        "amount": 12500,
        "currency": "SEK",
        "period": "monthly",
        "first_due_on": null,
        "principal": null,
        "interest_rate": null,
        "document_id": null,
        "source_document_id": null,
        "notes": null,
        "direction": "out",
        "amount_is_estimate": false,
        "next_payment": {
          "due_on": "2026-11-01",
          "amount": 12500,
          "currency": "SEK",
          "status": "expected",
          "direction": "out",
          "amount_is_estimate": false
        },
        "notice_deadline": {
          "due_date": "2028-03-31",
          "title": "Sista dag att säga upp: Hyresavtal kontor Vasagatan"
        },
        "end_deadline": {
          "due_date": "2028-12-31",
          "title": "Hyresavtal kontor Vasagatan löper ut, förlängs annars"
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

### `POST /api/v1/companies/{companyId}/agreements`

**Register an agreement by hand: what it is, the counterparty, the dates, notice and what it costs.**
`scope:companies:write · risk:low · idempotent · dry-run`

With amount and period, the expected payments a year ahead are written and compared with the bank daily. With ends_on, the end (or a loan's maturity) goes to Viktiga datum, and with notice_months also the last day to give notice. A document is linked by document_id, never read into fields. Dry-runnable.

**Use when:** The company has an agreement the books should remember: rent, a lease, a loan, a subscription, an insurance, a permit, an IP right, a domain, a guarantee.
**Do not use for:** Booking anything (agreements never post) or changing an agreement the archive read from a document (origin derived).

**Pitfalls:**
- COMMITMENTS_UNAVAILABLE: Avtal och åtaganden is switched on company by company and is not on for this company (GET /capabilities says so under the year-end module); support switches it on, and a self-hosted instance lists the company in BOLAGET_COMPANY_IDS.
- VALIDATION_ERROR: an amount needs a period, and ends_on cannot be before starts_on.
- COMMITMENTS_REFERENCE_NOT_FOUND: counterparty_party_id or document_id is not the company's (details.field).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  kind: "rental" | "lease" | "loan" | "subscription" | "insurance" | "employment" | "shareholder" | "investment" | "customer" | "permit" | "ip_right" | "domain" | "guarantee" | "other",
  title: string,
  counterparty_name?: string | null,
  counterparty_party_id?: string | null,
  starts_on?: string | null,
  ends_on?: string | null,
  notice_months?: number | null,
  renewal_terms?: string | null,
  amount?: number | null,
  currency?: string,
  period?: "monthly" | "quarterly" | "yearly" | "one_time" | null,
  first_due_on?: string | null,
  principal?: number | null,
  interest_rate?: number | null,
  document_id?: string | null,
  notes?: string | null
}
```

Example request:
```json
{
  "kind": "rental",
  "title": "Hyresavtal kontor Vasagatan",
  "counterparty_name": "Fastighets AB Kvarnen",
  "starts_on": "2026-01-01",
  "ends_on": "2028-12-31",
  "notice_months": 9,
  "amount": 12500,
  "period": "monthly"
}
```

Response `200`:
```ts
{
  data: {
    agreement_id: string,
    kind: string,
    origin: "derived" | "manual",
    title: string,
    status: "active" | "ended",
    counterparty_party_id: string | null,
    counterparty_name: string | null,
    starts_on: string | null,
    ends_on: string | null,
    notice_months: number | null,
    renewal_terms: string | null,
    amount: number | null,
    currency: string,
    period: "monthly" | "quarterly" | "yearly" | "one_time" | null,
    first_due_on: string | null,
    principal: number | null,
    interest_rate: number | null,
    document_id: string | null,
    source_document_id: string | null,
    notes: string | null,
    direction: "out" | "in",
    amount_is_estimate: boolean,
    next_payment: { due_on: string, amount: number, currency: string, status: "expected" | "matched" | "missed" | "waived", direction: "out" | "in", amount_is_estimate: boolean } | null,
    notice_deadline: { due_date: string, title: string } | null,
    end_deadline: { due_date: string, title: string } | null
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
    "agreement_id": "6b2e…",
    "kind": "rental",
    "origin": "manual",
    "title": "Hyresavtal kontor Vasagatan",
    "status": "active",
    "counterparty_party_id": null,
    "counterparty_name": "Fastighets AB Kvarnen",
    "starts_on": "2026-01-01",
    "ends_on": "2028-12-31",
    "notice_months": 9,
    "renewal_terms": "Förlängs tre år i taget",
    "amount": 12500,
    "currency": "SEK",
    "period": "monthly",
    "first_due_on": null,
    "principal": null,
    "interest_rate": null,
    "document_id": null,
    "source_document_id": null,
    "notes": null,
    "direction": "out",
    "amount_is_estimate": false,
    "next_payment": {
      "due_on": "2026-11-01",
      "amount": 12500,
      "currency": "SEK",
      "status": "expected",
      "direction": "out",
      "amount_is_estimate": false
    },
    "notice_deadline": {
      "due_date": "2028-03-31",
      "title": "Sista dag att säga upp: Hyresavtal kontor Vasagatan"
    },
    "end_deadline": {
      "due_date": "2028-12-31",
      "title": "Hyresavtal kontor Vasagatan löper ut, förlängs annars"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/agreements/{id}`

**Change a manual agreement; its expected payments and its dates follow.**
`scope:companies:write · risk:low · idempotent · dry-run · reversible`

Send only the fields that change; null clears one. Payments already matched or missed stay. Dry-runnable.

**Use when:** The rent changed, the agreement was extended, the notice period was wrong.
**Do not use for:** Ending an agreement (POST /agreements/{id}/end) or an agreement the archive read from a document.

**Pitfalls:**
- COMMITMENTS_UNAVAILABLE: Avtal och åtaganden is switched on company by company and is not on for this company (GET /capabilities says so under the year-end module); support switches it on, and a self-hosted instance lists the company in BOLAGET_COMPANY_IDS.
- AGREEMENT_DERIVED: the agreement was read from an archived document; correct the reading there.
- AGREEMENT_NOT_FOUND
- An employment agreement (kind employment) says what an employee is paid, so it takes payroll:read as well: a key without it gets 403 INSUFFICIENT_SCOPE when it asks for one, and the lists leave it out.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  kind?: "rental" | "lease" | "loan" | "subscription" | "insurance" | "employment" | "shareholder" | "investment" | "customer" | "permit" | "ip_right" | "domain" | "guarantee" | "other",
  title?: string,
  counterparty_name?: string | null,
  counterparty_party_id?: string | null,
  starts_on?: string | null,
  ends_on?: string | null,
  notice_months?: number | null,
  renewal_terms?: string | null,
  amount?: number | null,
  currency?: string,
  period?: "monthly" | "quarterly" | "yearly" | "one_time" | null,
  first_due_on?: string | null,
  principal?: number | null,
  interest_rate?: number | null,
  document_id?: string | null,
  notes?: string | null
}
```

Example request:
```json
{
  "amount": 13000
}
```

Response `200`:
```ts
{
  data: {
    agreement_id: string,
    kind: string,
    origin: "derived" | "manual",
    title: string,
    status: "active" | "ended",
    counterparty_party_id: string | null,
    counterparty_name: string | null,
    starts_on: string | null,
    ends_on: string | null,
    notice_months: number | null,
    renewal_terms: string | null,
    amount: number | null,
    currency: string,
    period: "monthly" | "quarterly" | "yearly" | "one_time" | null,
    first_due_on: string | null,
    principal: number | null,
    interest_rate: number | null,
    document_id: string | null,
    source_document_id: string | null,
    notes: string | null,
    direction: "out" | "in",
    amount_is_estimate: boolean,
    next_payment: { due_on: string, amount: number, currency: string, status: "expected" | "matched" | "missed" | "waived", direction: "out" | "in", amount_is_estimate: boolean } | null,
    notice_deadline: { due_date: string, title: string } | null,
    end_deadline: { due_date: string, title: string } | null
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
    "agreement_id": "6b2e…",
    "kind": "rental",
    "origin": "manual",
    "title": "Hyresavtal kontor Vasagatan",
    "status": "active",
    "counterparty_party_id": null,
    "counterparty_name": "Fastighets AB Kvarnen",
    "starts_on": "2026-01-01",
    "ends_on": "2028-12-31",
    "notice_months": 9,
    "renewal_terms": "Förlängs tre år i taget",
    "amount": 13000,
    "currency": "SEK",
    "period": "monthly",
    "first_due_on": null,
    "principal": null,
    "interest_rate": null,
    "document_id": null,
    "source_document_id": null,
    "notes": null,
    "direction": "out",
    "amount_is_estimate": false,
    "next_payment": {
      "due_on": "2026-11-01",
      "amount": 12500,
      "currency": "SEK",
      "status": "expected",
      "direction": "out",
      "amount_is_estimate": false
    },
    "notice_deadline": {
      "due_date": "2028-03-31",
      "title": "Sista dag att säga upp: Hyresavtal kontor Vasagatan"
    },
    "end_deadline": {
      "due_date": "2028-12-31",
      "title": "Hyresavtal kontor Vasagatan löper ut, förlängs annars"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/agreements/{id}/end`

**End a manual agreement: no more expected payments after the day it ended, its dates leave Viktiga datum.**
`scope:companies:write · risk:low · idempotent · dry-run · reversible`

ended_on defaults to today; an earlier ends_on stays. Ending twice answers the same. Dry-runnable.

**Use when:** The agreement was terminated, expired or replaced.
**Do not use for:** Removing an agreement that never existed (end it with the day it started) or an agreement the archive read from a document.

**Pitfalls:**
- COMMITMENTS_UNAVAILABLE: Avtal och åtaganden is switched on company by company and is not on for this company (GET /capabilities says so under the year-end module); support switches it on, and a self-hosted instance lists the company in BOLAGET_COMPANY_IDS.
- AGREEMENT_DERIVED
- AGREEMENT_NOT_FOUND
- An employment agreement (kind employment) says what an employee is paid, so it takes payroll:read as well: a key without it gets 403 INSUFFICIENT_SCOPE when it asks for one, and the lists leave it out.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ ended_on?: string }
```

Example request:
```json
{
  "ended_on": "2026-10-31"
}
```

Response `200`:
```ts
{
  data: {
    agreement_id: string,
    kind: string,
    origin: "derived" | "manual",
    title: string,
    status: "active" | "ended",
    counterparty_party_id: string | null,
    counterparty_name: string | null,
    starts_on: string | null,
    ends_on: string | null,
    notice_months: number | null,
    renewal_terms: string | null,
    amount: number | null,
    currency: string,
    period: "monthly" | "quarterly" | "yearly" | "one_time" | null,
    first_due_on: string | null,
    principal: number | null,
    interest_rate: number | null,
    document_id: string | null,
    source_document_id: string | null,
    notes: string | null,
    direction: "out" | "in",
    amount_is_estimate: boolean,
    next_payment: { due_on: string, amount: number, currency: string, status: "expected" | "matched" | "missed" | "waived", direction: "out" | "in", amount_is_estimate: boolean } | null,
    notice_deadline: { due_date: string, title: string } | null,
    end_deadline: { due_date: string, title: string } | null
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
    "agreement_id": "6b2e…",
    "kind": "rental",
    "origin": "manual",
    "title": "Hyresavtal kontor Vasagatan",
    "status": "ended",
    "counterparty_party_id": null,
    "counterparty_name": "Fastighets AB Kvarnen",
    "starts_on": "2026-01-01",
    "ends_on": "2026-10-31",
    "notice_months": 9,
    "renewal_terms": "Förlängs tre år i taget",
    "amount": 12500,
    "currency": "SEK",
    "period": "monthly",
    "first_due_on": null,
    "principal": null,
    "interest_rate": null,
    "document_id": null,
    "source_document_id": null,
    "notes": null,
    "direction": "out",
    "amount_is_estimate": false,
    "next_payment": {
      "due_on": "2026-11-01",
      "amount": 12500,
      "currency": "SEK",
      "status": "expected",
      "direction": "out",
      "amount_is_estimate": false
    },
    "notice_deadline": {
      "due_date": "2028-03-31",
      "title": "Sista dag att säga upp: Hyresavtal kontor Vasagatan"
    },
    "end_deadline": {
      "due_date": "2028-12-31",
      "title": "Hyresavtal kontor Vasagatan löper ut, förlängs annars"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/compliance/check`

**Run a structured compliance pre-flight check.**
`scope:compliance:read · risk:low · idempotent`

Generalised pre-flight that consolidates the Accounted pre-close validators under one envelope. Supported check types: year_end_readiness (BFNAR 2017:3 + ÅRL 2:1 blockers), voucher_gaps (BFNAR 2013:2 kap 8 § series continuity), vat_close (can the momsperiod be closed: SKV 4700 rutor, bookkeeping blockers and the momsdeklaration completeness checks the web filing UI uses; the same answer as the MCP tool accounted_vat_close_check). New types can be added without changing the response shape.

**Use when:** Before committing to an irreversible action (VAT close, year-end close), or as a periodic audit sweep to surface blockers before they become urgent.
**Do not use for:** Executing the underlying action: this is read-only. After a passing check, call the corresponding async endpoint (POST /fiscal-periods/{id}/year-end, etc).

**Pitfalls:**
- year_end_readiness and voucher_gaps require fiscal_period_id (UUID); vat_close requires period_type, year and period.
- voucher_gaps covers EVERY voucher series registered for the period (A, B, F, ...), not only series A.
- A passing check is a SNAPSHOT: the state can change between the check and the action. The same blocker logic runs again on commit.
- vat_close: details carries the rutor signed exactly as the momsdeklaration files them (ruta49 = to pay, negative = refund; a box whose credit notes exceed its sales is negative), the payment block with the deadline, and sanity, a comparison with the previous period of the same length.
- vat_close: details.sanity is advisory and never changes ready. ratios.rate_shares gives each rate's share (25/12/6, percent) of the taxable base derived from output VAT (ruta 10/11/12 divided by the rate), for the current and previous period, null when a period has no sales or a negative rate. anomalies: rate_share_shift (one per rate whose share moved at least 15 percentage points while its base moved at least max(25000 kr, 10 % of the larger total); delta_pct is in percentage points), revenue_drop and revenue_spike (ruta 05 down more than 50 % or up more than 200 %, skipped when both periods are below 25000 kr). ratios.output_vat_ratio_25/12/6 are deprecated: read rate_shares.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `type` | query | `"year_end_readiness" \| "voucher_gaps" \| "vat_close"` | yes | Which check to run. |
| `fiscal_period_id` | query | `string` | no | Fiscal period to check (id from GET /fiscal-periods). Required by year_end_readiness and voucher_gaps. |
| `period_type` | query | `"monthly" \| "quarterly" \| "yearly"` | no | vat_close: the momsperiod length. |
| `year` | query | `number` | no | vat_close: the year; for yearly, the year the räkenskapsår ends. |
| `period` | query | `number` | no | vat_close: 1-12 monthly, 1-4 quarterly, 1 yearly. |

Response `200`:
```ts
{
  data: {
    type: string,
    ready: boolean,
    findings: { severity: "info" | "warning" | "blocker", code: string, message: string, details?: unknown }[],
    summary: string,
    generated_at: string,
    params: Record<string, unknown>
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
    "type": "year_end_readiness",
    "ready": false,
    "findings": [
      {
        "severity": "blocker",
        "code": "YEAR_END_DRAFTS_PRESENT",
        "message": "3 draft journal entries must be committed or cancelled before year-end.",
        "details": {
          "draft_count": 3
        }
      }
    ],
    "summary": "Period is NOT ready (1 blocker(s)).",
    "generated_at": "2026-05-12T14:00:00Z",
    "params": {
      "fiscal_period_id": "a8f1…"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/deadlines`

**List the company's deadlines, the open ones by default.**
`scope:reports:read · risk:low · idempotent`

The deadlines under Deadlines in the app, earliest due date first: tax and filing deadlines generated from the tax settings and the ones added by hand. status open (the default) is what is left to do; completed and all include what is ticked off. A deadline the company removed from its list is never returned. overdue is computed from the due date and only for an open deadline.

**Use when:** Seeing what is due, or finding the deadline_id to tick off after the work is done.
**Do not use for:** Which moms periods are on record as filed (GET /reports/vat-declaration/filings, accounted_list_vat_filings) or what Skatteverket has on file (GET /skatteverket/vat-declarations, accounted_vat_declaration_status).

**Pitfalls:**
- has_more true means more deadlines match than limit returned: narrow with due_from and due_to.
- A completed deadline says the company ticked it off or a filing was recorded, not that Skatteverket received anything.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `status` | query | `"open" \| "completed" \| "all"` | no | open: not ticked off (default). |
| `due_from` | query | `string` | no | Earliest due date, YYYY-MM-DD. |
| `due_to` | query | `string` | no | Latest due date, YYYY-MM-DD. |
| `limit` | query | `number` | no |  |

Response `200`:
```ts
{
  data: {
    deadlines: { deadline_id: string, title: string, due_date: string, due_time: string | null, deadline_type: string, tax_deadline_type: string | null, tax_period: string | null, priority: string, source: string, is_completed: boolean, completed_at: string | null, overdue: boolean, days_until_due: number, notes: string | null }[],
    has_more: boolean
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
    "deadlines": [
      {
        "deadline_id": "11111111-1111-4111-8111-111111111111",
        "title": "Årsredovisning till Bolagsverket",
        "due_date": "2026-07-31",
        "due_time": null,
        "deadline_type": "report",
        "tax_deadline_type": null,
        "tax_period": null,
        "priority": "important",
        "source": "user",
        "is_completed": false,
        "completed_at": null,
        "overdue": false,
        "days_until_due": 12,
        "notes": null
      }
    ],
    "has_more": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/deadlines/{id}/complete`

**Tick a deadline off, or put it back on the list.**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Sets one deadline completed (is_completed true) or open again (false), as the checkbox under Deadlines in the app does. Only the tick changes: no verifikat or period is touched and nothing is sent to Skatteverket. A ticked moms deadline is the filing record of its period, filed the day of the tick, so it can be ticked off only once its period has ended. Asking for the state the deadline already has changes nothing (changed false). Dry-runnable.

**Use when:** The work a deadline stands for is done (or was ticked off by mistake) and it should leave (or return to) the open list.
**Do not use for:** A moms or AGI filing made outside Accounted: record the filing instead (moms: POST /reports/vat-declaration/filings or accounted_mark_vat_period_filed; AGI: accounted_mark_agi_period_filed), which completes the deadline with the filing date. A deadline for an obligation the company does not have: remove it (accounted_delete_deadline).

**Pitfalls:**
- DEADLINE_NOT_FOUND for an id that is not one of the company's listed deadlines (GET /deadlines, accounted_list_deadlines), including one the company removed.
- DEADLINE_CONFIRMED_BY_SKATTEVERKET when is_completed false targets a deadline whose filing Skatteverket confirmed through the connection.
- VAT_FILING_PERIOD_NOT_ENDED when is_completed true targets a moms deadline whose period has not ended yet.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ is_completed: boolean }
```

Example request:
```json
{
  "is_completed": true
}
```

Response `200`:
```ts
{
  data: {
    deadline: { deadline_id: string, title: string, due_date: string, due_time: string | null, deadline_type: string, tax_deadline_type: string | null, tax_period: string | null, priority: string, source: string, is_completed: boolean, completed_at: string | null, overdue: boolean, days_until_due: number, notes: string | null },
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
    "deadline": {
      "deadline_id": "11111111-1111-4111-8111-111111111111",
      "title": "Årsredovisning till Bolagsverket",
      "due_date": "2026-07-31",
      "due_time": null,
      "deadline_type": "report",
      "tax_deadline_type": null,
      "tax_period": null,
      "priority": "important",
      "source": "user",
      "is_completed": true,
      "completed_at": "2026-07-19T08:30:00.000Z",
      "overdue": false,
      "days_until_due": 12,
      "notes": null
    },
    "changed": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/deadlines/fyllnadsinbetalning`

**Estimate the fyllnadsinbetalning for a räkenskapsår that has ended: the year's tax from the books against the debiterad F-skatt.**
`scope:reports:read · risk:low · idempotent`

For an aktiebolag or ekonomisk förening: bolagsskatt on the INK2 överskott, less the skattereduktion för gåva the company has entered, plus särskild löneskatt on its underlag, less the year's debiterad F-skatt, and what to pay in so no kostnadsränta runs: the part over 30 000 kr by the 12th of the second month after the year, the rest by the 3rd of the fifth (SFL 65 kap. 4 § andra stycket). Without fiscal_period_id, the latest räkenskapsår that has ended whose later day is still ahead. estimate is null for a form that files no INK2, and when there is no such year. The figures the deadlines page shows.

**Use when:** Asked whether, how much and by when to pay in extra to the skattekonto after a year has ended, to avoid kostnadsränta on the kvarskatt.
**Do not use for:** A running year: no projection of the rest of a year is made (409). The tax itself as declared (the INK2), or what Skatteverket has decided (the skattekonto).

**Pitfalls:**
- preliminary true: the books as they stand before the year is closed; the figures move with every booking.
- remaining negative: more F-skatt was debited than the estimated tax; nothing to pay in.
- debited_f_skatt null: neither the skattekonto nor the settings say what was debited, so remaining is null.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `fiscal_period_id` | query | `string` | no | The räkenskapsår, one that has ended. Left out: the latest ended one whose later day is still ahead. |

Response `200`:
```ts
{
  data: {
    estimate: { fiscal_year: { fiscal_period_id: string, name: string, start: string, end: string }, preliminary: boolean, bolagsskatt: number, sarskild_loneskatt: number | null, estimated_tax: number, debited_f_skatt: { amount: number, source: "skattekonto" | "stated" } | null, remaining: number | null, over_30000: { amount: number, due_date: string }, up_to_30000: { amount: number, due_date: string } } | null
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
    "estimate": {
      "fiscal_year": {
        "fiscal_period_id": "22222222-2222-4222-8222-222222222222",
        "name": "Räkenskapsår 2026",
        "start": "2026-01-01",
        "end": "2026-12-31"
      },
      "preliminary": true,
      "bolagsskatt": 103000,
      "sarskild_loneskatt": 0,
      "estimated_tax": 103000,
      "debited_f_skatt": {
        "amount": 60000,
        "source": "stated"
      },
      "remaining": 43000,
      "over_30000": {
        "amount": 13000,
        "due_date": "2027-02-12"
      },
      "up_to_30000": {
        "amount": 30000,
        "due_date": "2027-05-03"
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

### `GET /api/v1/companies/{companyId}/dimensions`

**List dimensions (kostnadsställe/projekt) with their values.**
`scope:dimensions:read|reports:read|invoices:read · risk:low · idempotent`

Returns the company's dimension registry: SIE #DIM entries keyed by sie_dim_no (1 = Kostnadsställe, 6 = Projekt; both always exist): with the registered values (#OBJEKT) nested under each dimension. Dimensions are ordered by sort_order, values by code. Line-level tags on journal entries reference these values as {"<sie_dim_no>":"<code>"} in the `dimensions` map.

**Use when:** You need the valid dimension value codes before tagging journal-entry lines with a cost centre or project, or you are rendering a dimension picker.
**Do not use for:** Filtering reports (pass the dimension filter to the report endpoints once available) or reading which lines carry a tag (read the journal entries themselves).

**Pitfalls:**
- Dimension value codes are STRINGS and case-sensitive: "P001", not 1.
- sie_dim_no is the key used in journal_entry_lines.dimensions, NOT the dimension row id.
- is_active=false values are historical (archived): do not tag new lines with them.
- resets_annually=true (dim 1) means balances reset each fiscal year; dim 6 (projekt) accumulates across years.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    dimensions: { id: string, handle?: string, sie_dim_no: number, name: string, parent_sie_dim_no: number | null, resets_annually: boolean, is_system: boolean, is_active: boolean, sort_order: number, values: { id: string, code: string, name: string, is_active: boolean, start_date: string | null, end_date: string | null }[] }[]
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
    "dimensions": [
      {
        "id": "0e9c…",
        "sie_dim_no": 1,
        "name": "Kostnadsställe",
        "parent_sie_dim_no": null,
        "resets_annually": true,
        "is_system": true,
        "is_active": true,
        "sort_order": 10,
        "values": [
          {
            "id": "a8f1…",
            "code": "BUTIK",
            "name": "Butiken",
            "is_active": true,
            "start_date": null,
            "end_date": null
          }
        ]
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

### `POST /api/v1/companies/{companyId}/dimensions`

**Create a custom dimension (e.g. Avdelning, Kund, Fordon).**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Adds a dimension to the registry (SIE #DIM). Omit sie_dim_no and the next free number from 20 is used: SIE reserves 1-19 for standardized meanings (1 Kostnadsställe, 6 Projekt, 7 Anställd, ...). parent_sie_dim_no declares an #UNDERDIM hierarchy and must name an existing dimension. Add values afterwards with POST /dimensions/{id}/values. Idempotent. Dry-runnable.

**Use when:** The company wants to follow up on something beyond kostnadsställe and projekt, and no existing dimension fits.
**Do not use for:** Adding a cost centre or project code: those are values of the system dimensions 1 and 6 (POST /dimensions/{id}/values).

**Pitfalls:**
- An explicit sie_dim_no that is taken returns 409 DIMENSION_NUMBER_TAKEN; omit it to get the next free number.
- Numbers 1-19 have standardized SIE meanings: only use one when the dimension really is that (e.g. 7 Anställd).
- resets_annually defaults to true (balances reset each fiscal year, like kostnadsställe); set false for things that accumulate, like projekt.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ name: string, sie_dim_no?: number, resets_annually?: boolean, parent_sie_dim_no?: number | null }
```

Example request:
```json
{
  "name": "Avdelning"
}
```

Response `200`:
```ts
{
  data: {
    dimension: { id: string, handle?: string, sie_dim_no: number, name: string, parent_sie_dim_no: number | null, resets_annually: boolean, is_system: boolean, is_active: boolean, sort_order: number }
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
    "dimension": {
      "id": "3c1d…",
      "sie_dim_no": 20,
      "name": "Avdelning",
      "parent_sie_dim_no": null,
      "resets_annually": true,
      "is_system": false,
      "is_active": true,
      "sort_order": 100
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/dimensions/{id}`

**Rename, archive or reorder a dimension.**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Sparse update of a dimension: name, is_active (false archives it, hiding it from pickers while history keeps its tags) and sort_order. The system dimensions 1 (Kostnadsställe) and 6 (Projekt) can be archived and reordered but not renamed. sie_dim_no is immutable. Idempotent. Dry-runnable.

**Use when:** A dimension needs a clearer name, should stop being offered for new tags, or should move in the pickers.
**Do not use for:** Changing a value (use PATCH /dimensions/{id}/values/{valueId}) or removing a dimension (DELETE).

**Pitfalls:**
- Renaming a system dimension returns 400 DIMENSION_SYSTEM_RENAME.
- At least one of name, is_active, sort_order must be sent.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ name?: string, is_active?: boolean, sort_order?: number }
```

Example request:
```json
{
  "is_active": false
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    sie_dim_no: number,
    name: string,
    parent_sie_dim_no: number | null,
    resets_annually: boolean,
    is_system: boolean,
    is_active: boolean,
    sort_order: number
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
    "id": "3c1d…",
    "sie_dim_no": 20,
    "name": "Avdelning",
    "parent_sie_dim_no": null,
    "resets_annually": true,
    "is_system": false,
    "is_active": false,
    "sort_order": 100
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/dimensions/{id}`

**Delete a custom dimension nobody has booked on.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run`

Removes a custom dimension and its values. Refused for the system dimensions and for any dimension whose number is tagged on a posted or reversed verifikat line (BFL 7 kap: booked history is never pulled out from under a verifikat). Archive it with PATCH is_active=false instead. Idempotent. Dry-runnable.

**Use when:** A dimension was created by mistake and nothing has been booked on it.
**Do not use for:** Retiring a dimension that has been used: archive it (PATCH is_active=false).

**Pitfalls:**
- A dimension used on any posted line returns 409 DIMENSION_REFERENCED naming it.
- System dimensions return 400 DIMENSION_SYSTEM_DELETE.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { deleted: true, dimension_id: string },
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
    "dimension_id": "3c1d…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/dimensions/{id}/values`

**Create a dimension value (kostnadsställe/projekt code).**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Registers a new value (SIE #OBJEKT) under a dimension: e.g. a new project code under dimension 6. Requires Idempotency-Key (UUID). Supports ?dry_run=true to validate the code format without committing. The `:id` path segment is the dimension row id (from GET …/dimensions), not the sie_dim_no. Send is_active=false to create the value archived. start_date/end_date are only allowed on accumulating dimensions (resets_annually=false, e.g. dim 6 Projekt). Duplicate codes within the dimension return 409 DIMENSION_VALUE_DUPLICATE_CODE. Emits the webhook event dimension_value.created.

**Use when:** A voucher or invoice references a cost centre / project code that does not exist yet and the user has confirmed it should be created.
**Do not use for:** Renaming or archiving an existing value (PATCH …/dimensions/{id}/values/{valueId}). Tagging lines: pass the dimensions map on the journal-entry line instead.

**Pitfalls:**
- Idempotency-Key is mandatory: calls without it return 400 VALIDATION_ERROR.
- The :id segment is the dimension UUID, not the SIE dimension number.
- Codes are limited to the strict Fortnox charset (A-Ö, digits, _, +, -; max 20 chars) even though historical imported codes may be looser.
- code is immutable after creation: there is no rename in v1; create the correct code and archive the wrong one.
- start_date/end_date return 400 DIMENSION_VALUE_DATES_NOT_ALLOWED on resets_annually dimensions (dim 1 Kostnadsställe).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  code: string,
  name: string,
  is_active?: boolean,
  start_date?: string | null,
  end_date?: string | null
}
```

Example request:
```json
{
  "code": "P001",
  "name": "Villa Almgren tak"
}
```

Response `200`:
```ts
{
  data: {
    id: string | null,
    handle?: string,
    dimension_id: string,
    code: string,
    name: string,
    is_active: boolean,
    start_date: string | null,
    end_date: string | null,
    created_at: string | null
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
    "dimension_id": "a8f1…",
    "code": "P001",
    "name": "Villa Almgren tak",
    "is_active": true,
    "start_date": null,
    "end_date": null,
    "created_at": "2026-07-02T12:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/dimensions/{id}/values/{valueId}`

**Update a dimension value (rename, archive, set start/end date).**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Sparse update of a dimension value (SIE #OBJEKT): name, is_active (false = archive), start_date, end_date. `code` is immutable: renaming a code would orphan every journal line tagged with it; create a new value and archive the old one instead. Dates are only allowed on accumulating dimensions (resets_annually=false, e.g. dim 6 Projekt): use end_date to close a finished project. A rename emits the webhook event dimension_value.renamed (with previousName), archiving dimension_value.archived and reactivating dimension_value.unarchived. Idempotent (mandatory Idempotency-Key) and dry-runnable.

**Use when:** You need to rename a project/cost-centre, mark a finished project with an end date, or archive (is_active=false) a value that should no longer be used on new lines.
**Do not use for:** Changing the code (immutable: create + archive instead). Removing an unused value entirely (use DELETE). Tagging lines (pass dimensions on the journal-entry line or invoice).

**Pitfalls:**
- Idempotency-Key is mandatory.
- The :id segment is the dimension UUID and :valueId the value UUID (both from GET …/dimensions), not SIE numbers or codes.
- start_date/end_date return 400 DIMENSION_VALUE_DATES_NOT_ALLOWED on resets_annually dimensions (dim 1 Kostnadsställe).
- Archived values (is_active=false) still appear in GET …/dimensions and remain valid on historical lines; they are only blocked for NEW tags.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `valueId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ name?: string, is_active?: boolean, start_date?: string | null, end_date?: string | null }
```

Example request:
```json
{
  "end_date": "2026-08-31",
  "is_active": false
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    dimension_id: string,
    code: string,
    name: string,
    is_active: boolean,
    start_date: string | null,
    end_date: string | null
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
    "dimension_id": "a8f1…",
    "code": "P001",
    "name": "Villa Almgren tak",
    "is_active": false,
    "start_date": null,
    "end_date": "2026-08-31"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/dimensions/{id}/values/{valueId}`

**Delete an unreferenced dimension value.**
`scope:bookkeeping:write · risk:medium · idempotent`

Hard-deletes a dimension value (SIE #OBJEKT) that no journal line references. Values used on posted or reversed verifikat are retained for the BFL 7-year archive and cannot be deleted: the DB trigger blocks it and this endpoint returns 409 DIMENSION_VALUE_REFERENCED. Archive those instead (PATCH is_active=false). Requires Idempotency-Key.

**Use when:** A project/cost-centre code was created by mistake (typo, duplicate) and has never been used on any booking.
**Do not use for:** Retiring a project that has bookings: PATCH is_active=false (and optionally end_date) instead. Deleting a whole dimension (not supported).

**Pitfalls:**
- Idempotency-Key is mandatory.
- 409 DIMENSION_VALUE_REFERENCED means the value is used on booked verifikat: it can never be deleted, only archived.
- Deletion is permanent: the code can be re-created afterwards, but the old row id is gone.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `valueId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: { deleted: true, id: string, handle?: string },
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
    "id": "0e9c…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/dimensions/retag`

**Change or remove the dimension tags (kostnadsställe, projekt) on posted journal lines.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run · reversible`

Sets or removes dimension tags on lines of posted verifikat, the one thing about a posted line that may change: amounts, accounts and texts never do. mode merge (default) sets the pairs in `dimensions` and keeps every other dimension the line carries; replace makes the line's tags exactly `dimensions`. An empty code removes that dimension: {"6": ""} takes the project off. Each line is its own transaction through the audited retag path, which writes an immutable before/after row with the reason (GET /dimensions/retag-log) and refuses a line in a closed or locked period, on or before the bookkeeping lock date, on a draft, or with a code that is not an active registry value. A call where some lines were refused answers 200 with outcome partial: failed_by_reason counts the refused lines per reason and failed lists them. Idempotent. Dry-runnable: the dry run shows each line's tags before and after, and names the lines the commit will refuse (blocked_lines, blocked_by_reason, taggable_lines).

**Use when:** Posted lines lack a project or cost centre, or carry the wrong one, and you know the line ids (lines[].id of GET /journal-entries/{id}).
**Do not use for:** Changing amounts, accounts or dates (a rättelse: POST /journal-entries/{id}/correct), or tagging lines of a draft (edit the draft).

**Pitfalls:**
- Codes are STRINGS keyed by sie_dim_no: {"6": "P001"}, and each must be an active value in the registry (GET /dimensions).
- merge keeps the line's other tags, and those must still be active registry values too: a line carrying an archived code is refused until the code is reactivated or replace is used.
- At most 500 line ids per call; the reason (3-500 characters) is stored per line.
- A dimension the line's account requires (an account rule) is never removed: the line is refused and listed in failed.
- A 200 is not every line tagged: read outcome. partial means lines were left untagged, counted per reason in failed_by_reason (a closed or locked period, the lock date). When every line is refused the call answers 400 DIMENSION_RETAG_FAILED with details.failed.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  line_ids: string[],
  dimensions: Record<string, "" | string>,
  reason: string,
  mode?: "merge" | "replace"
}
```

Example request:
```json
{
  "line_ids": [
    "9f1c…",
    "9f1d…"
  ],
  "dimensions": {
    "6": "P001"
  },
  "reason": "Projektet saknades på fakturan"
}
```

Response `200`:
```ts
{
  data: {
    outcome: "complete" | "partial",
    retagged: number,
    unchanged: number,
    failed_count: number,
    failed_by_reason: { reason: "period_closed" | "period_locked" | "company_lock_date" | "line_not_found" | "required_dimension" | "refused", lines: number, message: string, date_from?: string, date_to?: string }[],
    failed: { line_id: string, error: string, reason: "period_closed" | "period_locked" | "company_lock_date" | "line_not_found" | "required_dimension" | "refused", entry_date?: string }[],
    mode: "merge" | "replace"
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
    "outcome": "complete",
    "retagged": 2,
    "unchanged": 0,
    "failed_count": 0,
    "failed_by_reason": [],
    "failed": [],
    "mode": "merge"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/dimensions/retag-log`

**Read the history of dimension tag changes on posted lines, newest first.**
`scope:reports:read · risk:low · idempotent`

The immutable trail behind every retag of a posted line: the tags before and after, who made the change, when and why. Filter by journal_entry_id and/or line_id, or read the whole company's history. The log outlives its lines (an undone SIE import deletes the verifikat, not the history). Paged with limit and offset: total_count, has_more and next_offset say what is left.

**Use when:** Explaining why a line carries its project or cost centre, or auditing who changed dimension tags on booked history.
**Do not use for:** Rättelser of amounts, accounts or texts (GET /journal-entries/{id}/rattelse-log) or the company-wide change history (GET /audit-trail).

**Pitfalls:**
- An id of another company matches nothing: the answer is an empty page, not a 404.
- Tags set when the line was booked are not here: only later changes are.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `journal_entry_id` | query | `string` | no | Only changes to lines of this verifikat. |
| `line_id` | query | `string` | no | Only changes to this line. |
| `limit` | query | `number` | no | Page size, 1-200 (default 50). |
| `offset` | query | `number` | no | Rows to skip (next_offset of the previous page). |

Response `200`:
```ts
{
  data: {
    entries: { retag_log_id: string, journal_entry_id: string, line_id: string, old_dimensions: Record<string, string>, new_dimensions: Record<string, string>, actor: string | null, reason: string, created_at: string }[],
    count: number,
    total_count: number,
    has_more: boolean,
    next_offset?: number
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
    "entries": [
      {
        "retag_log_id": "1c2d…",
        "journal_entry_id": "7b3a…",
        "line_id": "9f1c…",
        "old_dimensions": {
          "1": "KS01"
        },
        "new_dimensions": {
          "1": "KS01",
          "6": "P001"
        },
        "actor": "9d2b…",
        "reason": "Projektet saknades på fakturan",
        "created_at": "2026-09-28T09:14:00Z"
      }
    ],
    "count": 1,
    "total_count": 1,
    "has_more": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/dimensions/rules`

**List the account dimension rules (required, default or fixed dimension per account).**
`scope:reports:read · risk:low · idempotent`

Returns the company's per-account dimension policy, by account number: required (the account cannot be posted without a value for the dimension; the booking answers MANDATORY_DIMENSION_MISSING), default (the value is filled in on a line that has none) and fixed (the value always applies, over what the line says). Paused rules (is_active false) are listed too; they are not enforced.

**Use when:** A booking was refused with MANDATORY_DIMENSION_MISSING, or before posting to an account, to know which dimensions its lines need.
**Do not use for:** The dimensions and their values themselves (GET /dimensions).

**Pitfalls:**
- account_number filters on one exact account: a STRING of 4 digits, "4010".
- A company without rules gets an empty list: dimensions are then never required.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `account_number` | query | `string` | no | Only the rules of this account. |

Response `200`:
```ts
{
  data: {
    rules: { account_dimension_rule_id: string, account_number: string, dimension_id: string, sie_dim_no: number, dimension_name: string, rule_type: "required" | "default" | "fixed", value_id: string | null, value_code: string | null, value_name: string | null, is_active: boolean }[]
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
    "rules": [
      {
        "account_dimension_rule_id": "5b7e…",
        "account_number": "4010",
        "dimension_id": "0e9c…",
        "sie_dim_no": 6,
        "dimension_name": "Projekt",
        "rule_type": "required",
        "value_id": null,
        "value_code": null,
        "value_name": null,
        "is_active": true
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

### `POST /api/v1/companies/{companyId}/dimensions/rules`

**Require, pre-fill or pin a dimension value on an account.**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Adds a rule for one account and one dimension. required: posting the account without a value for the dimension is refused (MANDATORY_DIMENSION_MISSING), drafts may still be incomplete. default: value_id is filled in on a line of the account that carries no value for the dimension. fixed: value_id always applies, over what the line says. Takes effect for bookings from now on; posted verifikat are never changed. Idempotent. Dry-runnable.

**Use when:** Every booking on an account should carry a project or cost centre, or an account always belongs to the same one.
**Do not use for:** Tagging lines that are already posted: a rule only acts on bookings made after it.

**Pitfalls:**
- required takes no value_id; default and fixed must name one (400 VALIDATION_ERROR otherwise).
- value_id must be an active value of that same dimension: 404 DIMENSION_VALUE_NOT_FOUND or 400 DIMENSION_VALUE_ARCHIVED.
- The account must be an active account in the chart: 404 ACCOUNT_NOT_FOUND.
- One rule per account and dimension: a second answers 409 DIMENSION_RULE_EXISTS; change the existing rule with PATCH instead.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  account_number: string,
  dimension_id: string,
  rule_type: "required" | "default" | "fixed",
  value_id?: string,
  is_active?: boolean
}
```

Example request:
```json
{
  "account_number": "4010",
  "dimension_id": "0e9c…",
  "rule_type": "required"
}
```

Response `200`:
```ts
{
  data: {
    rule: { account_dimension_rule_id: string, account_number: string, dimension_id: string, sie_dim_no: number, dimension_name: string, rule_type: "required" | "default" | "fixed", value_id: string | null, value_code: string | null, value_name: string | null, is_active: boolean }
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
    "rule": {
      "account_dimension_rule_id": "5b7e…",
      "account_number": "4010",
      "dimension_id": "0e9c…",
      "sie_dim_no": 6,
      "dimension_name": "Projekt",
      "rule_type": "required",
      "value_id": null,
      "value_code": null,
      "value_name": null,
      "is_active": true
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/dimensions/rules/{id}`

**Change, pause or resume an account dimension rule.**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Sparse update of a rule: rule_type, value_id and is_active (false pauses the rule without losing it). The value rule holds for the rule as it will be: switching to required needs value_id null in the same call, switching to default or fixed needs a value. The account and the dimension of a rule are fixed: delete it and create another to move it. Idempotent. Dry-runnable.

**Use when:** A rule should apply another value, change type, or stop being enforced for a while.
**Do not use for:** Removing a rule for good (DELETE /dimensions/rules/{id}).

**Pitfalls:**
- At least one of rule_type, value_id, is_active must be sent.
- A rule of another company answers 404 DIMENSION_RULE_NOT_FOUND.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ rule_type?: "required" | "default" | "fixed", value_id?: string | null, is_active?: boolean }
```

Example request:
```json
{
  "is_active": false
}
```

Response `200`:
```ts
{
  data: {
    rule: { account_dimension_rule_id: string, account_number: string, dimension_id: string, sie_dim_no: number, dimension_name: string, rule_type: "required" | "default" | "fixed", value_id: string | null, value_code: string | null, value_name: string | null, is_active: boolean }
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
    "rule": {
      "account_dimension_rule_id": "5b7e…",
      "account_number": "4010",
      "dimension_id": "0e9c…",
      "sie_dim_no": 6,
      "dimension_name": "Projekt",
      "rule_type": "required",
      "value_id": null,
      "value_code": null,
      "value_name": null,
      "is_active": false
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/dimensions/rules/{id}`

**Delete an account dimension rule.**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Removes the rule: from then on the account neither requires nor fills in that dimension. Nothing booked changes. Pausing it instead keeps the configuration (PATCH is_active=false). Idempotent. Dry-runnable.

**Use when:** A rule no longer applies.
**Do not use for:** A short pause (PATCH is_active=false).

**Pitfalls:**
- A rule of another company, or one already deleted, answers 404 DIMENSION_RULE_NOT_FOUND.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { deleted: true, account_dimension_rule_id: string },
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
    "account_dimension_rule_id": "5b7e…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/fiscal-periods`

**List fiscal periods (räkenskapsår).**
`scope:reports:read · risk:low · idempotent`

Returns every fiscal period for the company ordered by period_start DESC. is_closed=true means bokslut has been signed; locked_at non-null means writes are blocked at the DB-trigger level.

**Use when:** You need to find the active period before booking, build a year-selector UI, or audit the period-lock history.
**Do not use for:** Creating, editing, locking or closing periods: use POST /fiscal-periods, PATCH /fiscal-periods/{id}, POST /fiscal-periods/{id}/lock, /unlock, /close and /year-end.

**Pitfalls:**
- previous_period_id chains the bokslut continuity (BFNAR 2013:2). A null value on a non-first period is a data-quality red flag.
- A period can be locked but not closed (löpande bokföring of the new year while bokslut work continues on the prior year: see BFL 5 kap 2 § for the löpande bokföring deadline).
- BFL 3 kap caps a single fiscal period at 18 months, an extended first year included; exceeds_18_months flags one past it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    fiscal_periods: { id: string, handle?: string, name: string, period_start: string, period_end: string, is_closed: boolean, closed_at: string | null, locked_at: string | null, previous_period_id: string | null, created_at: string, duration_days: number, exceeds_18_months: boolean }[]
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
    "fiscal_periods": [
      {
        "id": "fp_2026",
        "name": "Räkenskapsår 2026",
        "period_start": "2026-01-01",
        "period_end": "2026-12-31",
        "is_closed": false,
        "locked_at": null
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

### `POST /api/v1/companies/{companyId}/fiscal-periods`

**Create a fiscal year (räkenskapsår).**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run`

Creates a räkenskapsår and links it into the continuity chain (previous_period_id, BFNAR 2013:2). The year must be at most 18 months, end on a month end, and start on the 1st unless it becomes the earliest year (BFL 3 kap. 1 and 3 §§); for an enskild firma it ends on 31 December and only the earliest year may start after 1 January. It must be contiguous with its neighbours: appended, it starts the day after the latest year ends; filling a gap of at most 18 months, it also ends the day before the next year starts; a longer gap is filled one year at a time from its oldest end; prepended, it ends the day before the earliest year starts. A still-open prior year does not block: the 201 carries a PRIOR_FISCAL_YEAR_STILL_OPEN warning. Idempotent. Dry-runnable.

**Use when:** The company needs the next räkenskapsår to book in (e.g. January arrives), or an earlier year must exist before its SIE file or opening balances can be imported.
**Do not use for:** Closing the prior year (run the year-end), or changing an existing year (PATCH /fiscal-periods/{id}).

**Pitfalls:**
- A start that does not continue the preceding year answers 400 FISCAL_PERIOD_NOT_CONTIGUOUS with details.expected_start (or details.expected_end): retry with that date.
- A gap of more than 18 months between two years takes several creates, since one year over all of it answers 400 FISCAL_PERIOD_TOO_LONG: create a 12-month year starting on details.expected_start, then the next, until the last one ends on details.gap_end. The year that closes the gap becomes the previous year of the one after it.
- Overlapping an existing year answers 409 FISCAL_PERIOD_OVERLAP.
- An enskild firma uses the calendar year: any other year answers 400 FISCAL_PERIOD_ENSKILD_FIRMA_CALENDAR_YEAR, with details.rule end_31_december or start_1_january.
- There is no delete: a wrong year can be re-dated with PATCH only while nothing is posted in it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ name: string, period_start: string, period_end: string }
```

Example request:
```json
{
  "name": "Räkenskapsår 2027",
  "period_start": "2027-01-01",
  "period_end": "2027-12-31"
}
```

Response `200`:
```ts
{
  data: {
    fiscal_period: { id: string, handle?: string, name: string, period_start: string, period_end: string, is_closed: boolean, closed_at: string | null, closed_externally: boolean, locked_at: string | null, previous_period_id: string | null, created_at: string }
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
    "fiscal_period": {
      "id": "a8f1…",
      "name": "Räkenskapsår 2027",
      "period_start": "2027-01-01",
      "period_end": "2027-12-31",
      "is_closed": false,
      "closed_at": null,
      "closed_externally": false,
      "locked_at": null,
      "previous_period_id": "5c2e…",
      "created_at": "2026-12-01T09:00:00Z"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/fiscal-periods/{id}`

**Rename or re-date an open fiscal year.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run · reversible`

Sparse update of an open, unlocked räkenskapsår: name, period_start, period_end. The name can change at any time on an open year. The dates can move also when the year already holds verifikat, as long as nothing it holds is affected: every verifikat and draft stays inside the new dates, posted opening balances keep the start, and no lock, year-end work, filing or SIE hold covers the change. New dates follow the same BFL 3 kap. rules as create (18-month cap, month-end end, 1st-of-month start unless it is the earliest year, calendar year for an enskild firma), may not overlap another year and keep the chain to the neighbouring years. Idempotent. Dry-runnable.

**Use when:** A year was created with the wrong dates or name, for example a first year that starts a day after the registration date at Bolagsverket.
**Do not use for:** Moving verifikat between years, changing a locked or closed year (beyond correcting the earliest year start within its month), or re-dating a year whose annual report or declaration is already filed.

**Pitfalls:**
- A re-date that would affect what the year holds answers 409 FISCAL_PERIOD_DATES_BLOCKED; details.blockers names every reason (for example entries_outside with the first and last date outside the new dates). Send only name to rename.
- A locked year answers 409 FISCAL_PERIOD_UPDATE_LOCKED, a closed one 409 FISCAL_PERIOD_UPDATE_CLOSED. One exception: the earliest year may move only its start within the month it starts in (to the registration day), also when closed or locked.
- Only the earliest year can move its start and only the latest year its end: a boundary shared with a neighbouring year answers 400 FISCAL_PERIOD_NOT_CONTIGUOUS.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ name?: string, period_start?: string, period_end?: string }
```

Example request:
```json
{
  "period_end": "2027-06-30"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    name: string,
    period_start: string,
    period_end: string,
    is_closed: boolean,
    closed_at: string | null,
    closed_externally: boolean,
    locked_at: string | null,
    previous_period_id: string | null,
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
    "id": "a8f1…",
    "name": "Räkenskapsår 2027",
    "period_start": "2027-01-01",
    "period_end": "2027-06-30",
    "is_closed": false,
    "closed_at": null,
    "closed_externally": false,
    "locked_at": null,
    "previous_period_id": "5c2e…",
    "created_at": "2026-12-01T09:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/fiscal-periods/{id}`

**Remove an empty first fiscal year.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run`

Removes the company's earliest räkenskapsår when it holds nothing: no verifikat or draft of any status, no issued voucher number, no SIE import in place or in progress (undo it first), no other record pointing at it, not closed, locked, behind the lock date or filed. The next year becomes the first year, so its start may then move to the registration day (PATCH, 18-month cap). The removal is written to the audit log. Dry-runnable.

**Use when:** An empty year lies before the company existed (seeded by an older onboarding) and keeps the real first year from starting on the registration day.
**Do not use for:** Removing a year that holds verifikat (correct them, or reset the year first), a year after the first, or merging two years.

**Pitfalls:**
- Any reason answers 409 FISCAL_PERIOD_DELETE_BLOCKED; details.blockers names each (has_entries, not_first_year, only_year, period_locked, linked_records, ...).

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
    id: string,
    handle?: string,
    name: string,
    period_start: string,
    period_end: string,
    is_closed: boolean,
    closed_at: string | null,
    closed_externally: boolean,
    locked_at: string | null,
    previous_period_id: string | null,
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
    "id": "a8f1…",
    "name": "Räkenskapsår 2027",
    "period_start": "2027-01-01",
    "period_end": "2027-12-31",
    "is_closed": false,
    "closed_at": null,
    "closed_externally": false,
    "locked_at": null,
    "previous_period_id": "5c2e…",
    "created_at": "2026-12-01T09:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/fiscal-periods/{id}/accruals-proposal`

**The year-end accruals Accounted proposes for a fiscal period, with the lines to book.**
`scope:reports:read · risk:low · idempotent`

Computes what the closing of the period needs in accruals and answers one proposal per kind, each with balanced verifikat lines. Today there is one kind: vacation_liability_change, the change of the vacation liability (2920) with its social fees (2940), from the employees' vacation days and pay in Accounted against what stands on 2920. notices says, in Swedish, why something was looked at and not proposed, so an empty list is never read as nothing to do. Books nothing.

**Use when:** Preparing the closing of a fiscal year for a company whose payroll runs in Accounted, before POST /fiscal-periods/{id}/year-end.
**Do not use for:** Spreading one cost or income over months (POST /accrual-schedules), or finding invoices that should be spread: this answers the vacation liability only.

**Pitfalls:**
- The proposal is for period_end, the last day of the fiscal year, not for a month.
- To book one, create a draft of its lines with POST /journal-entries dated period_end, then post it with POST /journal-entries/{id}/commit. A draft changes nothing here: only once it is posted does 2920 hold the liability and the proposal is gone.
- reverses_on null means that the verifikat is not to be reversed next year; the vacation liability never is.
- A company with a balance on 2920 and no employees in Accounted gets a notice and no proposal: its payroll runs elsewhere.
- warnings are for the person who approves the booking, in Swedish. They count employees and never name them: the liability of each is on GET /reports/vacation-liability (payroll:read).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    fiscal_period: { fiscal_period_id: string, name: string, period_start: string, period_end: string },
    proposals: { kind: string, label: string, description: string, amount: number, lines: { account_number: string, debit_amount: number, credit_amount: number, line_description?: string }[], reverses_on: string | null, warnings: string[], computation?: Record<string, unknown> }[],
    notices: string[]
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
    "fiscal_period": {
      "fiscal_period_id": "7c2b…",
      "name": "Räkenskapsår 2026",
      "period_start": "2026-01-01",
      "period_end": "2026-12-31"
    },
    "proposals": [
      {
        "kind": "vacation_liability_change",
        "label": "Ökning av semesterlöneskuld (10000 kr + avgifter)",
        "description": "Justering av 2920 mot 7290 plus 31,42 % sociala avgifter på 2940 mot 7519. Saldot på 2920 rullas vidare till nästa år (ingen vändning).",
        "amount": 13142,
        "lines": [
          {
            "account_number": "7290",
            "debit_amount": 10000,
            "credit_amount": 0,
            "line_description": "Förändring av semesterlöneskuld"
          },
          {
            "account_number": "2920",
            "debit_amount": 0,
            "credit_amount": 10000,
            "line_description": "Upplupna semesterlöner"
          },
          {
            "account_number": "7519",
            "debit_amount": 3142,
            "credit_amount": 0,
            "line_description": "Sociala avgifter på upplupen semester (31,42 %)"
          },
          {
            "account_number": "2940",
            "debit_amount": 0,
            "credit_amount": 3142,
            "line_description": "Upplupna sociala avgifter på semester"
          }
        ],
        "reverses_on": null,
        "warnings": [],
        "computation": {
          "current_2920": 20000,
          "closing_target": 30000,
          "delta": 10000,
          "avgifter_rate": 0.3142,
          "avgifter_delta": 3142,
          "employee_rows": 2,
          "vacation_year_start": "2026-04-01"
        }
      }
    ],
    "notices": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/compliance`

**Answer the årsredovisning compliance questions and record the confirmations.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run · reversible`

Sparse update of the compliance profile the ÅRL, K2 and K3 checks read: publikt bolag, likvidation, listed securities, moderföretag and group size, foreign branch, crypto, share-based payments, convertibles, building revenue share, deferred tax, the K3 scope questions (previous_year_framework: the framework of the previous årsredovisning, none for the first one; has_other_temporary_differences), reporting currency, revisionsberättelse, dividend prudence. narrative_confirmed, k2_assessment_confirmed and signer_roster_confirmed record (true) or withdraw (false) the user's confirmations with a timestamp. Answers the recomputed eligibility, validation and capabilities. Idempotent. Dry-runnable.

**Use when:** The validation (accounted_validate_arsredovisning) reports an unanswered compliance question or a missing confirmation.
**Do not use for:** The document texts (POST .../arsredovisning/narrative) or the signer roster itself (POST .../arsredovisning/signatures).

**Pitfalls:**
- An unanswered question is null, never false: false is a legal assertion that the condition does not apply.
- signer_roster_confirmed asserts the roster matches the board and VD registered at Bolagsverket; any later roster change clears it.
- is_parent_company false also clears parent_group_size and prepares_consolidated_accounts.
- Send at least one field (400 VALIDATION_ERROR otherwise).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  is_public_limited_company?: boolean | null,
  is_in_liquidation?: boolean | null,
  securities_traded_on_regulated_market?: boolean | null,
  is_parent_company?: boolean | null,
  parent_group_size?: "none" | "small" | "large" | null,
  prepares_consolidated_accounts?: boolean | null,
  has_foreign_branch?: boolean | null,
  has_crypto_assets?: boolean | null,
  has_share_based_payments?: boolean | null,
  has_convertible_debt?: boolean | null,
  building_revenue_share_pct?: number | null,
  has_material_deferred_tax?: boolean | null,
  previous_year_framework?: "k2" | "k3" | "none" | null,
  has_other_temporary_differences?: boolean | null,
  reporting_currency?: "SEK" | "EUR",
  auditor_report_required?: boolean | null,
  auditor_report_included?: boolean,
  auditor_firm_name?: string | null,
  auditor_opinion?: "unmodified" | "modified" | "avstyrkt_rr_br" | "avstyrkt_rr" | "avstyrkt_br" | "avstyrkt_rr_varken_br" | "avstyrkt_br_varken_rr" | "varken_rr_br" | "varken_rr" | "varken_br" | null,
  dividend_prudence_confirmed?: boolean | null,
  narrative_confirmed?: boolean,
  k2_assessment_confirmed?: boolean,
  signer_roster_confirmed?: boolean
}
```

Example request:
```json
{
  "is_public_limited_company": false,
  "k2_assessment_confirmed": true
}
```

Response `200`:
```ts
{
  data: {
    profile: Record<string, unknown>,
    disclosures: Record<string, unknown>,
    eligibility: Record<string, unknown>,
    validation: Record<string, unknown>,
    capabilities: Record<string, unknown>,
    report_summary: { proposed_dividend: number | null, distributable_equity: number | null }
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
    "profile": {
      "annual_report_profile_id": "9d3a…",
      "is_public_limited_company": false
    },
    "validation": {
      "stage": "draft",
      "ok": true,
      "error_count": 0,
      "warning_count": 1,
      "issues": []
    },
    "report_summary": {
      "proposed_dividend": 0,
      "distributable_equity": 412000
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/ixbrl`

**The K2 årsredovisning as an inline XBRL (XHTML) document.**
`scope:reports:read · risk:low · idempotent`

Generates the iXBRL document Bolagsverket's digital filing takes (K2, Bolagsverket taxonomy), for the live draft or a frozen version (version_id). The XHTML is also the human-readable document. It is not a filing: digital filing goes through connected software with the fastställelseintyg signed by BankID, which this API does not do.

**Use when:** Archiving the digital document, or validating it with external tools.
**Do not use for:** The pre-flight result as JSON (GET .../arsredovisning/ixbrl/validate) or a printable copy (GET .../arsredovisning/pdf).

**Pitfalls:**
- K2 aktiebolag. A K3 year (K3 AB risbs 2021-10-31) only for an aktiebolag that K3 is switched on for, until K3 opens for every company; no other legal form.
- The live draft is refused while an SIE import is unfinished (409); a frozen version stays readable.
- proposed_dividend (whole SEK) applies to the live draft only.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `version_id` | query | `string` | no | A frozen version (annual_report_version_id); omit for the live draft. |
| `proposed_dividend` | query | `number` | no | Live draft only: proposed dividend in whole SEK for the resultatdisposition. |

Response `200` (`application/xhtml+xml`).

---

### `GET /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/ixbrl/validate`

**Pre-flight the generated iXBRL årsredovisning against Bolagsverket's kontrollera rules.**
`scope:reports:read · risk:low · idempotent`

Generates the K2 inline XBRL document (the live draft, or a frozen version with version_id) and runs the local mirror of Bolagsverket's kontrollera checks on it, plus a generation dry run and the 5 MB size limit. Issues carry the Bolagsverket code where one exists (e.g. 1107 missing signers) or ACC-*. Nothing is sent to Bolagsverket. Read-only.

**Use when:** Before a digital filing, or to see why the iXBRL document is not ready.
**Do not use for:** The ÅRL/K2 completeness checks per stage (accounted_validate_arsredovisning), or the document itself (GET .../arsredovisning/ixbrl, v1 only).

**Pitfalls:**
- K2 aktiebolag. A K3 year only for an aktiebolag that K3 is switched on for, until K3 opens for every company: it is then checked with the K3 rules (ACC-K3-*), and any other K3 year is refused. Direct filing of K3 is a separate gate and stays closed.
- A validation with issues still answers 200; read ok and error_count.
- An unknown version_id answers 404 NOT_FOUND.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `version_id` | query | `string` | no | A frozen version (annual_report_version_id); omit for the live draft. |
| `proposed_dividend` | query | `number` | no | Live draft only: proposed dividend in whole SEK for the resultatdisposition. |

Response `200`:
```ts
{
  data: {
    ok: boolean,
    issues: { code: string, severity: "error" | "warn", message: string }[],
    error_count: number,
    warning_count: number,
    generated_bytes: number,
    entry_point: string,
    period: { start: string, end: string },
    annual_report_version_id: string | null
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
    "ok": false,
    "issues": [
      {
        "code": "1107",
        "severity": "error",
        "message": "Underskrifter saknas."
      }
    ],
    "error_count": 1,
    "warning_count": 0,
    "generated_bytes": 84211,
    "entry_point": "k2-ab-risbs-2024-09-12",
    "period": {
      "start": "2026-01-01",
      "end": "2026-12-31"
    },
    "annual_report_version_id": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/narrative`

**Edit the årsredovisning texts: förvaltningsberättelse, resultatdisposition, disclosure notes and own note texts.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run · reversible`

Saves the narrative overrides for a räkenskapsår's årsredovisning, as the dashboard's text step does. Only the fields sent change; null clears a field back to the generated text. Covers the förvaltningsberättelse (description, important_events), the resultatdisposition text and proposed_dividend, the årsstämma date and decision, the ÅRL 5 kap. disclosures (long-term debt, ställda säkerheter, eventualförpliktelser), koncernförhållanden, a manual medelantal anställda, own note texts (note_overrides by note key), the K3 kassaflödesanalys omission, the K3 disclosure answers (disclosure_answers by requirement id: {applies, text, choice, confirmed, amounts}; read the open ones from the validation issues and the k3_disclosures of the report; amounts holds kronor by the key of each amount the requirement lists there; a requirement marked voluntary prints nothing until applies is true; the text of fb.eget_kapital is an optional comment printed under the equity specification), the kind of each equity verifikat the ledger cannot classify (equity_movement_overrides by journal_entry_id; on a K3 årsredovisning also tackning_forlust for a transfer the report lists in equity_specification.current.loss_cover_transfers, which otherwise reads as booked; a K3 year refuses a kind its eget kapital matrix cannot show, with a warning) and whether the K3 equity specification is its own statement (equity_statement_separate). note_overrides, disclosure_answers and equity_movement_overrides merge: only the keys sent change and null removes one. For a K2 or a K3 årsredovisning, fixed_asset_note_rows states the few rows of the anläggningstillgångar note that neither the anläggningsregister nor the ledger can tell apart, per balance sheet post and in whole kronor: omräkningsdifferenser (cost.omrakningsdifferenser, depreciation.omrakningsdifferenser) and where a nedskrivning booked on the post's write-down accounts outside the register came from or went (impairment.fusion, impairment.forsaljningar, impairment.omklassificeringar, impairment.omrakningsdifferenser); in a K3 year also the uppskrivningar of a post (revaluation.*). The rest of the note is derived: each asset in the register says how it was acquired (acquisition_type on the asset), which puts it on the Inköp, Rörelseförvärv, Fusion or Omklassificeringar row. The rows merge one by one: a row sent replaces that row, null removes a row, a post or all of them. For a K3 årsredovisning whose comparison year came in as an SIE balance file (#IB, #UB and #RES, no verifikat), previous_year_equity_movements states the movements of that year's equity the file cannot show, per equity post (the concept, for example BalanseratResultat) and kind (utdelning, aktieagartillskott, nyemission, fondemission, ...), in whole kronor, an increase of the post positive. The year's result and the disposition of last year's result are read from the file; equity_specification.previous.balance_file.posts lists each post with what the file does not show of its change: unexplained_exact to the öre, and unexplained in whole kronor, which prints as Övriga förändringar until the post's stated rows sum to within less than a krona of unexplained_exact (the öre left are rounding, so less than a krona needs no rows). They merge row by row like fixed_asset_note_rows. For a K2 årsredovisning whose comparison year is closed but whose books are not what its adopted årsredovisning printed (a ledger changed after the report was adopted), comparison_figures states the comparison column post by post in place of the books: keys are the K2 concepts the report preview lists under comparison_figures.posts (with the books' figure beside each), values whole kronor as the report prints them (a cost negative); every sum is computed, completeness blocks a stated column that does not balance or whose Årets resultat differs between the statements, and it merges post by post (null removes a post, null for the field removes them all). Refused with 400 for a K3 year (details.rule k2_only), without a comparison year (no_comparison_year), for a comparison year still open (comparison_year_open) and for a concept that is no post (unknown_post, details.allowed lists the posts). For a K2 or a K3 årsredovisning, flerarsoversikt_years states the earlier years of the flerårsöversikt that are not in the books, at most the two before the comparison year, the newest missing one first. Each is keyed by the last day of the räkenskapsår and gives its first day (period_start), net_revenue, result_after_financial and, for K3, balance_sheet_total in whole kronor, and soliditet_pct in percent, all as that year's own adopted årsredovisning shows them. It merges year by year (null removes a year, null for the field removes them all). A save clears the narrative confirmation in the compliance profile. Allowed after the period is closed; refused once a Bolagsverket submission is registrerad. Idempotent. Dry-runnable.

**Use when:** Writing or correcting the texts of the årsredovisning before a version is frozen for signing.
**Do not use for:** The compliance profile answers (PATCH .../arsredovisning/compliance), the figures (they come from the books, apart from a K2 comparison column stated as comparison_figures and earlier years of the flerårsöversikt stated as flerarsoversikt_years), or freezing the document (POST .../arsredovisning/versions).

**Pitfalls:**
- A version already frozen keeps its text: freeze a new version after editing.
- flerarsoversikt_years: a year with figures in the books is never stated, nor is the comparison year, which comes into Accounted with an amount for every post (ÅRL 3 kap. 5 §). Refused with 400 without a year before the report's own (details.rule no_previous_year), for a year that is not the next one missing (not_the_missing_year, where details.expected gives the dates of the one that is; no_year_missing when none is), for dates a räkenskapsår cannot have (exceeds_18_months, start_not_first_of_month, overlaps_recorded_year) and for a K3 year without its balansomslutning (balance_sheet_total_missing). The MCP tool accounted_preview_arsredovisning lists the years that can be stated beforehand, under overview_years.missing. A räkenskapsår of another length than twelve months is stated with its own dates.
- agm_disposition_outcome alternative_decision needs agm_disposition_decision text (400 VALIDATION_ERROR).
- parent_company_org_number is an organisationsnummer or a foreign registration id; a personnummer is refused.
- Registered at Bolagsverket: 409 ARSREDOVISNING_REGISTERED.
- Saving clears narrative_confirmed: confirm again with PATCH .../compliance {"narrative_confirmed": true}.
- A disclosure_answers key must be a requirement id of the K3 disclosure matrix (for example not.handelser_efter_balansdagen); an unknown id is 400 VALIDATION_ERROR.
- A K2 year reads two disclosure answers. not.lan_ledande (lån till ledande befattningshavare, ÅRL 5 kap. 18 §): its text prints as its own note when applies is true; applies true without text is an error that keeps the document from being frozen. not.uppskrivningsfond (ÅRL 5 kap. 11 §): asked for when the uppskrivningsfond (2085) changed during the year, as the error AR-NOTE-REVALUATION-RESERVE says, and the document cannot be frozen without its text; the note itself prints the amounts of the fund from the books. A K2 year does not use the other disclosure_answers.
- A K2 year takes no note of its own. The only note text it lets you rewrite is note 1, note_overrides.redovisningsprinciper_k2, which must still name årsredovisningslagen and BFNAR 2016:10 (error AR-NOTE-PRINCIPLES-FRAMEWORK otherwise); it is not read for a year that switched from K3 to K2, whose note 1 states the reasons. The K3 keys print nowhere in a K2 year. Ställda säkerheter and eventualförpliktelser print as notes only when there is a text to state. What a K2 note cannot hold goes in the förvaltningsberättelse: description or important_events.
- fixed_asset_note_rows: amounts are positive as the taxonomy names the row, so an omräkningsdifferens that lowers anskaffningsvärden is negative and one that lowers accumulated avskrivningar or nedskrivningar is positive. Every stated row must be booked: an impairment.* row is taken out of what the post's write-down accounts moved beyond the register, an omräkningsdifferens is what its anskaffnings- or avskrivningskonton moved beyond it. Each post with stated rows must tie to its books at the end of the year and at its start, or the document cannot be frozen. Anskaffningsvärden and avskrivningar that came by rörelseförvärv, fusion or omklassificering are not stated: set acquisition_type on the asset. The post BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten (1010-1019) exists only in a K3 year: stated on it for a K2 year, 400 VALIDATION_ERROR.
- fixed_asset_note_rows revaluation.* rows (uppskrivningar) are for a K3 year only, 400 VALIDATION_ERROR for a K2 year, and not for Goodwill. Positive amounts: revaluation.arets raises the uppskrivningar; revaluation.avskrivningar, revaluation.nedskrivningar and revaluation.forsaljningar lower them; revaluation.fusion, revaluation.omklassificeringar and revaluation.omrakningsdifferenser raise them, or lower them when negative. They must be booked on the post's own accounts, not on its write-down accounts. They carry into the later years' opening balances; revaluation.ingaende states, once, uppskrivningar at the start of the year that no earlier year states.
- fixed_asset_note_rows omräkningsdifferenser carry forward: the amount stays in the post's opening balances every later year, because it is still on the post's accounts and the register does not hold it. When the asset is sold or scrapped, state the opposite amount that year to take it out. In a K3 year, one stated on KoncessionerPatentLicenserVarumarkenLiknandeRattigheter in a K2 year covers 1010-1019 too, which K3 reports as BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: it lands on the K3 post of the register's assets on those accounts that year when they were all on one of the two posts; when they were not, state on BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten the part on 1010-1019 of all K2 years' rows on koncessioner together as k2.cost.omrakningsdifferenser and k2.depreciation.omrakningsdifferenser, positive as on the K2 rows; the part can exceed their total, or have the other sign, when the other koncessioner accounts moved the other way. Each row stands on its own: stated, it replaces the register's placement of its amounts for every K2 year, so it includes what the register placed, and the rest stays on koncessioner. A nonzero row when no K2 year stated an omräkningsdifferens on KoncessionerPatentLicenserVarumarkenLiknandeRattigheter blocks the document. A row that splits the amounts wrong blocks through each post's tie to its books or, when both posts still tie on value, gets a warning that gives the post's opening anskaffningsvärden, avskrivningar and nedskrivningar against the books. A row holds for the later years until a later year states it; 0 is a statement, and null removes the year's row so an earlier one holds again. Rows stored on BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten for a year now reported under K2 are not read.
- previous_year_equity_movements: send every row of a post in one save. Each post sent must, once merged, have no rows left or rows whose sum is less than a krona from its unexplained_exact in equity_specification.previous.balance_file.posts (0 for a post not listed there), or the save is 400 VALIDATION_ERROR with details.rule does_not_tie. Refused with 400 for a K2 year (details.rule k3_only), for a comparison year not read from a balance file (not_balance_file) and for a decrease in a row K3's eget kapital matrix takes increases only in (matrix_refuses). The comparison year prints only when the specification is its own statement (equity_statement_separate).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  description?: string | null,
  important_events?: string | null,
  resultatdisposition?: string | null,
  proposed_dividend?: number | null,
  agm_date?: string | null,
  long_term_debt_over_five_years?: number | null,
  securities_pledged?: string | null,
  contingent_liabilities?: string | null,
  parent_company_name?: string | null,
  parent_company_org_number?: "" | string | null,
  parent_company_city?: string | null,
  medelantal_anstallda_override?: number | null,
  member_count_change?: string | null,
  insatser_repayable_next_year?: number | null,
  forlagsinsatser_dividend_right?: string | null,
  forlagsinsatser_redeemable_two_years?: number | null,
  long_term_debt_over_five_years_confirmed?: boolean,
  securities_pledged_confirmed?: boolean,
  contingent_liabilities_confirmed?: boolean,
  parent_company_confirmed?: boolean,
  agm_disposition_outcome?: "proposal_approved" | "alternative_decision" | null,
  agm_disposition_decision?: string | null,
  note_overrides?: Record<string, string | null>,
  omit_kassaflodesanalys?: boolean,
  kassaflodesanalys_omission_confirmed?: boolean,
  disclosure_answers?: Record<string, { applies?: boolean | null, text?: string | null, choice?: string | null, confirmed?: boolean, amounts?: Record<string, number> | null } | null>,
  equity_movement_overrides?: Record<string, "rattelse_av_fel" | "andrad_redovisningsprincip" | "uppskrivning" | "verkligt_varde" | "ovriga_direkt_mot_eget_kapital" | "utdelning" | "aktieagartillskott" | "aterbetalt_tillskott" | "nyemission" | "andra_vardeoverforingar" | "omforing" | "tackning_forlust" | "skatteeffekt" | null>,
  equity_statement_separate?: boolean,
  fixed_asset_note_rows?: Record<string, Record<string, number | null> | null> | null,
  previous_year_equity_movements?: Record<string, Record<string, number | null> | null> | null,
  comparison_figures?: Record<string, number | null> | null,
  flerarsoversikt_tkr?: boolean,
  flerarsoversikt_years?: Record<string, { period_start: string, net_revenue: number, result_after_financial: number, soliditet_pct: number, balance_sheet_total?: number } | null> | null
}
```

Example request:
```json
{
  "description": "Bolaget bedriver konsultverksamhet inom IT.",
  "agm_date": "2027-05-20"
}
```

Response `200`:
```ts
{
  data: {
    narrative_id: string,
    fiscal_period_id: string,
    description: string | null,
    important_events: string | null,
    resultatdisposition: string | null,
    proposed_dividend: number | null,
    agm_date: string | null,
    long_term_debt_over_five_years: number | null,
    securities_pledged: string | null,
    contingent_liabilities: string | null,
    parent_company_name: string | null,
    parent_company_org_number: string | null,
    parent_company_city: string | null,
    medelantal_anstallda_override: number | null,
    agm_disposition_outcome: "proposal_approved" | "alternative_decision" | null,
    agm_disposition_decision: string | null,
    note_overrides: Record<string, string>,
    omit_kassaflodesanalys: boolean,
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
    "narrative_id": "1f0e…",
    "fiscal_period_id": "7c2b…",
    "description": "Bolaget bedriver konsultverksamhet inom IT.",
    "agm_date": "2027-05-20",
    "updated_at": "2027-03-02T09:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/pdf`

**The årsredovisning as PDF: the live draft or a frozen version.**
`scope:reports:read · risk:low · idempotent`

Renders the årsredovisning for the räkenskapsår (K2 or K3 template by the framework) as the dashboard does. Without version_id it is the live draft from the books, named ...-utkast.pdf; with version_id it is that immutable version with the signatures recorded on it, named ...-papperskopia.pdf once signed. Nothing is sent to Bolagsverket.

**Use when:** A printable copy for the board to sign on paper, the archive, or a review.
**Do not use for:** The inline XBRL document for digital filing (GET .../arsredovisning/ixbrl) or the report as JSON (accounted_preview_arsredovisning).

**Pitfalls:**
- The live draft is refused while an SIE import is unfinished (409); a frozen version stays readable.
- An unknown version_id answers 404 NOT_FOUND.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `version_id` | query | `string` | no | A frozen version (annual_report_version_id); omit for the live draft. |

Response `200` (`application/pdf`).

---

### `GET /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/signatures`

**The årsredovisning signer roster and its signatures.**
`scope:reports:read · risk:low · idempotent`

The signer roster of the räkenskapsår, which is the list the next finalize binds: the unbound pending slots when the roster has changed since the last lock (they hold everyone, also the signers the locked version had), otherwise the slots bound to the latest version with their status, signing date, method and evidence reference. The signature_id values are what PATCH and DELETE .../signatures/{signatureId} take; the first roster change after a lock, and finalizing a version, give the slots new ids. Read-only.

**Use when:** Before adding a signer (avoid duplicates) or to find the slot to record a signature on after a version is finalized.
**Do not use for:** The report content (accounted_preview_arsredovisning) or the version list (accounted_list_arsredovisning_versions).

**Pitfalls:**
- Declined slots are listed too; they do not appear in the document.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    signatures: { signature_id: string, fiscal_period_id: string, annual_report_version_id: string | null, role: string, signer_name: string, status: "pending" | "signed" | "declined", signed_at: string | null, signing_method: "paper_original" | "advanced_e_signature" | "bankid" | "bolagsverket" | null, evidence_reference: string | null, evidence_recorded_at: string | null, created_at: string }[]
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
    "signatures": [
      {
        "signature_id": "5b1c…",
        "fiscal_period_id": "7c2b…",
        "annual_report_version_id": null,
        "role": "Styrelseledamot",
        "signer_name": "Anna Andersson",
        "status": "pending",
        "signed_at": null,
        "signing_method": null,
        "evidence_reference": null,
        "evidence_recorded_at": null,
        "created_at": "2027-03-02T09:00:00Z"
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

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/signatures`

**Add a board member or the VD to the årsredovisning signer roster.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run · reversible`

Adds a pending signer slot (role and name) to the roster for the räkenskapsår. ÅRL 2 kap. 7 § requires every ordinarie styrelseledamot and the VD, if any, to sign. This records who is to sign; it signs nothing and involves no BankID. After a version has been locked, the first add starts the roster from the locked one, so the next finalize binds the locked version's signers and the one added. Any roster change clears the signer roster confirmation. Answers 201 with the slot. Idempotent. Dry-runnable.

**Use when:** Setting up who signs, before finalizing a version (POST .../arsredovisning/versions action finalize).
**Do not use for:** Recording that someone signed (PATCH .../signatures/{signatureId}) or filing with Bolagsverket.

**Pitfalls:**
- A role and name already on the roster (GET .../signatures: the unbound slots, or the slots of the last locked version while nothing has changed since) answers 409 ARSREDOVISNING_SIGNER_ALREADY_EXISTS.
- A signer added after a version was locked is bound by the next finalize, never by the version already locked: confirm the roster and finalize again.
- An add that leaves the whole roster equal to the locked one, role and name to the letter (the one signer removed after the lock is added back, and nothing else changed), puts the period back on the locked version: the unbound slots are dropped, and the answer is 200 with that person's slot on the locked version. Any other add answers 201.
- signer_name is the first and last name as registered at Bolagsverket; a single word or a personnummer is refused (400).
- Confirm the roster afterwards: PATCH .../compliance {"signer_roster_confirmed": true}.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  role: "Styrelseledamot" | "Styrelseordförande" | "VD" | "Verkställande direktör" | "Auktoriserad revisor" | "Godkänd revisor" | "Huvudansvarig revisor",
  signer_name: string
}
```

Example request:
```json
{
  "role": "Styrelseledamot",
  "signer_name": "Anna Andersson"
}
```

Response `200`:
```ts
{
  data: {
    signature_id: string,
    fiscal_period_id: string,
    annual_report_version_id: string | null,
    role: string,
    signer_name: string,
    status: "pending" | "signed" | "declined",
    signed_at: string | null,
    signing_method: "paper_original" | "advanced_e_signature" | "bankid" | "bolagsverket" | null,
    evidence_reference: string | null,
    evidence_recorded_at: string | null,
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
    "signature_id": "5b1c…",
    "fiscal_period_id": "7c2b…",
    "annual_report_version_id": null,
    "role": "Styrelseledamot",
    "signer_name": "Anna Andersson",
    "status": "pending",
    "signed_at": null,
    "signing_method": null,
    "evidence_reference": null,
    "evidence_recorded_at": null,
    "created_at": "2027-03-02T09:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/signatures/{signatureId}`

**Record that a signer signed the frozen årsredovisning version, or declined.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run`

status signed records the evidence of a signature made outside the product (a paper original or an advanced e-signature): the ready_for_signature version it is for, the method, where the original is kept (evidence_reference) and the signing time. status declined marks the slot declined. Only a pending slot of this period that a version has bound transitions, once. ÅRL requires each signer to date their signature; the date must fall between the version's finalization and today. Idempotent. Dry-runnable.

**Use when:** The board has signed the printed or e-signed document and the signatures are to be registered.
**Do not use for:** Adding signers (POST .../signatures), filing with Bolagsverket, or BankID signing in Accounted (POST .../versions/{versionId}/signing-request).

**Pitfalls:**
- A version that is not ready_for_signature answers 409 ARSREDOVISNING_VERSION_NOT_SIGNABLE.
- A slot already signed or declined, bound to another version, or of another period answers 409 SIGNATURE_INVALID_TRANSITION.
- A slot no version has bound (the roster changed after the last lock, or nothing is locked yet) answers 409 ARSREDOVISNING_SIGNER_ROSTER_CHANGED, for signed and declined alike: it is on the roster of the next finalize. Finalize a new version and record the signatures on its slots. To take someone off the roster, remove them (DELETE .../signatures/{signatureId}).
- A signed_at before finalization or in the future answers 400 ARSREDOVISNING_SIGNATURE_DATE_INVALID.
- evidence_reference is archive:<ref>, document:<id> or receipt:<ref>, not free text.
- Recorded signatures cannot be undone: finalize a new version instead.
- signing_method bankid answers 422 SIGNING_METHOD_RESERVED: it is set only when the board signs with BankID in Accounted. A BankID signature made in another service is advanced_e_signature.
- A slot covered by an open or partly signed BankID signing request answers 409 ARSREDOVISNING_SIGNING_TRACK_MIXED: a version is signed one way.
- A board slot is recorded in the medium the version's other board slots were signed in: paper_original next to paper_original, advanced_e_signature next to advanced_e_signature. The other medium answers 409 ARSREDOVISNING_BOARD_MEDIUM_MIXED: an årsredovisning is either on paper or electronic (ÅRL 2 kap. 5 och 7 §§).
- A revisor's slot (the revisorspåteckning) is recorded only after every board slot of the version is signed (409 ARSREDOVISNING_PATECKNING_BEFORE_BOARD), in the board's medium: advanced_e_signature when the board signed electronically, paper_original when it signed on paper (409 ARSREDOVISNING_PATECKNING_MEDIUM_MIXED), and once the profile's auditor_opinion is answered (409 ARSREDOVISNING_PATECKNING_OPINION_MISSING). The opinion and auditor_firm_name are frozen on the slot as it is signed.
- A version that a version locked later replaces answers 409 ARSREDOVISNING_VERSION_REPLACED: record the signature on the version in details.replaced_by_version_id.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `signatureId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  status: "signed" | "declined",
  annual_report_version_id?: string,
  signing_method?: "paper_original" | "advanced_e_signature" | "bankid",
  evidence_reference?: string,
  signed_at?: string
}
```

Example request:
```json
{
  "status": "signed",
  "annual_report_version_id": "4e7d…",
  "signing_method": "paper_original",
  "evidence_reference": "archive:AR-2026-1",
  "signed_at": "2027-03-05T10:00:00Z"
}
```

Response `200`:
```ts
{
  data: {
    signature_id: string,
    fiscal_period_id: string,
    annual_report_version_id: string | null,
    role: string,
    signer_name: string,
    status: "pending" | "signed" | "declined",
    signed_at: string | null,
    signing_method: "paper_original" | "advanced_e_signature" | "bankid" | "bolagsverket" | null,
    evidence_reference: string | null,
    evidence_recorded_at: string | null,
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
    "signature_id": "5b1c…",
    "fiscal_period_id": "7c2b…",
    "annual_report_version_id": "4e7d…",
    "role": "Styrelseledamot",
    "signer_name": "Anna Andersson",
    "status": "signed",
    "signed_at": "2027-03-05T10:00:00Z",
    "signing_method": "paper_original",
    "evidence_reference": "archive:AR-2026-1",
    "evidence_recorded_at": null,
    "created_at": "2027-03-02T09:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/signatures/{signatureId}`

**Remove a signer from the årsredovisning roster.**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Takes a signer off the roster the next finalize binds. signature_id is a slot GET .../signatures lists. An unbound pending slot is deleted. For a slot the last locked version has bound, the roster first starts from that locked roster (its signers are copied into unbound slots, unless the roster has already changed since the lock) and that person's copy is deleted. A slot a version has bound is never changed: the locked version keeps its signers, and the change reaches the document when the roster is confirmed (PATCH .../compliance {"signer_roster_confirmed": true}) and a new version is finalized. Any roster change clears the signer roster confirmation. Idempotent. Dry-runnable.

**Use when:** A signer was added by mistake or has left the board, before or after a version was finalized.
**Do not use for:** Declining a bound slot (PATCH .../signatures/{signatureId} {"status": "declined"}).

**Pitfalls:**
- A signature_id that is not on the roster (unknown, already removed, of another period, signed or declined while unbound, or bound to a version older than the last locked one) answers 409 ARSREDOVISNING_SIGNER_ROSTER_LOCKED. GET .../signatures lists the roster.
- A signer of a version filed or registered at Bolagsverket (that version's slot, or the person's copy on a roster changed since) answers 409 ARSREDOVISNING_SIGNER_ROSTER_LOCKED: the filed version keeps its signers. A signer added after the filing can still be removed.
- The last signer on the roster cannot be removed while the last locked version has that person (409 ARSREDOVISNING_SIGNER_ROSTER_LOCKED): an empty roster reads as the locked one, so they would still be on it. Add the person who signs instead first (POST .../signatures), then remove this one.
- The first change after a lock gives the slots new ids. The id of the locked slot still removes that person while they are on the roster; list the roster again for the new ids.
- A removal that leaves the whole roster equal to the locked one, role and name to the letter (the one signer added after the lock is removed again, and nothing else changed), drops the unbound slots: GET .../signatures then answers the locked version's slots again.
- Takes no body.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `signatureId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { signature_id: string, deleted: true },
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
    "signature_id": "5b1c…",
    "deleted": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/status`

**Where the årsredovisning stands and the one thing to do next, up to registrering at Bolagsverket.**
`scope:reports:read · risk:low · idempotent`

The steps of the årsredovisning for a räkenskapsår, derived from what is stored as the dashboard derives them: bokslut, scope, content, board, lock, signatures, agm, filing. Each step is done, current or upcoming. next is the one thing to do now: the step, the action, who acts (agent: the tool named stages it and a person approves; person: only a person can, such as a BankID signature or the fastställelseintyg at Bolagsverket; bolagsverket: wait), the tool, and an instruction. Within the signatures step, next also covers the revisor's påteckning once the board has signed (record_pateckning) and a signer who declined (resolve_decline). The filing step is staged with accounted_file_arsredovisning when Accounted files with Bolagsverket itself (filing.connected_filing) and the board signed with BankID in Accounted; otherwise a person files. After the upload, next follows the Bolagsverket submission, and the revisionsberättelse an årsredovisning filed as arsredovisning_kompletteras waits for, until the årsredovisning is registered; then next is null and registered is true. Also answers the errors that block a step with their remediation, the version locked for signing and who signs its fastställelseintyg, its signers and their status, the BankID signing request, the årsstämma's date and decision with the date it is due by, the filing deadline, the årsredovisning's submission and the revisionsberättelse's, and app_url, the page in the app. Read-only.

**Use when:** Before each step of the årsredovisning, and to tell the user what happens next or what they must do themselves.
**Do not use for:** The report content (accounted_preview_arsredovisning), the full compliance check per stage (accounted_validate_arsredovisning) or the version list (accounted_list_arsredovisning_versions).

**Pitfalls:**
- by person means no tool can do it for the user: tell them what to do and where, then read the status again to follow up.
- next.tool names the door that starts the step; a write stages a proposal that a person approves in Accounted.
- blockers are the draft-stage errors the steps count; accounted_validate_arsredovisning with stage signing answers every check the lock runs.
- filing.submission.environment other than prod is a Bolagsverket test filing.
- Only the styrelseledamot or VD in version.certificate_signer can approve the filing: tell the user who that is before staging it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    fiscal_period_id: string,
    period: { start: string, end: string },
    framework: string | null,
    year_closed: boolean,
    steps: { key: "bokslut" | "scope" | "content" | "board" | "lock" | "signatures" | "agm" | "filing", state: "done" | "current" | "upcoming", detail: { kind: "none" | "done" | "errors" | "unsaved" | "draft" | "version" | "progress" | "k3_draft_only" } }[],
    next: { step: "bokslut" | "scope" | "content" | "board" | "lock" | "signatures" | "agm" | "filing" | "registration", action: "close_year" | "save_scope" | "fix_company" | "save_text" | "fix_content" | "confirm_content" | "add_signer" | "confirm_roster" | "fix_blockers" | "k3_draft_only" | "lock_version" | "register_signatures" | "save_agm" | "record_agm" | "file" | "record_pateckning" | "resolve_decline" | "check_upload" | "sign_certificate" | "file_revisionsberattelse" | "sign_revisionsberattelse" | "await_registration" | "answer_bolagsverket" | "closed_unregistered", by: "agent" | "person" | "bolagsverket", tool: string | null, instruction: string } | null,
    registered: boolean,
    blockers: { code: string, step: "bokslut" | "scope" | "content" | "board" | "lock" | "signatures" | "agm" | "filing", message: string, remediation: string | null }[],
    version: { annual_report_version_id: string, version_number: number, status: "draft" | "ready_for_signature" | "signed" | "filed" | "registered" | "superseded", finalized_at: string | null, certificate_signer: { first_name: string, last_name: string, role: string } | null } | null,
    signers: { signature_id: string, role: string, signer_name: string, status: "pending" | "signed" | "declined", signed_at: string | null, signing_method: "paper_original" | "advanced_e_signature" | "bankid" | "bolagsverket" | null }[],
    signing_request: { signing_request_id: string, status: "open" | "completed" | "declined" | "cancelled" | "expired", expires_at: string | null } | null,
    agm: { date: string | null, disposition_outcome: "proposal_approved" | "alternative_decision" | null, disposition_decision: string | null, recorded: boolean, due_by: string },
    filing: { due_by: string, digital_filing_eligible: boolean, connected_filing: { enabled: boolean, reason: string | null }, submission: { submission_id: string, annual_report_version_id: string | null, status: string, environment: string, handling_typ: string | null, uploaded_at: string | null, registered_at: string | null, error_message: string | null, bolagsverket_url: string | null, created_at: string } | null, revisionsberattelse: { submission_id: string, annual_report_version_id: string | null, status: string, environment: string, handling_typ: string | null, uploaded_at: string | null, registered_at: string | null, error_message: string | null, bolagsverket_url: string | null, created_at: string } | null },
    app_url: string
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
    "fiscal_period_id": "7c2b…",
    "period": {
      "start": "2026-01-01",
      "end": "2026-12-31"
    },
    "framework": "k2",
    "year_closed": true,
    "steps": [
      {
        "key": "bokslut",
        "state": "done",
        "detail": {
          "kind": "done"
        }
      },
      {
        "key": "lock",
        "state": "done",
        "detail": {
          "kind": "version",
          "number": 2
        }
      },
      {
        "key": "signatures",
        "state": "current",
        "detail": {
          "kind": "progress",
          "done": 1,
          "total": 2
        }
      }
    ],
    "next": {
      "step": "signatures",
      "action": "register_signatures",
      "by": "person",
      "tool": "accounted_get_signing_request",
      "instruction": "The board signs with BankID, each through their own link (1 of 2 signed). …"
    },
    "registered": false,
    "blockers": [],
    "version": {
      "annual_report_version_id": "4e7d…",
      "version_number": 2,
      "status": "ready_for_signature",
      "finalized_at": "2027-03-02T09:00:00Z",
      "certificate_signer": {
        "first_name": "Anna",
        "last_name": "Andersson",
        "role": "Styrelseledamot"
      }
    },
    "signers": [
      {
        "signature_id": "5b1c…",
        "role": "Styrelseledamot",
        "signer_name": "Anna Andersson",
        "status": "signed",
        "signed_at": "2027-03-03T10:12:00Z",
        "signing_method": "bankid"
      },
      {
        "signature_id": "6c2d…",
        "role": "Styrelseledamot",
        "signer_name": "Bo Berg",
        "status": "pending",
        "signed_at": null,
        "signing_method": null
      }
    ],
    "signing_request": {
      "signing_request_id": "8e1d…",
      "status": "open",
      "expires_at": "2027-03-16T09:00:00Z"
    },
    "agm": {
      "date": null,
      "disposition_outcome": null,
      "disposition_decision": null,
      "recorded": false,
      "due_by": "2027-06-30"
    },
    "filing": {
      "due_by": "2027-07-31",
      "digital_filing_eligible": true,
      "connected_filing": {
        "enabled": true,
        "reason": null
      },
      "submission": null,
      "revisionsberattelse": null
    },
    "app_url": "https://app.accounted.se/bookkeeping/year-end/arsredovisning?period=7c2b…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/versions`

**Freeze an immutable årsredovisning version: a draft snapshot, or the version that gets signed.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run`

Builds the årsredovisning from a complete read of the books (refused while an SIE import is unfinished) and stores it as an immutable version with its content hash. action snapshot stores a draft; action finalize requires every signing-stage check to pass, marks the version ready_for_signature, supersedes every earlier ready or signed version and binds the signer roster to it. certificate_signer names who signs the fastställelseintyg. expected_content_hash (from a dry run) makes the call refuse when the content has changed since. Answers 201 with the version. Idempotent. Dry-runnable: the dry run answers the content hash and the validation counts.

**Use when:** The texts, compliance answers and signer roster are done and the document is to be signed (finalize), or a checkpoint of the draft is wanted (snapshot).
**Do not use for:** Filing with Bolagsverket (accounted_file_arsredovisning, approved by the styrelseledamot or VD who signs the fastställelseintyg), recording signatures (PATCH .../signatures/{signatureId}) or reading the document (GET .../arsredovisning/pdf).

**Pitfalls:**
- Statements that do not tie, or (finalize) any signing-stage error, answer 409 ARSREDOVISNING_INCOMPLETE with the validation in details: run accounted_validate_arsredovisning with stage signing first.
- finalize needs a confirmed signer roster (PATCH .../compliance {"signer_roster_confirmed": true}) and at least one signer.
- Content changed since the hash you pass: 409 ARSREDOVISNING_CONTENT_CHANGED; dry-run again and review.
- A new finalize supersedes every earlier ready_for_signature or signed version; signatures recorded on them do not carry over.
- Refused while an SIE import is unfinished: complete or undo it first.
- finalize of unchanged content answers the version out for signature (or signed) again. Content the same as an earlier version that was superseded or replaced answers 409 ARSREDOVISNING_CONTENT_MATCHES_EARLIER_VERSION and locks nothing: the confirmation times are part of the content, so confirm the signer roster again (PATCH .../compliance {"signer_roster_confirmed": true}), then finalize.
- Content the same as a version filed or registered at Bolagsverket answers 409 ARSREDOVISNING_CONTENT_ALREADY_FILED and locks nothing: that version (details.version_number) is the one at Bolagsverket, and no new version is needed.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  action: "snapshot" | "finalize",
  certificate_signer?: {
    first_name: string,
    last_name: string,
    role: "Styrelseledamot" | "Styrelseordförande" | "VD" | "Verkställande direktör"
  },
  expected_content_hash?: string
}
```

Example request:
```json
{
  "action": "finalize",
  "certificate_signer": {
    "first_name": "Anna",
    "last_name": "Andersson",
    "role": "Styrelseledamot"
  }
}
```

Response `200`:
```ts
{
  data: {
    annual_report_version_id: string,
    version_number: number,
    status: "draft" | "ready_for_signature" | "signed" | "filed" | "registered" | "superseded",
    framework: string,
    content_hash: string,
    taxonomy_version: string | null,
    entry_point: string | null,
    finalized_at: string | null,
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
    "annual_report_version_id": "4e7d…",
    "version_number": 2,
    "status": "ready_for_signature",
    "framework": "k2",
    "content_hash": "9f86d081…",
    "taxonomy_version": "2024-09-12",
    "entry_point": "k2-ab-risbs-2024-09-12",
    "finalized_at": "2027-03-02T09:00:00Z",
    "created_at": "2027-03-02T09:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/arsredovisning/versions/{versionId}/signing-request`

**Send a locked årsredovisning version to the board for BankID signing: one link per signer slot.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run`

For a ready_for_signature version. Renders the copy the board signs (no dates or lines to fill in: each date is in the BankID signature), archives it and creates a signing request with one signer per pending slot, mailed when an email is given. Each BankID signature fills its slot (signing_method bankid, the signing time); when the last one lands the version is signed and can be filed. The signer's BankID name must match the slot's name, or the signature is refused (Bolagsverket checks the names). Read progress with GET /signing-requests/{id}. The fastställelseintyg is signed at Bolagsverket after the årsstämma, not here. Dry-runnable.

**Use when:** The årsredovisning is locked and every board member and the VD can sign with Swedish BankID.
**Do not use for:** A board where someone lacks Swedish BankID (sign elsewhere and record each signature with PATCH .../signatures/{signatureId}), or the fastställelseintyg.

**Pitfalls:**
- Every pending slot gets a signer; list them with GET .../signatures. A slot you leave out is still included, without an email.
- ARSREDOVISNING_SIGNING_TRACK_MIXED: a slot already has a signature recorded by hand; this version is signed that way.
- SIGNING_REQUEST_ALREADY_OPEN: the version already waits in another request (details.signing_request_id).
- A name in the roster that differs from the signer's BankID name is refused at signing (SIGNING_NAME_MISMATCH): fix the name and lock a new version.
- Locking a new version cancels this request; signatures already made stay on the old version.
- SIGNING_CAPABILITY_BLOCKED: signing is part of the paid plan and the trial; the company has neither.
- A version that a version locked later replaces answers 409 ARSREDOVISNING_VERSION_REPLACED: send the version in details.replaced_by_version_id.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `versionId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  signers: { signature_id: string, email?: string | null, user_id?: string | null }[],
  message?: string | null,
  expires_in_days?: number | null,
  send_email?: boolean
}
```

Example request:
```json
{
  "signers": [
    {
      "signature_id": "7c1a…",
      "email": "anna@example.se"
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    signing_request_id: string,
    status: "open",
    title: string,
    document_id: string,
    document_sha256: string,
    expires_at: string,
    signers: { signer_id: string, position: number, name: string, email: string | null, annual_report_signature_id: string | null, lock: "none" | "member" | "personnummer", email_sent: boolean, url: string | null }[]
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
    "signing_request_id": "8e1d…",
    "status": "open",
    "title": "Årsredovisning för räkenskapsåret 2026-01-01 till 2026-12-31",
    "document_id": "4f1c…",
    "document_sha256": "9b2e…",
    "expires_at": "2027-03-19T09:00:00.000Z",
    "signers": [
      {
        "signer_id": "2c7b…",
        "position": 1,
        "name": "Anna Svensson",
        "email": "anna@example.se",
        "annual_report_signature_id": "7c1a…",
        "lock": "none",
        "email_sent": true,
        "url": null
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

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/close`

**Close a fiscal period (IRREVERSIBLE per BFL 5 kap 8 §).**
`scope:bookkeeping:write · risk:high · idempotent`

Sets is_closed=true + closed_at on the period. /year-end already locks and closes the period, so this is a recovery path only: it finalizes a year-end that posted its closing entry and locked the period but stopped before the close. Pre-requisites: locked AND closing_entry_id set. Sync. The DB blocks any subsequent JE inserts.

**Use when:** Recovery only: a /year-end that posted its closing entry and locked the period but did not reach the close. In the normal flow /year-end closes the period itself, and a later /close returns 409 PERIOD_ALREADY_CLOSED. Closing freezes the period for BFL 7 kap retention.
**Do not use for:** Locking a period (use /lock). Running the year-end closing entry (use /year-end). UNDOING a close (not supported, irreversible).

**Pitfalls:**
- Idempotency-Key is mandatory.
- IRREVERSIBLE. Once is_closed=true, the period is read-only forever (BFL 5 kap 8 § + 7 kap).
- Pre-conditions: locked + closing_entry_id present. Otherwise 400 PERIOD_NOT_LOCKED or 400 YEAR_END_NOT_RUN; an already closed period returns 409 PERIOD_ALREADY_CLOSED.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: { id: string, handle?: string, is_closed: true, closed_at: string },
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
    "is_closed": true,
    "closed_at": "2026-05-12T14:30:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/close-external`

**Mark a migrated fiscal year as closed in the previous system (klarmarkera).**
`scope:bookkeeping:write · risk:high · idempotent · dry-run · reversible`

Closes and locks an imported historical räkenskapsår whose bokslut was done in the previous bookkeeping software, without a closing entry here, and writes the decision to the audit log. Only for migrated years: the year must have ended, have no closing entry in Accounted, and hold imported verifikat, no verifikat, or balance-sheet-only verifikat with the next year's IB already posted. Unbooked bank transactions in the year block it, as for a lock. Undo with reopen-external. Idempotent. Dry-runnable.

**Use when:** After an SIE migration, the earlier years show as pending bokslut although their bokslut was done in the old system.
**Do not use for:** Closing a year bookkept in Accounted: run the year-end (POST /fiscal-periods/{id}/year-end), which transfers the result and carries the balances forward.

**Pitfalls:**
- A year bookkept here with result accounts answers 409 FISCAL_PERIOD_CLOSE_EXTERNAL_NATIVE_BOOKKEEPING: run the year-end instead.
- A running year answers 409 FISCAL_PERIOD_CLOSE_EXTERNAL_NOT_ENDED.
- Unbooked bank transactions answer 400 PERIOD_HAS_UNBOOKED_TRANSACTIONS with the count in details.reason.
- A year that an SIE import, or its undo, still holds answers 409 PERIOD_HAS_UNFINISHED_SIE_IMPORT: resume or undo the import first.
- A year whose underlag (receipts and invoices) are still being fetched from the previous system answers 409 PERIOD_UNDERLAG_FETCH_UNFINISHED: a closed year takes no more of them. The fetch goes on by itself; retry when it is done, on /api/v1 with a new Idempotency-Key (this refusal is stored under the old one).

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
    id: string,
    handle?: string,
    name: string,
    period_start: string,
    period_end: string,
    is_closed: boolean,
    closed_at: string | null,
    closed_externally: boolean,
    locked_at: string | null,
    previous_period_id: string | null,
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
    "id": "a8f1…",
    "name": "Räkenskapsår 2024",
    "period_start": "2024-01-01",
    "period_end": "2024-12-31",
    "is_closed": true,
    "closed_at": "2026-09-25T09:00:00Z",
    "closed_externally": true,
    "locked_at": "2026-09-25T09:00:00Z",
    "previous_period_id": "5c2e…",
    "created_at": "2026-12-01T09:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/currency-revaluation`

**Run FX revaluation for the fiscal period.**
`scope:bookkeeping:write · risk:high · idempotent · reversible`

Re-rates open foreign-currency AR (1510) and AP (2440) at the closing date's Riksbanken rate and posts the SEK delta to 3960 (valutakursvinst) / 7960 (valutakursförlust), and the kronor of each foreign-currency bank account that is reconciled through that date (its 19xx account) against 8331 / 8336. An account that is not reconciled is left out. Returns 202 with operation_id. Idempotent per-period: the engine throws if a revaluation has already been posted for the same fiscal_period_id.

**Use when:** When you want the FX-only entry without the full closing, for books with open foreign-currency receivables or payables. /year-end runs this internally, so it is no step before the close.
**Do not use for:** Re-running on the same period (CURRENCY_REVALUATION_ALREADY_EXISTS). Revaluing a closed period (the trigger blocks JE writes to closed periods).

**Pitfalls:**
- Idempotency-Key is mandatory.
- Engine returns null if no open foreign-currency items exist: the operation succeeds with result.revaluation_entry_id=null.
- as_of_date defaults to period_end if omitted.
- as_of_date must be over (Swedish date): on the day itself or before it the operation fails with FX_REVALUATION_DAY_NOT_OVER and posts nothing, since payments and invoices can still change what is revalued. error.details.first_day is the first day it can be run, with a new Idempotency-Key.
- For period_end, leave it to /year-end: the close revalues by itself, and it stops while the year has a revaluation of its own posted, until that is reversed.
- The operation fails with FX_CLOSING_RATE_UNAVAILABLE and posts nothing while the closing date's rate cannot be read from Riksbanken (error.details.missingRates names each currency and date): run it again, with a new Idempotency-Key, once it has. A weekend or a holiday takes the rate of the last Swedish bank day before it, and 31 December is never a bank day.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Request body:
```ts
{ as_of_date?: string }
```

Example request:
```json
{
  "as_of_date": "2026-12-31"
}
```

Response `200`:
```ts
{
  data: {
    operation_id: string,
    type: "fiscal_periods.currency_revaluation",
    status: "queued" | "running" | "succeeded" | "failed",
    poll_url: string,
    webhook_event: "operation.completed"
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
    "operation_id": "0e9c…",
    "type": "fiscal_periods.currency_revaluation",
    "status": "queued",
    "poll_url": "/api/v1/operations/0e9c…",
    "webhook_event": "operation.completed"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PUT /api/v1/companies/{companyId}/fiscal-periods/{id}/deferred-tax`

**Save the uppskjuten skatt inputs of a K3 year: whether the tax loss carried forward is recognised and why, and differences entered by hand.**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

K3 kapitel 29. The register computes the buildings' differences itself (their tax plan against the carrying amount); this saves what it cannot know: the 29.29 judgement that a tax loss carried forward will be used (recognised only with the reason written down), and temporary differences entered by hand (an item whose carrying amount and tax value differ, e.g. a provision deductible when paid). Untaxed reserves stay gross (29.37) and are never entered. The deferred tax is posted with the year-end dispositions (uppskjuten_skatt_kap29). K3 years only. Dry-runnable.

**Use when:** Before posting the year-end dispositions of a K3 year with a tax loss or a temporary difference the register does not compute.
**Do not use for:** K2 years (no deferred tax) or obeskattade reserver.

**Pitfalls:**
- loss_recognised needs loss_reason (29.29): 400 VALIDATION_ERROR.
- K2 years answer 422 DEFERRED_TAX_NOT_APPLICABLE; a locked or closed year 409 PERIOD_LOCKED.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  loss_recognised: boolean,
  loss_reason?: string | null,
  manual_items: { label: string, nature: "asset" | "liability", carrying_amount: number, tax_value: number }[]
}
```

Example request:
```json
{
  "loss_recognised": true,
  "loss_reason": "Avtal ger vinst 2027.",
  "manual_items": []
}
```

Response `200`:
```ts
{
  data: {
    fiscal_period_id: string,
    loss_recognised: boolean,
    loss_reason: string | null,
    manual_items: { label: string, nature: string, carrying_amount: number, tax_value: number }[]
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
    "fiscal_period_id": "0c1e…",
    "loss_recognised": true,
    "loss_reason": "Avtal ger vinst 2027.",
    "manual_items": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/lock`

**Lock a fiscal period (no new entries can be posted into it).**
`scope:bookkeeping:write · risk:high · idempotent · reversible`

Sets locked_at on the period. Refuses if uncategorised business transactions remain in the period: they must be bokfört first. The DB trigger blocks JE inserts into locked periods. /year-end locks and closes a fiscal year itself, so this is for interim locks. Sync.

**Use when:** Freezing a finished period you are NOT year-end closing (an interim month or quarter). Do not lock a fiscal year before /year-end: year-end posts its closing entry into the open period, then locks and closes it itself, and refuses a locked one.
**Do not use for:** Locking an already-closed period (no-op). Bypassing the uncategorised-transactions guard: categorise or mark-private first.

**Pitfalls:**
- Idempotency-Key is mandatory.
- A period with uncategorised business transactions cannot be locked: 400 PERIOD_HAS_UNBOOKED_TRANSACTIONS, the message names the count.
- An already locked period returns 409 PERIOD_LOCK_ALREADY_LOCKED; a closed one 409 PERIOD_ALREADY_CLOSED.
- A year that an SIE import, or its undo, still holds returns 409 PERIOD_HAS_UNFINISHED_SIE_IMPORT: resume it (POST /imports/sie/{id}/resume) or undo it (POST /imports/sie/{id}/undo) first, then lock.
- A year whose underlag (receipts and invoices) are still being fetched from the previous system returns 409 PERIOD_UNDERLAG_FETCH_UNFINISHED: a locked year takes no more of them. The fetch goes on by itself; retry when it is done, with a new Idempotency-Key (this refusal is stored under the old one).
- Locking is reversible until /close: POST /fiscal-periods/{id}/unlock lifts it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: { id: string, handle?: string, locked_at: string, is_closed: boolean },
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
    "locked_at": "2026-05-12T14:00:00Z",
    "is_closed": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/opening-balances`

**Generate opening-balance verifikation for the next fiscal period.**
`scope:bookkeeping:write · risk:high · idempotent · reversible`

Reads the closed period's trial balance, filters to BAS class 1-2 accounts with non-zero closing balance, and posts an opening verifikation (status=posted) onto the next_period_id. Sync. The path id is the CLOSED period; body.next_period_id is the target.

**Use when:** Rarely: /year-end already generates the next year's IB. Use this only to carry a closed period's UB into a next year that has no IB yet (e.g. a year closed outside the year-end flow).
**Do not use for:** Typing opening balances by hand (POST /fiscal-periods/{id}/opening-balances/manual) or correcting an IB (POST /fiscal-periods/{id}/opening-balances/correct). Re-running on the same target period (refused with 409 CONFLICT, details.reason opening_balance_already_posted).

**Pitfalls:**
- Idempotency-Key is mandatory.
- next_period_id must reference the SAME company and must NOT already have an IB: the period's linked IB or any posted source_type=opening_balance verifikat. Otherwise 409 CONFLICT with details.reason opening_balance_already_posted and details.existing_entry_id; nothing is posted. A reversed (stornoed) IB does not count.
- Only class 1 (assets) and 2 (equity/liabilities) flow into the IB; class 3-8 net to zero through 8999 Årets resultat in the closing entry.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Request body:
```ts
{ next_period_id: string }
```

Example request:
```json
{
  "next_period_id": "7b3a…"
}
```

Response `200`:
```ts
{
  data: { opening_entry_id: string, voucher_series: string, voucher_number: number, next_period_id: string },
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
    "opening_entry_id": "4d2a…",
    "voucher_series": "A",
    "voucher_number": 1,
    "next_period_id": "7b3a…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/opening-balances/correct`

**Correct a year's ingående balanser by storno: the full corrected IB replaces the old one.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run`

Books the corrected IB verifikat from the lines given (the complete IB, not a difference), stornoes the old IB verifikat and relinks the year to the new one (BFL 5 kap 5 §: nothing posted is edited). The new verifikat's text references the one it corrects. With cascade=true the per-account change is also carried into every later year's IB; years that are closed, locked, behind the lock date or have a bokslut are skipped and reported. Only for an open, unlocked year with an IB and no bokslut. Idempotent. Dry-runnable: the dry run previews the new verifikat and the per-account change and writes nothing.

**Use when:** The IB booked for a year was wrong (a typo, a balance the previous system corrected later).
**Do not use for:** A year without an IB (POST /fiscal-periods/{id}/opening-balances/manual), a single wrong line in an open year (POST /journal-entries/{id}/strike-lines on the IB verifikat corrects inside the same verifikat), or a year that is locked, closed or has a bokslut (unwind those first).

**Pitfalls:**
- Send the COMPLETE corrected IB: accounts left out end at zero.
- A year without an IB answers 409 OB_CORRECT_NO_EXISTING; one with a posted bokslut 409 OB_CORRECT_YEAR_END_EXISTS.
- A company lock date on or after the year's start answers 409 OB_COMPANY_LOCK_DATE.
- If the storno or relink fails the new IB is stornoed again and 500 OB_CORRECT_FAILED names both entry ids: the year keeps its old IB.
- cascade is best effort per later year: read cascade.skipped in the response and correct those years by hand.
- Owner or admin only: a member key gets 403 FORBIDDEN before anything is booked.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  lines: { account_number: string, debit_amount?: number, credit_amount?: number, amount?: number }[],
  cascade?: boolean
}
```

Example request:
```json
{
  "lines": [
    {
      "account_number": "1930",
      "amount": 84250.5
    },
    {
      "account_number": "1510",
      "debit_amount": 12500,
      "credit_amount": 0
    },
    {
      "account_number": "2440",
      "amount": -9800
    },
    {
      "account_number": "2081",
      "amount": -25000
    },
    {
      "account_number": "2099",
      "amount": -61950.5
    }
  ],
  "cascade": true
}
```

Response `200`:
```ts
{
  data: {
    journal_entry_id: string,
    voucher_series: string | null,
    voucher_number: number | null,
    reversed_entry_id: string,
    fiscal_period_id: string,
    lines_created: number,
    total_debit: number,
    total_credit: number,
    cascade?: { corrected: { fiscal_period_id: string, period_name: string | null, journal_entry_id: string, reversed_entry_id: string | null }[], skipped: { fiscal_period_id: string, period_name: string | null, reason: string }[], failed?: boolean }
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
    "journal_entry_id": "8c1e…",
    "voucher_series": "A",
    "voucher_number": 42,
    "reversed_entry_id": "4d2a…",
    "fiscal_period_id": "7b3a…",
    "lines_created": 5,
    "total_debit": 96750.5,
    "total_credit": 96750.5,
    "cascade": {
      "corrected": [],
      "skipped": []
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/opening-balances/manual`

**Book a fiscal year's ingående balanser (IB) from explicit lines, for a company new to Accounted.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run`

Posts the IB verifikat (source_type opening_balance, series A, dated the year's first day) through the bookkeeping engine and links it to the year, as the dashboard's opening balance import does. Lines are balance sheet accounts only (class 1-2), zero rows dropped, at least two left, debit equal to credit. BAS accounts missing from the chart are activated. Refused when the year already has an IB, is closed or locked, or starts on or before the company lock date. Idempotent. Dry-runnable: the dry run previews the verifikat and writes nothing.

**Use when:** The company moved from another system without an SIE file and its first year in Accounted needs the balances from the previous system's balansräkning.
**Do not use for:** Carrying the IB forward from a year closed in Accounted (POST /fiscal-periods/{id}/opening-balances, or the year-end which does it), an SIE migration (POST /imports/sie brings its own IB), or changing an IB already booked (POST /fiscal-periods/{id}/opening-balances/correct).

**Pitfalls:**
- A year that already has an IB answers 409 OB_PERIOD_ALREADY_HAS_BALANCES with details.existingEntryId: correct it instead.
- Class 3-8 accounts answer 400 OB_PNL_ACCOUNT, class 0 and 9 400 OB_NON_BALANCE_SHEET_ACCOUNT: an IB holds balance sheet accounts only, earlier years' results sit in equity (20xx).
- Debit and credit must match to the öre: 400 OB_UNBALANCED with details.diff.
- A company lock date on or after the year's start answers 409 OB_SET_COMPANY_LOCK_DATE; a closed or locked year 400 OB_PERIOD_CLOSED or OB_PERIOD_LOCKED.
- The IB is a posted verifikat: it is never edited or deleted, only corrected by storno through /opening-balances/correct.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  lines: { account_number: string, debit_amount?: number, credit_amount?: number, amount?: number }[]
}
```

Example request:
```json
{
  "lines": [
    {
      "account_number": "1930",
      "amount": 84250.5
    },
    {
      "account_number": "1510",
      "debit_amount": 12500,
      "credit_amount": 0
    },
    {
      "account_number": "2440",
      "amount": -9800
    },
    {
      "account_number": "2081",
      "amount": -25000
    },
    {
      "account_number": "2099",
      "amount": -61950.5
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    journal_entry_id: string,
    voucher_series: string | null,
    voucher_number: number | null,
    fiscal_period_id: string,
    entry_date: string,
    lines_created: number,
    total_debit: number,
    total_credit: number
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
    "journal_entry_id": "4d2a…",
    "voucher_series": "A",
    "voucher_number": 1,
    "fiscal_period_id": "7b3a…",
    "entry_date": "2026-01-01",
    "lines_created": 5,
    "total_debit": 96750.5,
    "total_credit": 96750.5
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/fiscal-periods/{id}/opening-balances/split-per-project`

**Preview splitting a year's ingående balanser per project from the previous year's tagged closing balances.**
`scope:reports:read · risk:low · idempotent`

For the year's IB verifikat, computes the per-project split of each balance sheet account from the previous fiscal year's closing balances per object of the dimensions that carry across years (registry resets_annually = false: projekt, dimension 6). Each such account becomes one line per project plus one untagged remainder (the current IB minus the projects, any sign); the account total never changes. Accounts without a project balance last year, and the VAT accounts (26xx), stay untouched. Answers current and proposed lines per account, which accounts change, unresolved project codes, and blocked (code and Swedish message) when the year is closed, locked, behind the lock date or has a bokslut. Read-only.

**Use when:** A project-filtered ledger opens at zero for a year whose IB was booked before project balances were carried (an IB imported or closed earlier), and the user asks how project balances carry into the new year.
**Do not use for:** Changing amounts in the IB (POST /fiscal-periods/{id}/opening-balances/correct) or a year closed after project balances were carried: the year-end already splits the IB per project.

**Pitfalls:**
- The basis is the previous year in Accounted as it stands: if that year is still open (source_period_closed false), later bookings there change the split.
- A previous year whose own IB was untagged only carries the projects' movements of that year.
- An account whose IB already carries a different project split (an IB imported with SIE #OIB, or split by hand) is skipped with skip_reason existing_split, never overwritten.
- unresolved_dimensions lists codes missing from the registry: the apply refuses until they exist.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    fiscal_period_id: string,
    fiscal_period_name: string | null,
    journal_entry_id: string | null,
    voucher: string | null,
    source: "previous_year",
    source_fiscal_period_id: string | null,
    source_fiscal_period_name: string | null,
    source_period_closed: boolean | null,
    accumulating_dimensions: string[],
    method: "inline_rattelse",
    accounts_to_change: number,
    accounts_unchanged: number,
    accounts_skipped: number,
    changed_amount_sek: number,
    can_apply: boolean,
    blocked: { code: string, message_sv: string, message_en: string, details?: Record<string, unknown> } | null,
    unresolved_dimensions: { sie_dim_no: string, code: string, reason: "unknown_dimension" | "resetting_dimension" | "unknown_value", accounts: string[] }[],
    dimension_values: { sie_dim_no: string, code: string, name: string, is_active: boolean }[],
    accounts: { account_number: string, account_name: string | null, total: number, status: "change" | "unchanged" | "skipped", skip_reason: "existing_split" | "foreign_currency" | "line_document" | null, current_lines: { debit_amount: number, credit_amount: number, amount: number, dimensions: Record<string, string>, line_description: string | null, journal_entry_line_id: string }[], proposed_lines: { debit_amount: number, credit_amount: number, amount: number, dimensions: Record<string, string>, line_description: string | null }[] }[],
    fingerprint: string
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
    "fiscal_period_id": "7b3a…",
    "fiscal_period_name": "2026",
    "journal_entry_id": "4d2a…",
    "voucher": "A1",
    "source": "previous_year",
    "source_fiscal_period_id": "5e91…",
    "source_fiscal_period_name": "2025",
    "source_period_closed": true,
    "accumulating_dimensions": [
      "6"
    ],
    "method": "inline_rattelse",
    "accounts_to_change": 1,
    "accounts_unchanged": 0,
    "accounts_skipped": 0,
    "changed_amount_sek": 1800,
    "can_apply": true,
    "blocked": null,
    "unresolved_dimensions": [],
    "dimension_values": [
      {
        "sie_dim_no": "6",
        "code": "P1",
        "name": "Kv. Eken",
        "is_active": true
      }
    ],
    "accounts": [
      {
        "account_number": "1470",
        "account_name": "Pågående arbeten",
        "total": 1800,
        "status": "change",
        "skip_reason": null,
        "current_lines": [
          {
            "journal_entry_line_id": "9c0f…",
            "debit_amount": 1800,
            "credit_amount": 0,
            "amount": 1800,
            "dimensions": {},
            "line_description": "IB 1470"
          }
        ],
        "proposed_lines": [
          {
            "debit_amount": 1300,
            "credit_amount": 0,
            "amount": 1300,
            "dimensions": {
              "6": "P1"
            },
            "line_description": "Ingående balans: Pågående arbeten"
          },
          {
            "debit_amount": 500,
            "credit_amount": 0,
            "amount": 500,
            "dimensions": {},
            "line_description": "Ingående balans: Pågående arbeten"
          }
        ]
      }
    ],
    "fingerprint": "3f9a…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/opening-balances/split-per-project`

**Split a year's ingående balanser per project, inside the same IB verifikat (inline rättelse).**
`scope:bookkeeping:write · risk:high · idempotent · dry-run`

Applies the split GET /fiscal-periods/{id}/opening-balances/split-per-project previews: for each changing account the IB verifikat's lines are struck and replaced by one line per project plus an untagged remainder, inside the same verifikat through the inline rättelse (BFL 5 kap 5 §; the struck lines are kept in the rättelse log with who and when). Account totals never change. Every project code is checked against the dimension registry first; archived projects are kept. Only for an open, unlocked year after the lock date and without a bokslut; there is no storno fallback, because a storno-corrected IB carries no project tags. A split already in place answers applied=false and writes nothing. Idempotent. Dry-runnable: the dry run answers the preview.

**Use when:** The user wants project balances carried into a year whose IB was booked as one line per account, after reviewing the preview.
**Do not use for:** Changing IB amounts (POST /fiscal-periods/{id}/opening-balances/correct), or a locked or closed year: open it first.

**Pitfalls:**
- Pass expected_fingerprint from the preview: if the IB or the previous year changed since, 409 OB_SPLIT_PROPOSAL_CHANGED instead of a different split.
- A closed year answers 409 OB_SPLIT_PERIOD_CLOSED, a locked one 409 OB_SPLIT_PERIOD_LOCKED, a lock date covering the IB 409 OB_COMPANY_LOCK_DATE, a posted bokslut 409 OB_CORRECT_YEAR_END_EXISTS.
- Project codes missing from the registry answer 409 OB_SPLIT_DIMENSION_UNRESOLVED with details.unresolved.
- An account with a foreign-currency IB line or a line-level underlag link, or whose IB already carries a different project split, is skipped (accounts_skipped), never forced.
- With nothing to change the apply answers 200 applied=false, but a dry run (and MCP staging) answers 409 OB_SPLIT_NOTHING_TO_DO: there is nothing to approve.
- Over 100 new lines run as several inline rättelser. A failure after one committed answers the error with details.accounts_changed and details.rattelse_log_ids; the books stay consistent and a rerun continues from there.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ expected_fingerprint?: string }
```

Example request:
```json
{
  "expected_fingerprint": "3f9a…"
}
```

Response `200`:
```ts
{
  data: {
    fiscal_period_id: string,
    journal_entry_id: string,
    applied: boolean,
    accounts_changed: string[],
    accounts_skipped: { account_number: string, reason: "existing_split" | "foreign_currency" | "line_document" }[],
    lines_struck: number,
    lines_added: number,
    rattelse_log_ids: string[],
    fingerprint: string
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
    "fiscal_period_id": "7b3a…",
    "journal_entry_id": "4d2a…",
    "applied": true,
    "accounts_changed": [
      "1470"
    ],
    "accounts_skipped": [],
    "lines_struck": 1,
    "lines_added": 2,
    "rattelse_log_ids": [
      "b7d2…"
    ],
    "fingerprint": "3f9a…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/reopen-external`

**Undo klarmarkera: reopen a year marked closed in the previous system.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run · reversible`

Reopens and unlocks a räkenskapsår that close-external closed, and writes the decision to the audit log. Only while that close is still the klarmarkera one: a year closed by a year-end run in Accounted is never reopened. Typical need: the prior-year SIE file was wrong and must be replaced. Idempotent. Dry-runnable.

**Use when:** A year was marked closed in the previous system by mistake, or its imported contents must be replaced.
**Do not use for:** Reopening a year closed by a year-end here (not possible), or unlocking a locked year (POST /fiscal-periods/{id}/unlock).

**Pitfalls:**
- An open year answers 409 PERIOD_REOPEN_NOT_CLOSED.
- A year closed by a year-end run here answers 409 PERIOD_REOPEN_NOT_EXTERNAL.
- The lock is cleared too: lock or klarmarkera the year again once the correction is done.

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
    id: string,
    handle?: string,
    name: string,
    period_start: string,
    period_end: string,
    is_closed: boolean,
    closed_at: string | null,
    closed_externally: boolean,
    locked_at: string | null,
    previous_period_id: string | null,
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
    "id": "a8f1…",
    "name": "Räkenskapsår 2024",
    "period_start": "2024-01-01",
    "period_end": "2024-12-31",
    "is_closed": false,
    "closed_at": null,
    "closed_externally": false,
    "locked_at": null,
    "previous_period_id": "5c2e…",
    "created_at": "2026-12-01T09:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/unlock`

**Unlock a locked (not closed) fiscal year.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run · reversible`

Clears locked_at so the year accepts postings again, and writes the unlock to the audit log (BFNAR 2013:2 behandlingshistorik). A closed year is never unlocked: past a close, corrections go into an open year as storno. Re-lock with POST /fiscal-periods/{id}/lock after the correction. Idempotent. Dry-runnable.

**Use when:** The user asked to correct something in a locked year, or a year-end must run on a year that was locked beforehand.
**Do not use for:** Getting a booking past a lock without the user asking for that correction, or reopening a closed year (a year marked closed in a previous system: POST /fiscal-periods/{id}/reopen-external).

**Pitfalls:**
- A closed year answers 409 PERIOD_UNLOCK_CLOSED; an unlocked one 409 PERIOD_UNLOCK_NOT_LOCKED.
- The company-wide lock date (bookkeeping_locked_through) is a separate lock this does not touch.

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
    id: string,
    handle?: string,
    name: string,
    period_start: string,
    period_end: string,
    is_closed: boolean,
    closed_at: string | null,
    closed_externally: boolean,
    locked_at: string | null,
    previous_period_id: string | null,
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
    "id": "a8f1…",
    "name": "Räkenskapsår 2027",
    "period_start": "2027-01-01",
    "period_end": "2027-12-31",
    "is_closed": false,
    "closed_at": null,
    "closed_externally": false,
    "locked_at": null,
    "previous_period_id": "5c2e…",
    "created_at": "2026-12-01T09:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/fiscal-periods/{id}/year-end`

**Execute year-end closing (currency revaluation + closing entry).**
`scope:bookkeeping:write · risk:high · idempotent`

Async-operation endpoint. Runs the year-end closing flow: currency revaluation (FX gains/losses to 3960/7960), then posts the closing entry that books årets resultat on 8999 against the equity account (2099 for AB, the relevant eget-kapital account in the 2010-2019 range for enskild firma: the engine resolves which based on company.entity_type); the result accounts keep their balances. It then locks and closes the period and posts the next year's opening balances itself. Returns 202 with operation_id: poll GET /api/v1/operations/{id}; the period.year_closed webhook fires when the closing completes.

**Use when:** The period has ended and GET /compliance/check?type=year_end_readiness passes. Run it on an UNLOCKED period: it posts the closing entry, then locks and closes the period and generates the next year's IB itself, so there is no separate /lock, /close or /opening-balances step.
**Do not use for:** Re-running year-end (per-period idempotent: fails if closing_entry_id is already set). Locking or closing the period first (/close is only a recovery path for a year-end that stopped after its closing entry).

**Pitfalls:**
- Idempotency-Key is mandatory.
- Period must pass year_end_readiness checks (no drafts, no unexplained voucher gaps, trial balance balanced). The engine re-validates and aborts if not.
- A locked period fails the operation (YEAR_END_FAILED, the message names the lock): unlock it with POST /fiscal-periods/{id}/unlock and run year-end on the open period. Do not call /lock first.
- Closing entry is itself a verifikation (posted): the period must NOT already be closed.
- A company lock date (bookkeeping_locked_through) on or after the period's last day stops the year-end before anything is posted; year_end_readiness reports it. The automatic lock (auto_lock_period_days) puts the date there that many days after the year ends. Move it back with PATCH /settings/bookkeeping-lock first, with auto_lock_period_days: null while the closing is done: the automatic lock can move the date forward again the next night.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    operation_id: string,
    type: "fiscal_periods.year_end",
    status: "queued" | "running" | "succeeded" | "failed",
    poll_url: string,
    webhook_event: "operation.completed"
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
    "operation_id": "0e9c…",
    "type": "fiscal_periods.year_end",
    "status": "queued",
    "poll_url": "/api/v1/operations/0e9c…",
    "webhook_event": "operation.completed"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/group-links`

**List the company's group structure: its parent, subsidiaries and associates with ownership and votes over time.**
`scope:companies:read · risk:low · idempotent`

applies is false for a legal form that prepares no årsredovisning (an enskild firma). The parent link that holds on the balance date prefills the koncernförhållanden note.

**Use when:** You need the parent company for the årsredovisning, or which companies the company owns.
**Do not use for:** Consolidated accounts (koncernredovisning is not prepared here).

**Pitfalls:**
- COMMITMENTS_UNAVAILABLE: Avtal och åtaganden is switched on company by company and is not on for this company (GET /capabilities says so under the year-end module); support switches it on, and a self-hosted instance lists the company in BOLAGET_COMPANY_IDS.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    group_links: { group_link_id: string, relation: "parent" | "subsidiary" | "associate", counterparty_name: string, counterparty_org_number: string | null, counterparty_registered_office: string | null, party_id: string | null, ownership_percent: number | null, voting_percent: number | null, valid_from: string | null, valid_to: string | null, bas_account: string | null, linked_company_id: string | null, notes: string | null }[],
    applies: boolean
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
    "group_links": [
      {
        "group_link_id": "3a77…",
        "relation": "parent",
        "counterparty_name": "Ägarbolaget AB",
        "counterparty_org_number": "559000-0000",
        "counterparty_registered_office": "Stockholm",
        "party_id": null,
        "ownership_percent": 100,
        "voting_percent": 100,
        "valid_from": "2024-01-01",
        "valid_to": null,
        "bas_account": null,
        "linked_company_id": null,
        "notes": null
      }
    ],
    "applies": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/group-links`

**Register a parent, subsidiary or associate of the company.**
`scope:companies:write · risk:low · idempotent · dry-run`

counterparty_registered_office (säte) and counterparty_org_number go into the koncernförhållanden note for a parent. linked_company_id names the same company in Accounted when it is in the caller's team. Dry-runnable.

**Use when:** The company is owned by another company, or owns shares in one.
**Do not use for:** Individual shareholders (the aktiebok) or an enskild firma (no group structure).

**Pitfalls:**
- COMMITMENTS_UNAVAILABLE: Avtal och åtaganden is switched on company by company and is not on for this company (GET /capabilities says so under the year-end module); support switches it on, and a self-hosted instance lists the company in BOLAGET_COMPANY_IDS.
- GROUP_LINKS_NOT_FOR_LEGAL_FORM: only companies that prepare an årsredovisning have a group structure here.
- GROUP_LINK_COMPANY_NOT_IN_TEAM: linked_company_id must be another company in the same team.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  relation: "parent" | "subsidiary" | "associate",
  counterparty_name: string,
  counterparty_org_number?: string | null,
  counterparty_registered_office?: string | null,
  party_id?: string | null,
  ownership_percent?: number | null,
  voting_percent?: number | null,
  valid_from?: string | null,
  valid_to?: string | null,
  bas_account?: string | null,
  linked_company_id?: string | null,
  notes?: string | null
}
```

Example request:
```json
{
  "relation": "parent",
  "counterparty_name": "Ägarbolaget AB",
  "counterparty_org_number": "559000-0000",
  "counterparty_registered_office": "Stockholm",
  "ownership_percent": 100,
  "voting_percent": 100,
  "valid_from": "2024-01-01"
}
```

Response `200`:
```ts
{
  data: {
    group_link_id: string,
    relation: "parent" | "subsidiary" | "associate",
    counterparty_name: string,
    counterparty_org_number: string | null,
    counterparty_registered_office: string | null,
    party_id: string | null,
    ownership_percent: number | null,
    voting_percent: number | null,
    valid_from: string | null,
    valid_to: string | null,
    bas_account: string | null,
    linked_company_id: string | null,
    notes: string | null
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
    "group_link_id": "3a77…",
    "relation": "parent",
    "counterparty_name": "Ägarbolaget AB",
    "counterparty_org_number": "559000-0000",
    "counterparty_registered_office": "Stockholm",
    "party_id": null,
    "ownership_percent": 100,
    "voting_percent": 100,
    "valid_from": "2024-01-01",
    "valid_to": null,
    "bas_account": null,
    "linked_company_id": null,
    "notes": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/group-links/{id}`

**Change a group link, or end it with valid_to.**
`scope:companies:write · risk:low · idempotent · dry-run · reversible`

Send only the fields that change; null clears one. Dry-runnable.

**Use when:** Ownership changed, the parent sold the company, a subsidiary was wound up.
**Do not use for:** Removing history: an ended relation keeps its row with valid_to.

**Pitfalls:**
- COMMITMENTS_UNAVAILABLE: Avtal och åtaganden is switched on company by company and is not on for this company (GET /capabilities says so under the year-end module); support switches it on, and a self-hosted instance lists the company in BOLAGET_COMPANY_IDS.
- GROUP_LINK_NOT_FOUND
- GROUP_LINKS_NOT_FOR_LEGAL_FORM

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  relation?: "parent" | "subsidiary" | "associate",
  counterparty_name?: string,
  counterparty_org_number?: string | null,
  counterparty_registered_office?: string | null,
  party_id?: string | null,
  ownership_percent?: number | null,
  voting_percent?: number | null,
  valid_from?: string | null,
  valid_to?: string | null,
  bas_account?: string | null,
  linked_company_id?: string | null,
  notes?: string | null
}
```

Example request:
```json
{
  "ownership_percent": 60
}
```

Response `200`:
```ts
{
  data: {
    group_link_id: string,
    relation: "parent" | "subsidiary" | "associate",
    counterparty_name: string,
    counterparty_org_number: string | null,
    counterparty_registered_office: string | null,
    party_id: string | null,
    ownership_percent: number | null,
    voting_percent: number | null,
    valid_from: string | null,
    valid_to: string | null,
    bas_account: string | null,
    linked_company_id: string | null,
    notes: string | null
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
    "group_link_id": "3a77…",
    "relation": "parent",
    "counterparty_name": "Ägarbolaget AB",
    "counterparty_org_number": "559000-0000",
    "counterparty_registered_office": "Stockholm",
    "party_id": null,
    "ownership_percent": 60,
    "voting_percent": 100,
    "valid_from": "2024-01-01",
    "valid_to": null,
    "bas_account": null,
    "linked_company_id": null,
    "notes": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/k3-transition`

**Read the company's transition to K3 (kap. 35): the first K3 year, the relief chosen, the note facts, and the assets the 35.18 split concerns.**
`scope:reports:read · risk:low · idempotent · reversible`

transition is null until it is started. committed is true once the transition voucher is posted (or the transition was committed with nothing to book); a storno of the voucher opens it again. assets lists the tangible assets from before the transition date with their carrying amount at the transition and their split status (plain, split, components, later_depreciation_posted). With fiscal_period_id, year answers that year's framework.

**Use when:** Before the first K3 year-end after K2, or to check whether the transition is done before the årsredovisning.
**Do not use for:** The K2/K3 choice itself (company settings) or the årsredovisning's notes.

**Pitfalls:**
- Only the mindre företag route is supported: the transition date is the first day of the first K3 year and comparatives are not restated.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `fiscal_period_id` | query | `string` | no | A fiscal year whose framework to answer as year. |

Response `200`:
```ts
{
  data: {
    transition: { k3_transition_id: string, fiscal_period_id: string, deferred_tax_relief: boolean, relief_rules: string[], changed_principles: string, journal_entry_id: string | null, opening_deferred_tax: number, committed_at: string | null } | null,
    committed: boolean,
    transition_date: string | null,
    year: { fiscal_period_id: string, framework: "k2" | "k3", framework_source: string, framework_confirmed: boolean, open: boolean } | null,
    assets: { asset_id: string, name: string, status: string, cost: number, accumulated: number, carrying_amount: number, months_used: number }[]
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
    "transition": null,
    "committed": false,
    "transition_date": null,
    "year": null,
    "assets": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/k3-transition`

**Start the transition to K3 on the first K3 fiscal year (an open year reported under K3).**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

K3 kapitel 35, once per company (35.1). The transition date is the first day of that year (35.7 andra stycket: a mindre företag that does not restate its comparatives). Nothing is booked: the component split (assets.transition-split.set), the relief choice and note facts (k3-transition.update) and the commit (k3-transition.commit) follow. Dry-runnable.

**Use when:** A company that prepared its earlier årsredovisningar under K2 closes its first K3 year.
**Do not use for:** A new company whose first year is K3 (no earlier financial report: nothing to transition).

**Pitfalls:**
- The year must be open and reported under K3: 409 K3_TRANSITION_BLOCKED (not_k3, period_locked, already_started).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ fiscal_period_id: string }
```

Example request:
```json
{
  "fiscal_period_id": "0c1e…"
}
```

Response `200`:
```ts
{
  data: {
    transition: { k3_transition_id: string, fiscal_period_id: string, deferred_tax_relief: boolean, relief_rules: string[], changed_principles: string, journal_entry_id: string | null, opening_deferred_tax: number, committed_at: string | null } | null,
    committed: boolean,
    transition_date: string | null,
    year: { fiscal_period_id: string, framework: "k2" | "k3", framework_source: string, framework_confirmed: boolean, open: boolean } | null,
    assets: { asset_id: string, name: string, status: string, cost: number, accumulated: number, carrying_amount: number, months_used: number }[]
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
    "transition": {
      "k3_transition_id": "9f3b…"
    },
    "committed": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/k3-transition`

**Set the transition's 35.27 relief and the facts its notes state: the relief rules applied (35.31) and the principles changed (35.33).**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

deferred_tax_relief true: no deferred tax in the opening balance (35.27, only when the information cannot be produced without unreasonable cost); it is fixed once the transition is committed. relief_rules are the other relief rules applied (35.21-35.26, 35.28, 35.29, 35.34); changed_principles describes the accounting principles changed at the transition. The notes stay editable after the commit. Dry-runnable.

**Use when:** While preparing the first K3 year, before the commit and the årsredovisning.
**Do not use for:** Booking anything (k3-transition.commit).

**Pitfalls:**
- The relief cannot change once the transition is committed: reverse the voucher first.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  deferred_tax_relief?: boolean,
  relief_rules?: ("35.21" | "35.22" | "35.23" | "35.24" | "35.25" | "35.26" | "35.28" | "35.29" | "35.34")[],
  changed_principles?: string
}
```

Example request:
```json
{
  "deferred_tax_relief": false,
  "relief_rules": [
    "35.22"
  ],
  "changed_principles": "Byggnader skrivs av per komponent (K3 17.4)."
}
```

Response `200`:
```ts
{
  data: {
    transition: { k3_transition_id: string, fiscal_period_id: string, deferred_tax_relief: boolean, relief_rules: string[], changed_principles: string, journal_entry_id: string | null, opening_deferred_tax: number, committed_at: string | null } | null,
    committed: boolean,
    transition_date: string | null,
    year: { fiscal_period_id: string, framework: "k2" | "k3", framework_source: string, framework_confirmed: boolean, open: boolean } | null,
    assets: { asset_id: string, name: string, status: string, cost: number, accumulated: number, carrying_amount: number, months_used: number }[]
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
    "transition": {
      "k3_transition_id": "9f3b…",
      "relief_rules": [
        "35.22"
      ]
    },
    "committed": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/k3-transition`

**Drop a transition to K3 that is not committed and has no component splits left.**
`scope:bookkeeping:write · risk:low · idempotent · dry-run · reversible`

Undoes k3-transition.start. Refused once committed (reverse the voucher first) or while assets are split at it (undo each split first). Dry-runnable.

**Use when:** The transition was started on the wrong year, or the company was on K3 all along.
**Do not use for:** Undoing a posted transition (storno the transition voucher).

**Pitfalls:**
- 409 K3_TRANSITION_BLOCKED (committed, has_splits).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { k3_transition_id: string, deleted: boolean },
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
    "k3_transition_id": "9f3b…",
    "deleted": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/k3-transition/commit`

**Post the transition to K3: the opening deferred tax and the stated adjustments against equity on the first day of the first K3 year.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run · reversible`

K3 punkt 35.11. One system voucher dated the transition date: the opening deferred tax (the buildings on their tax plan at the day before, a tax loss brought in with its 29.29 reason, differences entered by hand; net on 2240 or 1370, 29.32) unless the 35.27 relief is chosen, and each stated adjustment (a balance sheet account and amount, + debit / - credit) against balanserat resultat. Locked and closed years are never touched. Nothing to book commits without a voucher. The dry run answers the voucher lines. A storno of the voucher opens the transition again.

**Use when:** After the component splits and the relief choice, before the first K3 year-end.
**Do not use for:** Year-end deferred tax (posted with the dispositions) or corrections of earlier years (rättelse of fel, K3 kap. 10).

**Pitfalls:**
- Adjustments only on balance sheet accounts outside equity and 2240/1370: 400 INVALID_K3_TRANSITION.
- loss_carryforward needs the reason that convincingly supports its use (29.29).
- Once committed: 409 K3_TRANSITION_BLOCKED (committed).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  adjustments?: { account_number: string, amount: number, description: string }[],
  loss_carryforward?: { deficit: number, reason: string } | null,
  manual_items?: { label: string, nature: "asset" | "liability", carrying_amount: number, tax_value: number }[]
}
```

Example request:
```json
{
  "adjustments": [],
  "loss_carryforward": {
    "deficit": 100000,
    "reason": "Avtal ger vinst 2027."
  },
  "manual_items": []
}
```

Response `200`:
```ts
{
  data: {
    journal_entry_id: string | null,
    transition_date: string,
    opening_deferred_tax: number,
    lines: { account_number: string, debit: number, credit: number, description: string | null }[]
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
    "journal_entry_id": "c41d…",
    "transition_date": "2026-01-01",
    "opening_deferred_tax": 20600,
    "lines": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/securities`

**List ställda säkerheter and eventualförpliktelser, with the årsredovisning note texts they give on a balance date.**
`scope:companies:read · risk:low · idempotent`

Rows are dated (valid_from, valid_to); the note texts count the rows that hold on balance_date (default today), per K2 type, with borgen always stated and what was given for group companies apart. A manual text on the årsredovisning overrides them.

**Use when:** You prepare the årsredovisning notes, or need to know what the company has pledged or guaranteed.
**Do not use for:** Loans themselves (agreements of kind loan).

**Pitfalls:**
- COMMITMENTS_UNAVAILABLE: Avtal och åtaganden is switched on company by company and is not on for this company (GET /capabilities says so under the year-end module); support switches it on, and a self-hosted instance lists the company in BOLAGET_COMPANY_IDS.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `balance_date` | query | `string` | no | yyyy-MM-dd the note texts are stated per; default today. |

Response `200`:
```ts
{
  data: {
    securities: { security_id: string, kind: "foretagsinteckning" | "fastighetsinteckning" | "aganderattsforbehall" | "belanad_fordran" | "other_security" | "borgen" | "other_contingency", pledged: boolean, description: string, amount: number, in_favour_of_party_id: string | null, in_favour_of_name: string | null, for_group_company: boolean, agreement_id: string | null, valid_from: string | null, valid_to: string | null, document_id: string | null, notes: string | null }[],
    balance_date: string,
    note_texts: { securities_pledged: string | null, contingent_liabilities: string | null }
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
    "securities": [
      {
        "security_id": "91c0…",
        "kind": "foretagsinteckning",
        "pledged": true,
        "description": "Företagsinteckning för checkkredit",
        "amount": 500000,
        "in_favour_of_party_id": null,
        "in_favour_of_name": "Handelsbanken",
        "for_group_company": false,
        "agreement_id": null,
        "valid_from": "2025-03-01",
        "valid_to": null,
        "document_id": null,
        "notes": null
      }
    ],
    "balance_date": "2026-12-31",
    "note_texts": {
      "securities_pledged": "Företagsinteckningar 500 000 kr.",
      "contingent_liabilities": null
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/securities`

**Register a ställd säkerhet or an eventualförpliktelse.**
`scope:companies:write · risk:low · idempotent · dry-run`

amount is the mortgage amount (pantbrev, företagsinteckning), the book value of the pledged asset or the guaranteed amount, in SEK. for_group_company marks what was given for a group company (stated apart). A released one gets valid_to through PATCH; rows are never deleted. Dry-runnable.

**Use when:** The bank took a företagsinteckning, a property is mortgaged, an asset was bought under äganderättsförbehåll, the company signed a borgen.
**Do not use for:** The loan itself (POST /agreements, kind loan; link it with agreement_id).

**Pitfalls:**
- COMMITMENTS_UNAVAILABLE: Avtal och åtaganden is switched on company by company and is not on for this company (GET /capabilities says so under the year-end module); support switches it on, and a self-hosted instance lists the company in BOLAGET_COMPANY_IDS.
- COMMITMENTS_REFERENCE_NOT_FOUND: in_favour_of_party_id, agreement_id or document_id is not the company's (details.field).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  kind: "foretagsinteckning" | "fastighetsinteckning" | "aganderattsforbehall" | "belanad_fordran" | "other_security" | "borgen" | "other_contingency",
  description: string,
  amount: number,
  in_favour_of_name?: string | null,
  in_favour_of_party_id?: string | null,
  for_group_company?: boolean,
  agreement_id?: string | null,
  valid_from?: string | null,
  valid_to?: string | null,
  document_id?: string | null,
  notes?: string | null
}
```

Example request:
```json
{
  "kind": "foretagsinteckning",
  "description": "Företagsinteckning för checkkredit",
  "amount": 500000,
  "in_favour_of_name": "Handelsbanken",
  "valid_from": "2025-03-01"
}
```

Response `200`:
```ts
{
  data: {
    security_id: string,
    kind: "foretagsinteckning" | "fastighetsinteckning" | "aganderattsforbehall" | "belanad_fordran" | "other_security" | "borgen" | "other_contingency",
    pledged: boolean,
    description: string,
    amount: number,
    in_favour_of_party_id: string | null,
    in_favour_of_name: string | null,
    for_group_company: boolean,
    agreement_id: string | null,
    valid_from: string | null,
    valid_to: string | null,
    document_id: string | null,
    notes: string | null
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
    "security_id": "91c0…",
    "kind": "foretagsinteckning",
    "pledged": true,
    "description": "Företagsinteckning för checkkredit",
    "amount": 500000,
    "in_favour_of_party_id": null,
    "in_favour_of_name": "Handelsbanken",
    "for_group_company": false,
    "agreement_id": null,
    "valid_from": "2025-03-01",
    "valid_to": null,
    "document_id": null,
    "notes": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/securities/{id}`

**Change a ställd säkerhet or an eventualförpliktelse, or release it with valid_to.**
`scope:companies:write · risk:low · idempotent · dry-run · reversible`

Send only the fields that change; null clears one. Dry-runnable.

**Use when:** A mortgage was raised, a borgen released, the book value of a pledged asset changed.
**Do not use for:** Removing history: a released security keeps its row with valid_to.

**Pitfalls:**
- COMMITMENTS_UNAVAILABLE: Avtal och åtaganden is switched on company by company and is not on for this company (GET /capabilities says so under the year-end module); support switches it on, and a self-hosted instance lists the company in BOLAGET_COMPANY_IDS.
- SECURITY_NOT_FOUND

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  kind?: "foretagsinteckning" | "fastighetsinteckning" | "aganderattsforbehall" | "belanad_fordran" | "other_security" | "borgen" | "other_contingency",
  description?: string,
  amount?: number,
  in_favour_of_name?: string | null,
  in_favour_of_party_id?: string | null,
  for_group_company?: boolean,
  agreement_id?: string | null,
  valid_from?: string | null,
  valid_to?: string | null,
  document_id?: string | null,
  notes?: string | null
}
```

Example request:
```json
{
  "valid_to": "2026-06-30"
}
```

Response `200`:
```ts
{
  data: {
    security_id: string,
    kind: "foretagsinteckning" | "fastighetsinteckning" | "aganderattsforbehall" | "belanad_fordran" | "other_security" | "borgen" | "other_contingency",
    pledged: boolean,
    description: string,
    amount: number,
    in_favour_of_party_id: string | null,
    in_favour_of_name: string | null,
    for_group_company: boolean,
    agreement_id: string | null,
    valid_from: string | null,
    valid_to: string | null,
    document_id: string | null,
    notes: string | null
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
    "security_id": "91c0…",
    "kind": "foretagsinteckning",
    "pledged": true,
    "description": "Företagsinteckning för checkkredit",
    "amount": 500000,
    "in_favour_of_party_id": null,
    "in_favour_of_name": "Handelsbanken",
    "for_group_company": false,
    "agreement_id": null,
    "valid_from": "2025-03-01",
    "valid_to": "2026-06-30",
    "document_id": null,
    "notes": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/skattekonto/sync`

**Fetch the skattekonto from Skatteverket now instead of waiting for the hourly sync.**
`scope:transactions:write · risk:low · idempotent · dry-run`

Reads the company's skattekonto saldo and transactions (booked and upcoming) from Skatteverket and stores them, then refreshes the match proposals and the reconciliation snapshot. Books nothing: booking skattekonto rows is a separate step. Read-only on Skatteverket's side. Runs on the company's connection (any member's BankID connection, or a verified läsombud grant). Idempotent. Dry-runnable: the dry run checks the connection locally and never calls Skatteverket.

**Use when:** A payment to or from the skattekonto was just made and the reconciliation or the booking proposals should see it now.
**Do not use for:** Booking skattekonto rows, or importing a skattekonto file (POST /imports/skattekonto-file).

**Pitfalls:**
- Needs a live Skatteverket connection: 401 SKATTEVERKET_NOT_CONNECTED when the company has none or it expired (personal BankID sessions last about ten hours by design). Only a person can reconnect; do not retry until they confirm.
- The paid Skatteverket capability is required: 403 SKATTEVERKET_CAPABILITY_BLOCKED otherwise.
- A company without an organisationsnummer is refused with 400 SKV_ORG_NUMBER_MISSING before Skatteverket is called (the dry run does not check it). Only a person can add the number, under Settings → Company details (Inställningar → Företagsuppgifter).
- Skatteverket only returns roughly the last 555 days; older history comes from a skattekonto file import.
- A sync started with an API key only proposes. The scheduled sync links a row by itself when exactly one posted verifikat already books it (same amount, at most three days apart, nothing else it could be); to link one now, POST /reconciliation/accounts/skattekonto/links (reconciliation:write).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: {
    booked: number,
    upcoming: number,
    skipped: number,
    saldo_skatteverket: number,
    saldo_kronofogden: number,
    synced_at: string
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
    "booked": 3,
    "upcoming": 1,
    "skipped": 0,
    "saldo_skatteverket": -1240,
    "saldo_kronofogden": 0,
    "synced_at": "2026-09-26T08:00:00.000Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/skatteverket/agi/validate-huvuduppgift`

**Pre-validate an AGI huvuduppgift at Skatteverket without filing anything.**
`scope:compliance:read · risk:low · idempotent`

Sends one arbetsgivardeklaration huvuduppgift (AGI API v1.7 section 7: agRegistreradId, redovisningsPeriod, the totals) to Skatteverket's /kontrollera and answers its kontrollsvar: an overall status and each finding. Skatteverket saves nothing; the only local write is the regulator audit row. Uses the calling user's own Skatteverket connection. Live call, not cached.

**Use when:** Checking a hand-built or externally generated huvuduppgift before filing it, e.g. from a payroll system outside Accounted.
**Do not use for:** Filing (POST /salary-runs/{id}/generate-agi, then the BankID-signed submission) or checking a salary run booked in Accounted (the submission flow validates it).

**Pitfalls:**
- Needs a live Skatteverket connection: 401 SKATTEVERKET_NOT_CONNECTED when the company has none or it expired (personal BankID sessions last about ten hours by design). Only a person can reconnect; do not retry until they confirm.
- redovisningsPeriod is YYYYMM and no earlier than 201807; amounts are whole kronor.
- A payload that breaks the v1.7 schema answers 400 VALIDATION_ERROR before anything reaches Skatteverket.
- status OK or INFO means Skatteverket would accept the figures; it never checks them against the books.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Request body:
```ts
{
  agRegistreradId: string,
  redovisningsPeriod: string,
  summaSkatteavdr?: number,
  summaArbAvgSlf?: number,
  totalSjuklonekostnad?: number,
  ulagSkatteavdrPensFors?: number,
  skatteavdrPensFors?: number,
  ulagSkatteavdrRantaUtd?: number,
  skatteavdrRantaUtd?: number,
  ulagSlfVinstandel?: number,
  slfVinstandelFK486?: number,
  ulagFoU?: number,
  avdragFoU?: number,
  ulagRegionaltStod?: number,
  avdragRegionaltStod?: number,
  annatDriftstod?: number,
  ulagRederiRegress?: number,
  avdragRederiRegress?: number,
  ejFastDriftstalleISv?: boolean
}
```

Example request:
```json
{
  "agRegistreradId": "165560000167",
  "redovisningsPeriod": "202609",
  "summaSkatteavdr": 0
}
```

Response `200`:
```ts
{
  data: {
    uppgift: "huvuduppgift" | "individuppgift",
    status: "OK" | "INFO" | "ARENDE" | "STOPP" | "AVVISANDE",
    fel: { status: "OK" | "INFO" | "ARENDE" | "STOPP" | "AVVISANDE", felmeddelande: string | null }[]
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
    "uppgift": "huvuduppgift",
    "status": "INFO",
    "fel": [
      {
        "status": "INFO",
        "felmeddelande": "Summa skatteavdrag är 0."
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

### `POST /api/v1/companies/{companyId}/skatteverket/agi/validate-individuppgift`

**Pre-validate one AGI individuppgift at Skatteverket without filing anything.**
`scope:compliance:read · risk:low · idempotent`

Sends one individuppgift (AGI API v1.7 section 8: the payee, specifikationsnummer, cash pay, benefits, preliminary tax and flags) to Skatteverket's /kontrollera and answers its kontrollsvar. Skatteverket saves nothing; the only local write is the regulator audit row. Uses the calling user's own Skatteverket connection. Live call, not cached.

**Use when:** Checking a hand-built or externally generated individuppgift before filing it.
**Do not use for:** Filing, or salary runs booked in Accounted (the AGI submission flow builds and validates their individuppgifter).

**Pitfalls:**
- Needs a live Skatteverket connection: 401 SKATTEVERKET_NOT_CONNECTED when the company has none or it expired (personal BankID sessions last about ten hours by design). Only a person can reconnect; do not retry until they confirm.
- betalningsmottagarId is the payee's personnummer (12 digits): it is sent to Skatteverket and not stored by Accounted beyond the audit row's metadata.
- forstaAnstalld and vaxaStod (FK062/FK063) exist only through redovisningsPeriod 202512 and are mutually exclusive. Setting either for 202601 or later answers 400 VALIDATION_ERROR: växa-stöd is now a refund applied for after filing (Lag 2025:1334), and the individuppgift carries the full avgifter.
- A payload that breaks the v1.7 schema answers 400 VALIDATION_ERROR before anything reaches Skatteverket.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Request body:
```ts
{
  agRegistreradId: string,
  redovisningsPeriod: string,
  specifikationsnummer: number,
  betalningsmottagarId?: string,
  fodelsetid?: string,
  annatId?: string,
  fornamn?: string,
  efternamn?: string,
  gatuadress?: string,
  gatuadress2?: string,
  postnummer?: string,
  postort?: string,
  landskodPostort?: string,
  friAdress?: string,
  orgNamn?: string,
  fodelseort?: string,
  landskodFodelseort?: string,
  landskodMedborgare?: string,
  tIN?: string,
  landskodTIN?: string,
  avdrPrelSkatt?: number,
  avdrSkattSINK?: number,
  avdrSkattASINK?: number,
  skattebefrEnlAvtal?: boolean,
  lokalanstalld?: boolean,
  ambassadanstISvMAvtal?: boolean,
  ejskatteavdragEjbeskattningSv?: boolean,
  kontantErsattningUlagAG?: number,
  skatteplOvrigaFormanerUlagAG?: number,
  skatteplBilformanUlagAG?: number,
  drivmVidBilformanUlagAG?: number,
  betForDrivmVidBilformanUlagAG?: number,
  avdragUtgiftArbetet?: number,
  bostadsformanSmahusUlagAG?: boolean,
  bostadsformanEjSmahusUlagAG?: boolean,
  formanHarJusterats?: boolean,
  andelStyrelsearvode?: number,
  kontantErsattningUlagEA?: number,
  skatteplOvrigaFormanerUlagEA?: number,
  skatteplBilformanUlagEA?: number,
  drivmVidBilformanUlagEA?: number,
  bostadsformanSmahusUlagEA?: boolean,
  bostadsformanEjSmahusUlagEA?: boolean,
  kontantErsattningEjUlagSA?: number,
  skatteplOvrigaFormanerEjUlagSA?: number,
  skatteplBilformanEjUlagSA?: number,
  drivmVidBilformanEjUlagSA?: number,
  formanSomPensionEjUlagSA?: boolean,
  bostadsformanSmahusEjUlagSA?: boolean,
  bostadsformanEjSmahusEjUlagSA?: boolean,
  avrakningAvgiftsfriErs?: number,
  andraKostnadsers?: number,
  underlagRutarbete?: number,
  underlagRotarbete?: number,
  tjanstepension?: number,
  ersEjSocAvgEjJobbavd?: number,
  forskarskattenamnden?: number,
  ersFormanBostadMmSINK?: number,
  vissaAvdrag?: number,
  hyresersattning?: number,
  bilersattning?: boolean,
  traktamente?: boolean,
  personaloption?: boolean,
  ersattningsKod1?: number,
  ersattningsBelopp1?: number,
  ersattningsKod2?: number,
  ersattningsBelopp2?: number,
  ersattningsKod3?: number,
  ersattningsBelopp3?: number,
  ersattningsKod4?: number,
  ersattningsBelopp4?: number,
  arbetsstallenummer?: number,
  arbetsplatsensGatuadress?: string,
  arbetsplatsensOrt?: string,
  landskodArbetsland?: string,
  utsandUnderTid?: "A" | "B" | "C",
  konventionMed?: string,
  ejFastDriftstalleIndivid?: boolean,
  antalDagarSjoinkomst?: number,
  narfartFjarrfart?: "N" | "F",
  fartygssignal?: string,
  fartygetsNamn?: string,
  verksamhetensArt?: string,
  forstaAnstalld?: boolean,
  vaxaStod?: boolean,
  borttag?: boolean
}
```

Example request:
```json
{
  "agRegistreradId": "165560000167",
  "redovisningsPeriod": "202609",
  "betalningsmottagarId": "19800101XXXX",
  "specifikationsnummer": 1,
  "kontantErsattningUlagAG": 35000,
  "avdrPrelSkatt": 8200
}
```

Response `200`:
```ts
{
  data: {
    uppgift: "huvuduppgift" | "individuppgift",
    status: "OK" | "INFO" | "ARENDE" | "STOPP" | "AVVISANDE",
    fel: { status: "OK" | "INFO" | "ARENDE" | "STOPP" | "AVVISANDE", felmeddelande: string | null }[]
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
    "uppgift": "individuppgift",
    "status": "OK",
    "fel": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/skatteverket/vat-declarations`

**Read a filed momsdeklaration (submitted and/or decided) from Skatteverket.**
`scope:compliance:read · risk:low · idempotent`

Fetches the momsdeklaration for one period as Skatteverket has it on file: `submitted` is the list of filings of the period (SKV /inlamnat, one entry per signed declaration: the original and each correction, each with its kvittensnummer, inlamnadTidpunkt and momsuppgift), `decided` is Skatteverket's beslut (SKV /beslutat). Either section is null when nothing is on file for the period (or when excluded via ?state=). Query params: period_type (monthly|quarterly|yearly), year, period (1-12 monthly, 1-4 quarterly, 1 yearly), optional state (submitted|decided|both, default both). Requires the company to have an active Skatteverket connection (any member's BankID connection, or a verified ombud grant). Live read against Skatteverket, not a cached copy.

**Use when:** You want to verify what was actually filed for a VAT period, compare a period against last year's filed declaration, or check whether Skatteverket has decided a period.
**Do not use for:** Computing the declaration from the books (use the VAT report), or filing: submission is a separate BankID-signed flow.

**Pitfalls:**
- This is a live Skatteverket read: it fails with SKATTEVERKET_NOT_CONNECTED (401) when the company has neither a member's BankID connection (made under Installningar) nor a verified ombud grant, and the response reflects SKV's state, not the books. Personal BankID sessions expire after ~1 hour by design, so an expired connection is normal: ask the user to reconnect; only a person can, so do not retry until they confirm.
- submitted=null and decided=null with HTTP 200 means "nothing on file for the period": it is not an error.
- A submitted declaration can lack a beslut for days: poll decided separately rather than assuming both appear together.
- decided_read=unavailable (only with state=both, and only when submitted holds a filing) means Skatteverket answered the filing but not the beslut: decided is null because it is unknown, not because the period is undecided. Read it again with state=decided.
- submitted lists every filing of the period, so a corrected period has more than one: the latest is the one with the newest inlamnadTidpunkt, and a correction counts as filed only once its own kvittensnummer appears.
- redovisningsperiod is SKV's YYYYMM format (the period's LAST month): quarterly period 1 is 03, not 01.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `period_type` | query | `"monthly" \| "quarterly" \| "yearly"` | yes |  |
| `year` | query | `number` | yes |  |
| `period` | query | `number` | yes |  |
| `state` | query | `"submitted" \| "decided" \| "both"` | no |  |

Response `200`:
```ts
{
  data: {
    redovisare: string,
    redovisningsperiod: string,
    submitted?: unknown,
    decided?: unknown,
    decided_read?: "unavailable"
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
    "redovisare": "165560000167",
    "redovisningsperiod": "202603",
    "submitted": [
      {
        "kvittensnummer": "cedbf89f-a5ef-4cee-821f-a4cffcf6cc6c",
        "redovisningsperiod": "202603",
        "redovisare": "165560000167",
        "inlamnadTidpunkt": "2026-04-10T09:14:39Z",
        "inlamnadAv": "165560000167",
        "momsuppgift": {
          "momspliktigForsaljning": 120000,
          "momsForsaljningUtgaendeHog": 30000,
          "ingaendeMomsAvdrag": 8000,
          "summaMoms": 22000
        }
      }
    ],
    "decided": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/tax-loss-carryforwards`

**The underskottsregister: prior years' tax losses per fiscal year (IL 40 kap.), oldest first.**
`scope:reports:read · risk:low · idempotent`

Each fiscal year with its deficit brought forward (INK2S 4.14 a), the spärrar (4.14 b beloppsspärr and similar, 4.14 c koncernbidragsspärr), the result before the deduction, and the deficit carried forward to the next year. Each year is checked against the one before it; warnings say when 4.14 a differs from what the previous year carries forward, when a spärr could not be computed, or when an earlier year changed. Read-only.

**Use when:** Preparing the tax provision or INK2, or checking how a company's tax losses roll forward.
**Do not use for:** The tax return itself (GET /reports/ink2) or booking anything (the register books nothing).

**Pitfalls:**
- LOSS_CARRYFORWARD_UNAVAILABLE: the register is not switched on for this company.
- LOSS_CARRYFORWARD_FORM_UNSUPPORTED: only for companies that file INK2 (aktiebolag, ekonomisk förening).
- Amounts are kronor and öre; INK2 takes whole kronor.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    tax_loss_carryforwards: { tax_loss_carryforward_id: string, fiscal_period_id: string, fiscal_period: { name: string, period_start: string, period_end: string }, fiscal_year: number, brought_forward: number, source: "manual" | "ink2_history" | "tax_assessment" | "computed", result_before_deficit: number | null, group_contributions_received: number, amount_block_reduction: number, amount_block_manual: boolean, group_block_reduction: number, group_block_manual: boolean, deductible: number, taxable_result: number | null, carried_forward: number | null, ownership_change: { date: string, source: "manual" | "aktiebok", amount_block: boolean, acquisition_cost: number | null, capital_contributions: number, amount_block_limit: number | null, group_block: boolean, group_block_last_year: number | null } | null, group_block_active: boolean, note: string | null, document_id: string | null, tax_assessment_notice_id: string | null, updated_at: string | null, warnings: { code: string, message_sv: string, message_en: string, amount?: number }[] }[]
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
    "tax_loss_carryforwards": [
      {
        "tax_loss_carryforward_id": "5d1e…",
        "fiscal_period_id": "7c2b…",
        "fiscal_period": {
          "name": "Räkenskapsår 2026",
          "period_start": "2026-01-01",
          "period_end": "2026-12-31"
        },
        "fiscal_year": 2026,
        "brought_forward": 1000000,
        "source": "tax_assessment",
        "result_before_deficit": 100000,
        "group_contributions_received": 0,
        "amount_block_reduction": 400000,
        "amount_block_manual": false,
        "group_block_reduction": 0,
        "group_block_manual": false,
        "deductible": 600000,
        "taxable_result": -500000,
        "carried_forward": 500000,
        "ownership_change": {
          "date": "2026-06-01",
          "source": "manual",
          "amount_block": true,
          "acquisition_cost": 250000,
          "capital_contributions": 50000,
          "amount_block_limit": 600000,
          "group_block": false,
          "group_block_last_year": null
        },
        "group_block_active": false,
        "note": null,
        "document_id": null,
        "tax_assessment_notice_id": "9a4f…",
        "updated_at": "2026-10-29T08:00:00.000Z",
        "warnings": []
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

### `POST /api/v1/companies/{companyId}/tax-loss-carryforwards`

**Save one fiscal year of the underskottsregister: the deficit brought forward, an ownership change and the year's result.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run · reversible`

Inserts or replaces the year by fiscal_period_id. 4.14 b (beloppsspärr: what exceeds 300 % of the utgift less kapitaltillskott, IL 40 kap. 15-16 §§) and 4.14 c (koncernbidragsspärr: the old deficit capped at the year's överskott without koncernbidrag, 40:18) are computed unless stated, and the deficit carried forward follows. The year's tax adjustments then prefill 4.14 a from it (4.14 a less 4.14 b and c). Books nothing. Dry-runnable: ?dry_run=true answers what would be stored.

**Use when:** Entering the deficit from the previous year's slutskattebesked or INK2, recording an ownership change, or closing a year's figures after bokslut.
**Do not use for:** Booking tax (the year-end dispositions) or filing INK2 (upload the SRU files at skatteverket.se).

**Pitfalls:**
- LOSS_CARRYFORWARD_UNAVAILABLE: the register is not switched on for this company.
- LOSS_CARRYFORWARD_FORM_UNSUPPORTED: only for companies that file INK2 (aktiebolag, ekonomisk förening).
- FISCAL_PERIOD_NOT_FOUND: the fiscal_period_id is not this company's.
- LOSS_CARRYFORWARD_CHANGE_OUTSIDE_YEAR: the ownership change must be inside the fiscal year it is saved on.
- LOSS_CARRYFORWARD_REDUCTIONS_EXCEED: stated 4.14 b and 4.14 c together exceed 4.14 a.
- Without acquisition_cost the beloppsspärr is not computed and nothing is cut; the answer warns (amount_block_missing_cost).
- Ownership changes are entered by hand; the 40:17 a overriding-reason rule, ackord and konkurs go in as a stated 4.14 b.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  fiscal_period_id: string,
  brought_forward: number,
  source: "manual" | "ink2_history" | "tax_assessment" | "computed",
  result_before_deficit?: number | null,
  group_contributions_received?: number,
  amount_block_reduction?: number | null,
  group_block_reduction?: number | null,
  ownership_change?: {
    date: string,
    amount_block: boolean,
    acquisition_cost?: number | null,
    capital_contributions?: number,
    group_block: boolean,
    group_block_last_year?: number | null
  } | null,
  note?: string | null,
  document_id?: string | null,
  tax_assessment_notice_id?: string | null
}
```

Example request:
```json
{
  "fiscal_period_id": "7c2b…",
  "brought_forward": 1000000,
  "source": "tax_assessment",
  "tax_assessment_notice_id": "9a4f…",
  "result_before_deficit": 100000,
  "ownership_change": {
    "date": "2026-06-01",
    "amount_block": true,
    "acquisition_cost": 250000,
    "capital_contributions": 50000,
    "group_block": false
  }
}
```

Response `200`:
```ts
{
  data: {
    tax_loss_carryforward_id: string,
    fiscal_period_id: string,
    fiscal_period: { name: string, period_start: string, period_end: string },
    fiscal_year: number,
    brought_forward: number,
    source: "manual" | "ink2_history" | "tax_assessment" | "computed",
    result_before_deficit: number | null,
    group_contributions_received: number,
    amount_block_reduction: number,
    amount_block_manual: boolean,
    group_block_reduction: number,
    group_block_manual: boolean,
    deductible: number,
    taxable_result: number | null,
    carried_forward: number | null,
    ownership_change: { date: string, source: "manual" | "aktiebok", amount_block: boolean, acquisition_cost: number | null, capital_contributions: number, amount_block_limit: number | null, group_block: boolean, group_block_last_year: number | null } | null,
    group_block_active: boolean,
    note: string | null,
    document_id: string | null,
    tax_assessment_notice_id: string | null,
    updated_at: string | null,
    warnings: { code: string, message_sv: string, message_en: string, amount?: number }[]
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
    "tax_loss_carryforward_id": "5d1e…",
    "fiscal_period_id": "7c2b…",
    "fiscal_period": {
      "name": "Räkenskapsår 2026",
      "period_start": "2026-01-01",
      "period_end": "2026-12-31"
    },
    "fiscal_year": 2026,
    "brought_forward": 1000000,
    "source": "tax_assessment",
    "result_before_deficit": 100000,
    "group_contributions_received": 0,
    "amount_block_reduction": 400000,
    "amount_block_manual": false,
    "group_block_reduction": 0,
    "group_block_manual": false,
    "deductible": 600000,
    "taxable_result": -500000,
    "carried_forward": 500000,
    "ownership_change": {
      "date": "2026-06-01",
      "source": "manual",
      "amount_block": true,
      "acquisition_cost": 250000,
      "capital_contributions": 50000,
      "amount_block_limit": 600000,
      "group_block": false,
      "group_block_last_year": null
    },
    "group_block_active": false,
    "note": null,
    "document_id": null,
    "tax_assessment_notice_id": "9a4f…",
    "updated_at": "2026-10-29T08:00:00.000Z",
    "warnings": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/tax-loss-carryforwards/{id}`

**One fiscal year of the underskottsregister, checked against the year before it.**
`scope:reports:read · risk:low · idempotent`

The same year as the list answers, by its tax_loss_carryforward_id. Read-only.

**Use when:** You hold a tax_loss_carryforward_id and need its figures and warnings.
**Do not use for:** Finding the year for a fiscal period (list the register instead).

**Pitfalls:**
- LOSS_CARRYFORWARD_UNAVAILABLE: the register is not switched on for this company.
- LOSS_CARRYFORWARD_NOT_FOUND: the id is not this company's.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    tax_loss_carryforward_id: string,
    fiscal_period_id: string,
    fiscal_period: { name: string, period_start: string, period_end: string },
    fiscal_year: number,
    brought_forward: number,
    source: "manual" | "ink2_history" | "tax_assessment" | "computed",
    result_before_deficit: number | null,
    group_contributions_received: number,
    amount_block_reduction: number,
    amount_block_manual: boolean,
    group_block_reduction: number,
    group_block_manual: boolean,
    deductible: number,
    taxable_result: number | null,
    carried_forward: number | null,
    ownership_change: { date: string, source: "manual" | "aktiebok", amount_block: boolean, acquisition_cost: number | null, capital_contributions: number, amount_block_limit: number | null, group_block: boolean, group_block_last_year: number | null } | null,
    group_block_active: boolean,
    note: string | null,
    document_id: string | null,
    tax_assessment_notice_id: string | null,
    updated_at: string | null,
    warnings: { code: string, message_sv: string, message_en: string, amount?: number }[]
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
    "tax_loss_carryforward_id": "5d1e…",
    "fiscal_period_id": "7c2b…",
    "fiscal_period": {
      "name": "Räkenskapsår 2026",
      "period_start": "2026-01-01",
      "period_end": "2026-12-31"
    },
    "fiscal_year": 2026,
    "brought_forward": 1000000,
    "source": "tax_assessment",
    "result_before_deficit": 100000,
    "group_contributions_received": 0,
    "amount_block_reduction": 400000,
    "amount_block_manual": false,
    "group_block_reduction": 0,
    "group_block_manual": false,
    "deductible": 600000,
    "taxable_result": -500000,
    "carried_forward": 500000,
    "ownership_change": {
      "date": "2026-06-01",
      "source": "manual",
      "amount_block": true,
      "acquisition_cost": 250000,
      "capital_contributions": 50000,
      "amount_block_limit": 600000,
      "group_block": false,
      "group_block_last_year": null
    },
    "group_block_active": false,
    "note": null,
    "document_id": null,
    "tax_assessment_notice_id": "9a4f…",
    "updated_at": "2026-10-29T08:00:00.000Z",
    "warnings": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```
