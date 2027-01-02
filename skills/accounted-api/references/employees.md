<!-- GENERATED FILE, do not edit. Source: lib/api/v1 registry + scripts/api-skill/overlays. Regenerate with `npm run apiskill:generate`. -->

# Employees endpoints

The employee register plus absence (frånvaro), worked days (tidrapport for hourly staff and OB), benefits (förmåner), recurring lines (standing monthly rows), vacation balances and year close, payroll cutover opening balances, the company salary settings (pay day, avvikelseperiod, payment file format) and the körjournal (mileage trips). Running payroll itself: salary-runs.md.

Conventions (auth, envelope, pagination, dry-run, idempotency, standard errors)
are in SKILL.md and are not repeated per endpoint.

### `GET /api/v1/companies/{companyId}/employees`

**List employees for a company.**
`scope:payroll:read · risk:low · idempotent`

Returns active employees in created-first order. Pass ?include_inactive=true to include soft-deleted (is_active=false) rows. Use ?search to match against first or last name, and ?employee_number to find the employee another system names by its anställningsnummer. Personnummer is masked (birthdate visible, last-4 hidden); use GET /employees/{id} for the full value.

**Use when:** You need a roster: for building a UI picker, resolving employee_id before adding to a salary run, or syncing an external HR system.
**Do not use for:** Fetching a single employee you already know the id of: use GET /api/v1/companies/{companyId}/employees/{id}. Salary calculations live on /salary-runs/{id}.

**Pitfalls:**
- ?updated_since sees removals only with include_inactive=true: removing an employee is a soft delete (is_active set to false), and the default filter hides inactive employees from the feed too.
- Inactive employees are hidden by default; soft-delete via DELETE sets is_active=false (BFL 7 kap retention).
- personnummer is masked in the list response (GDPR Art.5(1)(c) data minimisation). The detail endpoint returns the full value.
- salary_type drives which field is meaningful: monthly_salary for monthly, hourly_rate for hourly. The other is null.
- personnel_category decides the wage account series for employment_type employee only: arbetare book 70xx (7010/7082/7090), tjansteman 72xx. Owners and board members keep their own accounts whatever it says.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `employment_type` | query | `"employee" \| "company_owner" \| "board_member"` | no | Only employees with this employment type. |
| `personnel_category` | query | `"arbetare" \| "tjansteman"` | no | Only employees in this personnel category (arbetare or tjansteman). |
| `search` | query | `string` | no | Case-insensitive match anywhere in the first or last name, 1-200 characters. |
| `employee_number` | query | `string` | no | Only the employee with this anställningsnummer, compared without regard to case: the lookup another system names an employee by. Combine with include_inactive=true to find an inactive one. |
| `include_inactive` | query | `"true" \| "false"` | no | true also returns inactive employees. Default: active only. |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |
| `updated_since` | query | `string` | no | ISO 8601 timestamp. Return only rows created or changed at or after it, ordered by updated_at then id (oldest change first) instead of the default order. Store the updated_at of the last row you received and pass it back minus a safety margin of a few minutes, and replace the copy you hold of each returned row by its id: a row returned again inside the margin can carry the same updated_at with newer embedded data, such as invoice lines written just after the invoice. |

Response `200`:
```ts
{
  data: { id: string, handle?: string, first_name: string, last_name: string, personnummer_masked: string, employee_number: string | null, employment_type: "employee" | "company_owner" | "board_member", personnel_category: "arbetare" | "tjansteman", employment_start: string, employment_end: string | null, salary_type: "monthly" | "hourly", monthly_salary: number | null, hourly_rate: number | null, f_skatt_status: "a_skatt" | "f_skatt" | "fa_skatt" | "not_verified", is_active: boolean, created_at: string, updated_at: string }[],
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
      "first_name": "Anna",
      "last_name": "Andersson",
      "personnummer_masked": "YYYYMMDD-XXXX",
      "employee_number": "117",
      "employment_type": "employee",
      "personnel_category": "tjansteman",
      "employment_start": "2024-01-15",
      "employment_end": null,
      "salary_type": "monthly",
      "monthly_salary": 35000,
      "hourly_rate": null,
      "f_skatt_status": "a_skatt",
      "is_active": true,
      "created_at": "2024-01-15T08:00:00Z"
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

### `POST /api/v1/companies/{companyId}/employees`

**Create an employee.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Creates a new employee for the company. Requires Idempotency-Key (UUID). Supports ?dry_run=true for input validation without committing. The personnummer in the request body must be 12 digits (ÅÅÅÅMMDDNNNN); the response echoes a masked form (birthdate + XXXX): GDPR Art.5(1)(c).

**Use when:** You need to register a new employee before adding them to a salary run. Use dry-run first to catch validation errors (missing tax table, salary amount, F-skatt mismatch) before committing.
**Do not use for:** Updating an existing employee (PATCH instead). Soft-deactivating (DELETE: sets is_active=false). Hard-deleting (the API does not expose hard delete; BFL 7 kap retention).

**Pitfalls:**
- Idempotency-Key is mandatory: calls without it return 400 VALIDATION_ERROR.
- personnummer must be exactly 12 digits with the YYYYMMDD prefix (not the short 10-digit form).
- employee_number (anställningsnummer, 1 to 30 characters) is the key a time system, a payroll app or a PAXml file (anstid) names the employee by. One per company whatever its case: a number another employee has, active or not, returns 409 EMPLOYEE_NUMBER_TAKEN with details.employee_id.
- Duplicate personnummer within a company returns 409 EMPLOYEE_DUPLICATE_PERSONNUMMER. Personnummer is unique per (company_id, personnummer).
- For A-skatt employees who are not sidoinkomst or idrottsersättning (sports_compensation), tax_table_number is required (29-42).
- tax_column (1-6) is kept as sent. Left out, it is the column for salary at the person's age: 1, or 3 for a person who had turned the tax tables' age limit when the year began (66 for 2026, 67 from 2027). meta.warnings says so when 3 was chosen (EMPLOYEE_TAX_COLUMN_SENIOR; a pension belongs in column 2), and when the personnummer gives no possible birth year and 1 was used (EMPLOYEE_TAX_COLUMN_UNKNOWN_AGE). Correct it with PATCH /employees/{id}.
- salary_type drives which salary field is required: monthly_salary for monthly, hourly_rate for hourly.
- personnel_category defaults to tjansteman (72xx wage accounts). Set arbetare for kollektivanställda so their wages book on 7010, vacation pay on 7082 and the vacation liability change on 7090. Ignored for company_owner and board_member.
- A worker reported to Fora every month (Avtalspension SAF-LO) needs fora_fok_id (FOK plus six digits, from Fora's Mina sidor) together with fora_fok_start_date; never on company_owner or board_member (400).
- The response masks personnummer; never echo back the supplied value. Detail endpoint (deliberate drill-in) returns the full value.
- regional_support (works only at a fast driftställe in a stödområde) counts the employee in the regionalt stöd avdrag, ruta 471 and 476, in runs calculated while the company has it on. Left out, the employee is not counted. Employee responses do not return it.
- rd_deduction (works with research or development, FoU-avdrag, lag 2023:747) makes every salary run ask whether the month met the conditions. The answer is given per payslip, in the app or with accounted_set_rd_deduction_month over MCP, and decides the avdrag (20 % of the pay, ruta 470 and 475): the tick alone makes none. Employee responses do not return it.
- sports_compensation (idrottsersättning, SAL 2 kap. 19 § and SFL 10 kap. 4 § 4) is for an idrottsutövare paid by an allmännyttig ideell förening that promotes sport, when the pay of the whole calendar year is expected to stay below half a prisbasbelopp: no skatteavdrag, no avgifter, and the pay is declared in ruta 131. Any other legal form returns 400. tax_table_number is not needed with it. A salary run warns when the pay of the year reaches the limit, and keeps warning after the tick is removed until the earlier runs of the year are corrected, because avgifter are then due on them too (SAL 2 kap. 24 §). Employee responses do not return it.
- foreign_social_insurance_from and foreign_social_insurance_to (SAL 1 kap. 3 §) are the first and last day of an A1 certificate: the employee works in Sweden and is insured in another EU or EEA country or Switzerland. Both or neither: one without the other returns 400. Pay for days the certificate covers has no avgifter and ordinary skatteavdrag, and is declared in ruta 131. A payslip that also pays for time it does not cover (a month covered in part, late hours or semesterersättning from before it) carries avgifter in full, and the salary run warns. When the certificate is renewed, change only the end date. Not for a convention where part of the avgifter is paid in Sweden. Employee responses do not return them.
- vaxa_stod_eligible never lowers the arbetsgivaravgifter: from redovisningsperiod 202601 (Lag 2025:1334) the AGI declares the full avgifter and the company applies to Skatteverket for the refund after filing. A salary run paid inside vaxa_stod_start..vaxa_stod_end (end optional; never past the 24th calendar month counted from the start month) notes the expected refund per employee and warns to apply.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  first_name: string,
  last_name: string,
  personnummer: string,
  employee_number?: string,
  employment_type?: "employee" | "company_owner" | "board_member",
  personnel_category?: "arbetare" | "tjansteman",
  employment_start: string,
  employment_end?: string,
  employment_degree?: number,
  hours_per_week?: number,
  workdays_per_week?: number,
  salary_type?: "monthly" | "hourly",
  monthly_salary?: number,
  hourly_rate?: number,
  tax_table_number?: number,
  tax_column?: number,
  tax_municipality?: string,
  is_sidoinkomst?: boolean,
  f_skatt_status?: "a_skatt" | "f_skatt" | "fa_skatt" | "not_verified",
  clearing_number?: string,
  bank_account_number?: string,
  vacation_rule?: "procentregeln" | "sammaloneregeln" | "none" | "semesterersattning",
  vacation_days_per_year?: number,
  semestertillagg_rate?: number,
  vacation_pay_rate?: number | null,
  fora_fok_id?: string,
  fora_fok_start_date?: string,
  email?: string,
  phone?: string,
  address_line1?: string,
  postal_code?: string,
  city?: string,
  vaxa_stod_eligible?: boolean,
  vaxa_stod_start?: string,
  vaxa_stod_end?: string,
  jamkning_percentage?: number | null,
  jamkning_valid_from?: string | null,
  jamkning_valid_to?: string | null,
  extra_tax_amount?: number | null,
  extra_tax_percentage?: number | null,
  default_dimensions?: Record<string, string>,
  workplace_street?: string,
  workplace_city?: string,
  workplace_several?: boolean,
  arbetsstallenummer?: number,
  regional_support?: boolean,
  rd_deduction?: boolean,
  sports_compensation?: boolean,
  foreign_social_insurance_from?: string | null,
  foreign_social_insurance_to?: string | null
}
```

Example request:
```json
{
  "first_name": "Anna",
  "last_name": "Andersson",
  "personnummer": "YYYYMMDDNNNN",
  "employment_type": "employee",
  "employment_start": "2024-01-15",
  "salary_type": "monthly",
  "monthly_salary": 35000,
  "tax_table_number": 33,
  "tax_column": 1,
  "tax_municipality": "Stockholm"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    first_name: string,
    last_name: string,
    personnummer_masked: string,
    employee_number: string | null,
    employment_type: "employee" | "company_owner" | "board_member",
    personnel_category: "arbetare" | "tjansteman",
    employment_start: string,
    employment_end: string | null,
    employment_degree: number,
    salary_type: "monthly" | "hourly",
    monthly_salary: number | null,
    hourly_rate: number | null,
    tax_table_number: number | null,
    tax_column: number | null,
    tax_municipality: string | null,
    is_sidoinkomst: boolean,
    f_skatt_status: "a_skatt" | "f_skatt" | "fa_skatt" | "not_verified",
    vacation_rule: string,
    vacation_days_per_year: number,
    is_active: boolean,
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
    "first_name": "Anna",
    "last_name": "Andersson",
    "personnummer_masked": "YYYYMMDD-XXXX",
    "employment_type": "employee",
    "personnel_category": "tjansteman",
    "employment_start": "2024-01-15",
    "employment_end": null,
    "employment_degree": 100,
    "salary_type": "monthly",
    "monthly_salary": 35000,
    "hourly_rate": null,
    "tax_table_number": 33,
    "tax_column": 1,
    "tax_municipality": "Stockholm",
    "is_sidoinkomst": false,
    "f_skatt_status": "a_skatt",
    "vacation_rule": "procentregeln",
    "vacation_days_per_year": 25,
    "is_active": true,
    "created_at": "2024-01-15T08:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/employees/{id}`

**Get a single employee.**
`scope:payroll:read · risk:low · idempotent`

Returns the full employee record including the 12-digit personnummer, bank details, tax configuration, and contact info. This is the deliberate drill-in for an id you already know: list calls mask personnummer.

**Use when:** You have an employee id and need every field (tax table, bank account, vacation rule): typically to render an edit form or to construct a payroll calculation input.
**Do not use for:** Rosters or pickers (use the list endpoint: personnummer is masked there).

**Pitfalls:**
- The response includes the full personnummer. Treat it as a national identifier (GDPR Art.5(1)(c)): do not propagate it to logs or external systems beyond what your integration strictly requires.
- Inactive (soft-deleted) employees are returned by the detail endpoint; check `is_active` if your flow should skip them.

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
    first_name: string,
    last_name: string,
    personnummer: string,
    employment_type: "employee" | "company_owner" | "board_member",
    personnel_category: "arbetare" | "tjansteman",
    employment_start: string,
    employment_end: string | null,
    employment_degree: number,
    hours_per_week: number,
    workdays_per_week: number,
    salary_type: "monthly" | "hourly",
    monthly_salary: number | null,
    hourly_rate: number | null,
    tax_table_number: number | null,
    tax_column: number | null,
    tax_municipality: string | null,
    is_sidoinkomst: boolean,
    f_skatt_status: "a_skatt" | "f_skatt" | "fa_skatt" | "not_verified",
    clearing_number: string | null,
    bank_account_number: string | null,
    vacation_rule: string,
    vacation_days_per_year: number,
    semestertillagg_rate: number,
    vacation_pay_rate: number | null,
    email: string | null,
    phone: string | null,
    address_line1: string | null,
    postal_code: string | null,
    city: string | null,
    employee_number: string | null,
    fora_fok_id: string | null,
    fora_fok_start_date: string | null,
    vaxa_stod_eligible: boolean,
    vaxa_stod_start: string | null,
    vaxa_stod_end: string | null,
    jamkning_percentage: number | null,
    jamkning_valid_from: string | null,
    jamkning_valid_to: string | null,
    extra_tax_amount: number | null,
    extra_tax_percentage: number | null,
    default_dimensions: Record<string, string>,
    is_active: boolean,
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
    "id": "a8f1…",
    "first_name": "Anna",
    "last_name": "Andersson",
    "personnummer": "YYYYMMDDNNNN",
    "employment_type": "employee",
    "personnel_category": "tjansteman",
    "employment_start": "2024-01-15",
    "employment_end": null,
    "salary_type": "monthly",
    "monthly_salary": 35000,
    "f_skatt_status": "a_skatt",
    "is_active": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/employees/{id}`

**Update an employee.**
`scope:payroll:write · risk:low · idempotent · dry-run`

Partial update of an employee. Only the fields supplied in the body are changed: an omitted key is left unchanged, and an explicit null clears a nullable field (employment_end, salary amounts, tax table and municipality, bank details, contact details, Växa-stöd and jämkning dates). `is_active: true` reactivates a soft-deleted employee, and `is_active: false` deactivates one exactly as DELETE does. Supports ?dry_run=true to validate the merged record without committing. Personnummer changes are NOT permitted via this endpoint: the natural-person identity is immutable post-creation.

**Use when:** You need to change tax configuration, bank details, salary amount, or contact info on an existing employee, or to reactivate an employee that was soft-deleted.
**Do not use for:** Changing personnummer (not supported: create a new employee if the natural-person identity changes, which is a rare edge case).

**Pitfalls:**
- is_active only decides whether the employee is on active rosters and picked up by NEW salary runs. Reactivating does not add the employee to a salary run that already exists: add them to a draft run with POST /salary-runs/{id}/employees. A run also leaves out an employee whose employment_end is before the pay period, active or not.
- personnummer in the body is ignored by this endpoint. To change it you must DELETE and recreate.
- salary_type changes require the matching salary field in the same request: switching to monthly without monthly_salary returns 400.
- A new monthly_salary also reaches the draft salary runs whose payslip still holds the old one; a salary set on a run (PATCH /salary-runs/{id}/employees/{employeeId}) is kept. A correction run keeps the monthly salary its corrected month was paid (set another one on the correction itself), and the hourly_rate and employment_degree the paid run's calculation saved; for a payslip calculated before they were saved they are read from the employee, with a warning.
- A cleared field is checked against the stored row: nulling monthly_salary on a monthly employee, tax_table_number on an A-skatt employee without sidoinkomst, vaxa_stod_start while Växa-stöd is on, or only one of clearing_number/bank_account_number returns 400. To end an ongoing employment set employment_end; to reopen it send employment_end: null.
- tax_table_number changes only take effect on future salary runs; runs already in `review` or beyond use a frozen snapshot.
- extra_tax_amount and extra_tax_percentage are exclusive: setting one while the other is stored returns 400, so send the other as null in the same PATCH. A draft run picks the change up at its next calculation.
- personnel_category (arbetare or tjansteman) is read when a salary run is booked: every unbooked run, including one already approved or paid, books on the new category. A booked run keeps the category it was booked with.
- fora_fok_id (FOK plus six digits, from Fora's Mina sidor) and fora_fok_start_date go together: one without the other returns 400, and so does a code on company_owner or board_member. Changing employment_type away from employee needs fora_fok_id: null in the same PATCH. With a code the employee is in the monthly Fora report (GET /salary/fora-report).
- employee_number (anställningsnummer, 1 to 30 characters) is one per company whatever its case: a number another employee has, active or not, returns 409 EMPLOYEE_NUMBER_TAKEN with details.employee_id. null removes it.
- An enskild firma cannot employ its owner or board: employment_type company_owner or board_member returns 400 VALIDATION_ERROR on employment_type (the owner takes eget uttag, not salary).
- Changing employment_degree on a sammaloneregeln employee returns 400 EMPLOYEE_SAMMALONEREGELN_DEGREE_CHANGED (semesterlagen 16 § second paragraph points 3-4 then calculates holiday pay under procentregeln). Send vacation_rule: "procentregeln" in the same PATCH, or sammaloneregeln_kollektivavtal_confirmed: true when a central kollektivavtal keeps sammalöneregeln (2 a §); the confirmation is recorded in the audit trail. hours_per_week and workdays_per_week do not trigger it.
- regional_support (works only at a fast driftställe in a stödområde) counts the employee in the regionalt stöd avdrag, ruta 471 and 476, in runs calculated while the company has it on. Employee responses do not return it.
- rd_deduction (works with research or development, FoU-avdrag, lag 2023:747) makes every salary run ask whether the month met the conditions; the answer, given per payslip in the app or with accounted_set_rd_deduction_month over MCP, decides the avdrag. Employee responses do not return it.
- sports_compensation (idrottsersättning, SAL 2 kap. 19 § and SFL 10 kap. 4 § 4) is for an idrottsutövare paid by an allmännyttig ideell förening that promotes sport, when the pay of the whole calendar year is expected to stay below half a prisbasbelopp: no skatteavdrag, no avgifter, and the pay is declared in ruta 131. Any other legal form returns 400. A salary run warns when the pay of the year reaches the limit, and keeps warning after the tick is removed until the earlier runs of the year are corrected, because avgifter are then due on them too (SAL 2 kap. 24 §). Employee responses do not return it.
- foreign_social_insurance_from and foreign_social_insurance_to (SAL 1 kap. 3 §) are the first and last day of an A1 certificate: the employee works in Sweden and is insured in another EU or EEA country or Switzerland. An employee has both dates or neither: an update that would leave one without the other returns 400. null on both removes the certificate. Pay for days the certificate covers has no avgifter and ordinary skatteavdrag, and is declared in ruta 131. A payslip that also pays for time it does not cover (a month covered in part, late hours or semesterersättning from before it) carries avgifter in full, and the salary run warns. When the certificate is renewed, change only the end date. Not for a convention where part of the avgifter is paid in Sweden. Employee responses do not return them.
- vaxa_stod_eligible never lowers the arbetsgivaravgifter: from redovisningsperiod 202601 (Lag 2025:1334) the AGI declares the full avgifter and the company applies to Skatteverket for the refund after filing. A salary run paid inside vaxa_stod_start..vaxa_stod_end (end optional; never past the 24th calendar month counted from the start month) notes the expected refund per employee and warns to apply.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  first_name?: string,
  last_name?: string,
  personnummer?: string,
  employee_number?: string | null,
  employment_type?: "employee" | "company_owner" | "board_member",
  personnel_category?: "arbetare" | "tjansteman",
  employment_start?: string,
  employment_end?: string | null,
  employment_degree?: number,
  hours_per_week?: number,
  workdays_per_week?: number,
  salary_type?: "monthly" | "hourly",
  monthly_salary?: number | null,
  hourly_rate?: number | null,
  tax_table_number?: number | null,
  tax_column?: number,
  tax_municipality?: string | null,
  is_sidoinkomst?: boolean,
  f_skatt_status?: "a_skatt" | "f_skatt" | "fa_skatt" | "not_verified",
  clearing_number?: string | null,
  bank_account_number?: string | null,
  vacation_rule?: "procentregeln" | "sammaloneregeln" | "none" | "semesterersattning",
  vacation_days_per_year?: number,
  semestertillagg_rate?: number,
  vacation_pay_rate?: number | null,
  fora_fok_id?: string | null,
  fora_fok_start_date?: string | null,
  email?: string | null,
  phone?: string | null,
  address_line1?: string | null,
  postal_code?: string | null,
  city?: string | null,
  vaxa_stod_eligible?: boolean,
  vaxa_stod_start?: string | null,
  vaxa_stod_end?: string | null,
  jamkning_percentage?: number | null,
  jamkning_valid_from?: string | null,
  jamkning_valid_to?: string | null,
  extra_tax_amount?: number | null,
  extra_tax_percentage?: number | null,
  default_dimensions?: Record<string, string>,
  workplace_street?: string | null,
  workplace_city?: string | null,
  workplace_several?: boolean,
  arbetsstallenummer?: number | null,
  regional_support?: boolean,
  rd_deduction?: boolean,
  sports_compensation?: boolean,
  foreign_social_insurance_from?: string | null,
  foreign_social_insurance_to?: string | null,
  is_active?: boolean,
  sammaloneregeln_kollektivavtal_confirmed?: boolean
}
```

Example request:
```json
{
  "monthly_salary": 38000,
  "tax_municipality": "Göteborg"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    first_name: string,
    last_name: string,
    employment_type: "employee" | "company_owner" | "board_member",
    personnel_category: "arbetare" | "tjansteman",
    employment_start: string,
    employment_end: string | null,
    employment_degree: number,
    hours_per_week: number,
    workdays_per_week: number,
    salary_type: "monthly" | "hourly",
    monthly_salary: number | null,
    hourly_rate: number | null,
    tax_table_number: number | null,
    tax_column: number | null,
    tax_municipality: string | null,
    is_sidoinkomst: boolean,
    f_skatt_status: "a_skatt" | "f_skatt" | "fa_skatt" | "not_verified",
    clearing_number: string | null,
    bank_account_number: string | null,
    vacation_rule: string,
    vacation_days_per_year: number,
    semestertillagg_rate: number,
    vacation_pay_rate: number | null,
    email: string | null,
    phone: string | null,
    address_line1: string | null,
    postal_code: string | null,
    city: string | null,
    employee_number: string | null,
    fora_fok_id: string | null,
    fora_fok_start_date: string | null,
    vaxa_stod_eligible: boolean,
    vaxa_stod_start: string | null,
    vaxa_stod_end: string | null,
    jamkning_percentage: number | null,
    jamkning_valid_from: string | null,
    jamkning_valid_to: string | null,
    extra_tax_amount: number | null,
    extra_tax_percentage: number | null,
    default_dimensions: Record<string, string>,
    is_active: boolean,
    created_at: string,
    updated_at: string,
    personnummer_masked: string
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
    "monthly_salary": 38000
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/employees/{id}`

**Soft-delete an employee.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Sets `is_active=false`. The row is preserved because past salary runs reference it via salary_run_employees and those verifikationer are räkenskapsinformation under BFL 7 kap (BFL retention attaches to the verifikationer themselves, not strictly to the personnummer attribute on the master row). Hard delete is never exposed.

**Use when:** An employee has left the company and should no longer appear in active rosters or default to new salary runs.
**Do not use for:** Reactivating later (PATCH `is_active=true` instead). Hard-deleting (not supported: retention).

**Pitfalls:**
- Idempotent: deleting an already-inactive employee returns 204 No Content (the same as the first call).
- The row is NOT removed from the database: re-creating with the same personnummer returns 409 EMPLOYEE_DUPLICATE_PERSONNUMMER even after soft-delete.
- Past salary runs still reference this employee; their data continues to surface in GET /salary-runs/{id} and SIE exports.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `204`.

---

### `GET /api/v1/companies/{companyId}/employees/{id}/absence`

**List absence days for an employee in a date range.**
`scope:payroll:read · risk:low · idempotent`

Returns per-day absence rows (sick, vacation, vab, ...) between ?from and ?to (inclusive, max 92 days). No cursor pagination: the bounded range is the page. Optional ?type filter.

**Use when:** You need an employee's registered absence: to reconcile with an external time-tracking system, to verify what the salary engine will derive, or to display a calendar.
**Do not use for:** The derived pay impact (karensavdrag, sjuklön lines): that lives on the payslip detail after :calculate. Worked hours for hourly staff: GET /employees/{id}/worked-days. All employees, or only what changed: GET /salary/absence-days.

**Pitfalls:**
- Ranges over 92 days return 400 ABSENCE_RANGE_TOO_LARGE: iterate quarters instead.
- A day can carry multiple rows with different absence_type values (e.g. half-day sick + half-day vab).
- Rows may reference the salary run that consumed them via salary_run_employee_id.
- carried_to_run_id names the later run a late day is carried to: that run deducts it and reports it in its AGI, not the run whose window holds the date.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `from` | query | `string` | yes | YYYY-MM-DD. First day of the range (inclusive). Required. |
| `to` | query | `string` | yes | YYYY-MM-DD. Last day of the range (inclusive), not before from. Required. |
| `type` | query | `"sick" \| "vacation" \| "vab" \| "parental" \| "pregnancy" \| "care_relative" \| "study" \| "unpaid_leave" \| "other_leave"` | no | Only days of this absence type. Default: every type. |

Response `200`:
```ts
{
  data: { salary_absence_day_id: string, absence_date: string, absence_type: "sick" | "vacation" | "vab" | "parental" | "pregnancy" | "care_relative" | "study" | "unpaid_leave" | "other_leave", hours: number, notes: string | null, salary_run_employee_id: string | null, carried_to_run_id: string | null, created_at: string, updated_at: string }[],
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
      "salary_absence_day_id": "abs_91d2…",
      "absence_date": "2026-03-03",
      "absence_type": "sick",
      "hours": 8,
      "notes": null
    }
  ],
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PUT /api/v1/companies/{companyId}/employees/{id}/absence`

**Register absence for an employee over a date range.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Expands [from, to] (max 92 days) to per-day rows and upserts them on the natural key (employee, date, type). Weekends are skipped unless include_weekends=true. Single day = from == to. Idempotent by construction: replaying the same PUT converges on the same rows.

**Use when:** "Anna was sick 2-6 March": one call registers the whole event. Also for pre-cutover history backfill when migrating from another payroll system (any past date is legal; imported sick days feed the karensavdrag lookback).
**Do not use for:** Asking an employer to approve leave: these rows are registered at once. Vacation from the saved, unpaid or advance pool, or without dates: that is a vacation line on the payslip. Editing hours on one existing day inside a range: PUT the single day (from == to) with the new hours.

**Pitfalls:**
- Weekends are skipped by default: pass include_weekends=true for someone who works them. The dates left out are named in meta.warnings (ABSENCE_WEEKENDS_SKIPPED, details.skipped_dates), also when that leaves nothing to register: a sick Saturday answers 200 with count 0. With include_weekends=false sent, only that last case is named.
- Upsert REPLACES the (date, type) rows in the range: hours/notes are overwritten, not merged.
- A day whose combined absence + worked hours exceed 24h returns 409 ABSENCE_HOURS_CONFLICT and the whole range is rejected (atomic).
- Days a salary run that is already calculated (review), approved, paid or booked has read are locked: 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN naming the run (details.salary_run_id, details.status, details.locked_dates, details.reason), nothing written, dry runs included. A run is read through its avvikelseperiod (deviation_period_start..deviation_period_end, NULL = the pay month). Draft runs never lock. Run in review or approved, neither paid nor declared: revert it to draft (POST /salary-runs/{id}/revert, after :unapprove for an approved run) and register the days.
- A day not registered yet on a date a paid, booked or declared run read is a late day (details.reason late_day_needs_later_run): register it on its real date with carried_to_run_id = the next ordinary run that is neither paid nor declared (details.later_salary_run), a draft with the employee on it, paying the employee the same way (monthly or hourly) as the day's own period. That run deducts it, shows the dates on the payslip and reports the frånvarouppgift in its own AGI, the period whose pay the absence reduces (Skatteverket, Teknisk beskrivning 1.1.18.2, 5.6 and 9.3). Do not correct the paid run for it. A correction draft takes late absence only when named, while its period's AGI is not at Skatteverket and the paid run carried a deduction typed by hand for the employee, which the days replace. A wrong carried_to_run_id returns 409 SALARY_REGISTER_LATE_DAY_REFUSED with details.reason.
- A day already registered that a paid or declared run read (details.reason read_by_settled_run) is part of what was paid and is not rewritten: settle a difference with a payslip line on the next run.
- absence_type vacation: the calculation puts the days on the payslip as a vacation line (calculation_source vacation_pay) from this year's paid days (unpaid under vacation_rule semesterersattning, whose vacation pay is already in every salary), priced by the employee's vacation rule. Weekends and public holidays are no vacation days (Semesterlagen 3 a §), and a whole week off counts as the employee's own work week; for staff who work fewer than five days a week, register only days they would have worked. Vacation is whole days: hours_per_day below one scheduled day is 400 ABSENCE_VACATION_WHOLE_DAYS, so omit it. More days than the paid days left are still paid, with a warning on :calculate. Do not also add a vacation line for the same days. On a run with external_pay_lines nothing is derived: send the vacation line.
- Registering absence does not recompute a draft salary run: call POST /salary-runs/{id}/calculate afterwards.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  from: string,
  to: string,
  absence_type: "sick" | "vacation" | "vab" | "parental" | "pregnancy" | "care_relative" | "study" | "unpaid_leave" | "other_leave",
  hours_per_day?: number,
  notes?: string,
  include_weekends?: boolean,
  carried_to_run_id?: string
}
```

Example request:
```json
{
  "from": "2026-03-02",
  "to": "2026-03-03",
  "absence_type": "sick"
}
```

Response `200`:
```ts
{
  data: {
    count: number,
    days: { salary_absence_day_id?: string, absence_date: string, absence_type: "sick" | "vacation" | "vab" | "parental" | "pregnancy" | "care_relative" | "study" | "unpaid_leave" | "other_leave", hours: number, notes?: string | null, salary_run_employee_id?: string | null, carried_to_run_id?: string | null, created_at?: string, updated_at?: string }[]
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
    "count": 2,
    "days": [
      {
        "absence_date": "2026-03-02",
        "absence_type": "sick",
        "hours": 8
      },
      {
        "absence_date": "2026-03-03",
        "absence_type": "sick",
        "hours": 8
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

### `DELETE /api/v1/companies/{companyId}/employees/{id}/absence`

**Delete absence days for an employee in a date range.**
`scope:payroll:write · risk:low · idempotent · dry-run`

Deletes per-day absence rows between ?from and ?to (inclusive), optionally filtered by ?type. Returns deleted_count (200, not 204) so callers can verify how many rows went.

**Use when:** An absence event was registered by mistake or ended early: "Anna came back Thursday, delete Thu-Fri sick days".
**Do not use for:** Correcting hours on a day: PUT the day again instead. Rows a calculated, approved, paid or booked run has already read: the delete is refused (409 SALARY_REGISTER_DATES_LOCKED_BY_RUN).

**Pitfalls:**
- Without ?type, ALL absence types in the range are deleted.
- deleted_count: 0 with a 200 means nothing matched: not an error.
- A row a salary run that is already calculated (review), approved, paid or booked reads is not deleted: 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN naming the run (details.salary_run_id, details.status, details.locked_dates), nothing deleted, dry runs included. The run reads a row through its avvikelseperiod, or, for a late day, because the row is carried to it (carried_to_run_id). Judged by the rows: a range with nothing registered on a locked date is not refused. Draft runs never lock: a late day carried to a draft run can be deleted.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `from` | query | `string` | yes | YYYY-MM-DD. First day of the range (inclusive). Required. |
| `to` | query | `string` | yes | YYYY-MM-DD. Last day of the range (inclusive), not before from. Required. |
| `type` | query | `"sick" \| "vacation" \| "vab" \| "parental" \| "pregnancy" \| "care_relative" \| "study" \| "unpaid_leave" \| "other_leave"` | no | Only days of this absence type. Default: every type. |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: { deleted_count: number },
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
    "deleted_count": 2
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/employees/{id}/benefits`

**List the benefits (förmåner) registered on an employee.**
`scope:payroll:read · risk:low · idempotent`

Returns every benefit row on the employee, active and inactive, newest validity window first (valid_from descending, then created_at). Optional ?active=true|false filter. No cursor pagination: an employee carries a handful of rows.

**Use when:** You need to see which förmåner the salary engine will derive for an employee (bilförmån, kostförmån, cykelförmån, bostad, friskvård, annat), reconcile against an HR system, or find the employee_benefit_id to update or remove.
**Do not use for:** The derived payslip line and its tax effect: that lives on the salary run after :calculate. Standing deductions (bruttolöneavdrag, fackavgift): the recurring-lines register.

**Pitfalls:**
- The monthly förmånsvärde is added to the tax and arbetsgivaravgift basis when a run is calculated (POST /salary-runs/{id}/calculate); it is never paid out.
- A run picks a row up when is_active is true and valid_from <= payment_date <= valid_to (valid_to null = open-ended). A car also counts on a later payment_date in the month of valid_to, unless another car of the employee goes on longer. Other rows outside that window are listed here but derive nothing.
- annual_market_value is populated for bike benefits only (read from the stored calculation inputs); other types carry null.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `active` | query | `"true" \| "false"` | no | true returns only rows with is_active=true, false only inactive rows. Default: both. |

Response `200`:
```ts
{
  data: { employee_benefit_id: string, benefit_type: "bike" | "car" | "meals" | "housing" | "wellness" | "other", description: string, monthly_value: number, annual_market_value: number | null, valid_from: string, valid_to: string | null, is_active: boolean, metadata: Record<string, unknown>, created_at: string, updated_at: string }[],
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
      "employee_benefit_id": "ben_4f2a…",
      "benefit_type": "car",
      "description": "Bilförmån Volvo XC40",
      "monthly_value": 4275,
      "annual_market_value": null,
      "valid_from": "2026-01-01",
      "valid_to": null,
      "is_active": true,
      "metadata": {},
      "created_at": "2026-01-05T09:12:00Z",
      "updated_at": "2026-01-05T09:12:00Z"
    }
  ],
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/employees/{id}/benefits`

**Register a benefit (förmån) on an employee.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Creates a standing monthly förmånsvärde row. benefit_type is one of bike, car, meals, housing, wellness, other. Every type except bike takes monthly_value: the schablon value you already know. bike takes annual_market_value and the server derives monthly_value = max(0, annual_market_value - 3000) / 12 (Skatteverket schablon, 3 000 kr/year tax-free), storing the inputs in metadata. Mandatory Idempotency-Key. Dry-runnable: the preview is the row that would be inserted, with the derived values.

**Use when:** "Anna gets a company car from January": register the schablon value once and every run inside the window derives the line. Also when migrating an employee register from another payroll system.
**Do not use for:** Computing a bilförmån from the car (nybilspris, miljöbil, fordonsskatt): do that with Skatteverket's calculator and send the result. Standing deductions such as a bruttolöneavdrag for the same car: the recurring-lines register. One-off taxable additions: edit the payslip lines on the run.

**Pitfalls:**
- The förmånsvärde is added to the employee's tax and arbetsgivaravgift basis when the run is calculated (POST /salary-runs/{id}/calculate): skatteavdrag and avgifter go up, nothing is paid out. Registering a benefit does not recompute an open run; call :calculate afterwards.
- A run created with external_pay_lines (the payslip comes finished from another system) derives no förmån row: send the förmån as a line on that run. :calculate names a registered benefit the sent lines hold no row of the same type for in its warnings.
- car (bilförmån) is supplied as the monthly schablon value you computed (Skatteverket's bilförmånsberäkning, including miljöbil and 30 000 km reductions); the API does not compute it from the car.
- bike takes annual_market_value, not monthly_value: the server derives the monthly value with the 3 000 kr/year tax-free allowance. A monthly_value sent next to annual_market_value on a bike row is ignored.
- valid_from / valid_to gate which runs pick the row up: a run derives the line when valid_from <= payment_date <= valid_to (valid_to omitted = open-ended). Both dates are inclusive; valid_to before valid_from is 400 VALIDATION_ERROR.
- A car is in the pay of the whole calendar month it ends in (IL 61 kap. 9 §): it also counts on a payment_date after valid_to in the same month, unless another car of the employee goes on longer.
- To stop a benefit that already fed a calculated run, set valid_to: a correction of an earlier month reads the register again and still finds it. With is_active=false, or a DELETE (which keeps and deactivates such a row), that correction is calculated without it. Either way an open run keeps its derived line until POST /salary-runs/{id}/calculate is called again (#2695).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  benefit_type: "bike" | "car" | "meals" | "housing" | "wellness" | "other",
  description: string,
  monthly_value?: number,
  annual_market_value?: number,
  valid_from: string,
  valid_to?: string,
  metadata?: Record<string, unknown>,
  is_active?: boolean
}
```

Example request:
```json
{
  "benefit_type": "bike",
  "description": "Cykelförmån",
  "annual_market_value": 15000,
  "valid_from": "2026-03-01"
}
```

Response `200`:
```ts
{
  data: {
    employee_benefit_id: string,
    benefit_type: "bike" | "car" | "meals" | "housing" | "wellness" | "other",
    description: string,
    monthly_value: number,
    annual_market_value: number | null,
    valid_from: string,
    valid_to: string | null,
    is_active: boolean,
    metadata: Record<string, unknown>,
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
    "employee_benefit_id": "ben_91d2…",
    "benefit_type": "bike",
    "description": "Cykelförmån",
    "monthly_value": 1000,
    "annual_market_value": 15000,
    "valid_from": "2026-03-01",
    "valid_to": null,
    "is_active": true,
    "metadata": {
      "annual_market_value": 15000,
      "annual_taxable": 12000,
      "tax_free_portion": 3000
    },
    "created_at": "2026-02-20T10:00:00Z",
    "updated_at": "2026-02-20T10:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/employees/{id}/benefits/{benefitId}`

**Partially update a benefit (förmån) on an employee.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Patches the supplied fields: description, monthly_value, valid_from, valid_to (null clears it), is_active, metadata, and for bike rows annual_market_value (the server re-derives monthly_value). benefit_type is not patchable: delete and recreate to change the kind. Mandatory Idempotency-Key. Dry-runnable: the preview is the merged row.

**Use when:** The benefit ends (set valid_to), its value was entered wrong, or you want to pause it without losing the row (is_active=false).
**Do not use for:** A new value from a date, such as a car's for a new year: set valid_to on this row and POST a new one from that date, or a correction of an earlier month is calculated with the new value. Changing the benefit kind (delete + create). Editing the derived line on one specific run: edit the payslip line on that run instead, the register stays as is.

**Pitfalls:**
- Idempotency-Key is mandatory; calls without it return 400.
- valid_from and valid_to are checked against the MERGED stored+patched pair: a valid_to-only patch that predates the stored valid_from is 400 VALIDATION_ERROR (field valid_to).
- annual_market_value is accepted on bike rows only (400 otherwise) and overrides any monthly_value in the same body.
- A change to a car that leaves monthly_value alone keeps in metadata.value_saved_at when the value was saved: a run goes by it to say that the value is an earlier year's.
- The förmånsvärde is added to the tax and arbetsgivaravgift basis at :calculate; a change here does not recompute an open run. Call POST /salary-runs/{id}/calculate afterwards.
- A car is in the pay of the whole calendar month it ends in (IL 61 kap. 9 §): it also counts on a payment_date after valid_to in the same month, unless another car of the employee goes on longer.
- To stop a benefit that a calculated run already consumed, set valid_to: a correction of an earlier month reads the register again and still finds it. With is_active=false, or a DELETE (which keeps and deactivates such a row), that correction is calculated without it. Either way an open run keeps its derived line until POST /salary-runs/{id}/calculate is called again (#2695).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `benefitId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  description?: string,
  monthly_value?: number,
  annual_market_value?: number,
  valid_from?: string,
  valid_to?: string | null,
  metadata?: Record<string, unknown>,
  is_active?: boolean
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
    employee_benefit_id: string,
    benefit_type: "bike" | "car" | "meals" | "housing" | "wellness" | "other",
    description: string,
    monthly_value: number,
    annual_market_value: number | null,
    valid_from: string,
    valid_to: string | null,
    is_active: boolean,
    metadata: Record<string, unknown>,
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
    "employee_benefit_id": "ben_4f2a…",
    "benefit_type": "car",
    "description": "Bilförmån Volvo XC40",
    "monthly_value": 4275,
    "annual_market_value": null,
    "valid_from": "2026-01-01",
    "valid_to": "2026-06-30",
    "is_active": true,
    "metadata": {
      "value_saved_at": "2026-01-05T09:12:00Z"
    },
    "created_at": "2026-01-05T09:12:00Z",
    "updated_at": "2026-06-02T14:40:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/employees/{id}/benefits/{benefitId}`

**Remove a benefit (förmån) from an employee.**
`scope:payroll:write · risk:medium · idempotent · dry-run`

Removes the benefit from the employee, the same operation the dashboard performs. A row that no payslip line derives from is hard-deleted; a row that a calculated run already derived a line from is kept and switched off (is_active=false) so the line keeps its provenance. Answers 200 with the outcome, 404 NOT_FOUND when no such row exists on the employee. Mandatory Idempotency-Key. Dry-runnable: the preview is the row that would be removed.

**Use when:** A benefit was registered by mistake. If it has been used by a calculated run it is deactivated rather than deleted.
**Do not use for:** Ending a benefit, also one that has ended already: PATCH valid_to, so that a correction of a month it was in still has it. Removing the derived line from one run: edit that run's payslip lines.

**Pitfalls:**
- Idempotency-Key is mandatory.
- Answers 200 with { employee_benefit_id, deleted, deactivated }. A benefit that a payslip line already derives from is never hard-deleted: it is kept and switched off (deleted=false, deactivated=true), so the chain from a booked verifikat back to its förmån stays intact (BFL 5 kap 6-7 §). A second DELETE of a gone id returns 404 NOT_FOUND; a second DELETE of a deactivated row answers deactivated=true again.
- Removing or deactivating a benefit does not recompute an open run: the derived line stays on a draft run until POST /salary-runs/{id}/calculate is called again, which drops it (#2695). A booked run is never changed, but a correction of it is calculated without the removed benefit, and its warnings say so.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `benefitId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: { employee_benefit_id: string, deleted: boolean, deactivated: boolean },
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
    "employee_benefit_id": "ben_9c2e…",
    "deleted": true,
    "deactivated": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/employees/{id}/opening-balances`

**Get an employee's payroll cutover opening balances.**
`scope:payroll:read · risk:low · idempotent`

Returns the opening balances set for a mid-year migration (YTD gross/tax/net, the five vacation pools Betalda/Sparade per år/Obetalda/Förskott/Extra betalda with their as-of date, opening semesterlöneskuld and förskottsskuld, karens adjustment) plus the lock state: locked=true once the employee has a booked salary run. ytd_net is null when the previous system could not export historical net pay.

**Use when:** Verifying cutover state before the first calculated run, or checking whether balances can still be edited (locked=false).
**Do not use for:** The live vacation liability (GET /reports/vacation-liability includes the opening terms). Pre-cutover absence history: GET /employees/{id}/absence.

**Pitfalls:**
- 404 NOT_FOUND when no opening balances have been set: distinct from an all-zeros row.
- locked_by_run_id names the booked run that froze the row; correcting that run unlocks it.
- advance_only=true: the row was added after the first booked run and holds only the förskott pool and the förskottsskuld; every other figure reads as no cutover.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    employee_opening_balances_id: string | null,
    employee_id: string,
    cutover_date: string,
    ytd_gross: number,
    ytd_tax: number,
    ytd_net: number | null,
    vacation_paid_days_remaining: number,
    vacation_days_taken_this_year: number,
    vacation_saved_days_by_year: Record<string, number>,
    opening_semester_liability: number,
    opening_semester_liability_avgifter: number,
    karens_periods_adjustment: number,
    vacation_as_of_date: string | null,
    vacation_unpaid_days_remaining: number,
    vacation_advance_days_remaining: number,
    vacation_extra_paid_days_remaining: number,
    opening_advance_vacation_debt: number,
    advance_only: boolean,
    locked: boolean,
    locked_by_run_id: string | null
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
    "employee_id": "emp_77b2…",
    "cutover_date": "2026-07-01",
    "ytd_gross": 210000,
    "vacation_paid_days_remaining": 12.5,
    "locked": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PUT /api/v1/companies/{companyId}/employees/{id}/opening-balances`

**Set an employee's payroll cutover opening balances.**
`scope:payroll:write · risk:medium · idempotent · dry-run · reversible`

Full-replace upsert of the cutover state: YTD gross/tax/net for the cutover year, the vacation pools in the previous system's own terms (vacation_paid_days_remaining = Betalda, vacation_saved_days_by_year = Sparade per år, vacation_unpaid_days_remaining = Obetalda, vacation_advance_days_remaining = Förskott, vacation_extra_paid_days_remaining = Extra betalda), paid days already taken this vacation year, vacation_as_of_date (the day those pools are struck per), opening semesterlöneskuld SEK (+avgifter), opening_advance_vacation_debt (förskottsskuld SEK), and karens periods not covered by imported absence rows. cutover_date must be the first of a month in the current or previous year, on/after employment_start (an advance_only row: on/after the first of its month); the stored row of a locked employee keeps its date.

**Use when:** Onboarding one employee during a mid-year migration from Fortnox/Azets/Visma/etc. For whole-company onboarding, prefer the bulk PUT /employees/opening-balances.
**Do not use for:** SIE opening balances on the LEDGER (2920/2940 arrive via the SIE import). Ongoing sick cases: import pre-cutover days via PUT /employees/{id}/absence instead.

**Pitfalls:**
- Full replace: omitted numeric fields reset to 0 (their defaults) and an omitted vacation_as_of_date resets to null. Send the complete state every time.
- vacation_as_of_date defaults to the day before cutover_date. Booked runs whose avvikelseperiod ends on or before it are treated as already inside the balance and not deducted again, so with salary_deviation_period = previous_month send the last day BEFORE the month the first run deducts (cutover 2026-09-01, first run deducts August: send 2026-07-31) or August's leave is never deducted.
- ytd_net: send null when the previous system cannot export historical net pay; the payslip prints "Underlag saknas" instead of a false 0. Never send gross minus tax as net.
- Once the employee has a booked run only vacation_advance_days_remaining and opening_advance_vacation_debt can change: send every other field as stored, or 409 OPENING_BALANCES_LOCKED names the ones that differ. Correcting that run unlocks everything.
- An employee with a booked run and no row gets an advance_only row holding just the förskott pool and the förskottsskuld (every other field 0, null or {}). Its cutover_date picks the vacation year the förskott belongs to: every Förskott vacation line booked in that year counts against the pool.
- The opening liability and the förskottsskuld are NOT booked by Accounted: they only feed the vacation-liability report (the förskottsskuld as its own row, subtracted from the net liability).
- Extra betalda join the paid pool: the ledger's entitled days = Betalda + Extra betalda + days already taken. Obetalda lapse at the vacation-year close. Förskott days taken do not reduce the next year's paid days (Semesterlagen 7 §); the pool reads 0 after the year closes.
- YTD affects payslip display and reports only; per-month tax and avgifter caps never read it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  cutover_date: string,
  ytd_gross?: number,
  ytd_tax?: number,
  ytd_net?: number | null,
  vacation_paid_days_remaining?: number,
  vacation_days_taken_this_year?: number,
  vacation_saved_days_by_year?: Record<string, number>,
  opening_semester_liability?: number,
  opening_semester_liability_avgifter?: number,
  karens_periods_adjustment?: number,
  vacation_as_of_date?: string | null,
  vacation_unpaid_days_remaining?: number,
  vacation_advance_days_remaining?: number,
  vacation_extra_paid_days_remaining?: number,
  opening_advance_vacation_debt?: number
}
```

Example request:
```json
{
  "cutover_date": "2026-09-01",
  "ytd_gross": 280000,
  "ytd_tax": 64000,
  "ytd_net": 216000,
  "vacation_as_of_date": "2026-07-31",
  "vacation_paid_days_remaining": 12.5,
  "vacation_days_taken_this_year": 10,
  "vacation_extra_paid_days_remaining": 2,
  "vacation_saved_days_by_year": {
    "2025": 5
  },
  "vacation_unpaid_days_remaining": 0,
  "vacation_advance_days_remaining": 3,
  "opening_semester_liability": 42000,
  "opening_semester_liability_avgifter": 13196.4,
  "opening_advance_vacation_debt": 4500,
  "karens_periods_adjustment": 1
}
```

Response `200`:
```ts
{
  data: {
    employee_opening_balances_id: string | null,
    employee_id: string,
    cutover_date: string,
    ytd_gross: number,
    ytd_tax: number,
    ytd_net: number | null,
    vacation_paid_days_remaining: number,
    vacation_days_taken_this_year: number,
    vacation_saved_days_by_year: Record<string, number>,
    opening_semester_liability: number,
    opening_semester_liability_avgifter: number,
    karens_periods_adjustment: number,
    vacation_as_of_date: string | null,
    vacation_unpaid_days_remaining: number,
    vacation_advance_days_remaining: number,
    vacation_extra_paid_days_remaining: number,
    opening_advance_vacation_debt: number,
    advance_only: boolean,
    locked: boolean,
    locked_by_run_id: string | null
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
    "employee_id": "emp_77b2…",
    "cutover_date": "2026-07-01",
    "locked": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/employees/{id}/recurring-lines`

**List recurring payslip lines for an employee.**
`scope:payroll:read · risk:low · idempotent`

Returns the employee's standing monthly payslip rows (gross and net deductions such as a benefit bike bruttolöneavdrag, a union fee, or a net deduction for a benefit the employee pays for, and text rows explaining the payslip), newest valid_from first. Both active and deactivated lines are returned unless ?active filters them.

**Use when:** You need to see what the salary engine will derive for an employee every month, to reconcile with an HR system, or to find the employee_recurring_line_id to update or delete.
**Do not use for:** The derived payslip rows of one run: those are on the salary run detail after :calculate. Taxable benefits in kind (bilförmån, kostförmån): use the employee benefits endpoints.

**Pitfalls:**
- Rows are re-derived on every :calculate for runs whose payment_date falls inside valid_from..valid_to (valid_to null = open-ended). Hand edits to a derived payslip row are overwritten by the next :calculate. A run created with external_pay_lines derives no row from this register: send the line on that run (:calculate names a registered line the sent lines hold no row of the same type for in its warnings).
- The amount follows the item type: a deduction is negative (e.g. -670.17 for a benefit bike bruttolöneavdrag), and a text row (item_type text) has none: omit amount (0 is accepted) and put the words in description, e.g. how the salary is built up. The API rejects the wrong sign, or an amount on a text row, with 400 VALIDATION_ERROR on field amount.
- Recurring additions (a personligt tillägg next to Grundlön, a cash allowance) are not supported: proration, absence deductions, sjuklön, semestertillägg and the OB rate read only monthly_salary, so a standing tillägg row would be paid in full through sick leave. Put a standing raise on the employee's monthly_salary and explain the split with a text row.
- account_number overrides the default BAS account for the derived payslip row; null lets the engine use its item-type mapping. A text row has no account: account_number is ignored.
- Draft-only per-run edits (a one-off change on one payslip) still go through the salary-runs lines endpoints, not through recurring lines.
- Deactivated lines (is_active=false) are listed too: a line that a booked run derived from cannot be deleted, only deactivated, so history keeps it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `active` | query | `"true" \| "false"` | no | true returns active lines only, false deactivated lines only. Default: every line. |

Response `200`:
```ts
{
  data: { employee_recurring_line_id: string, item_type: "gross_deduction_pension" | "gross_deduction_other" | "net_deduction_union" | "net_deduction_benefit_payment" | "net_deduction_other" | "text", description: string, amount: number, account_number: string | null, valid_from: string, valid_to: string | null, is_active: boolean, metadata: Record<string, unknown>, created_at: string, updated_at: string }[],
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
      "employee_recurring_line_id": "erl_5b1c…",
      "item_type": "gross_deduction_other",
      "description": "Förmånscykel bruttolöneavdrag",
      "amount": -670.17,
      "account_number": null,
      "valid_from": "2026-01-01",
      "valid_to": null,
      "is_active": true,
      "metadata": {}
    }
  ],
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/employees/{id}/recurring-lines`

**Create a recurring payslip line for an employee.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Adds a standing monthly payslip row. From the next :calculate on, every salary run whose payment_date falls inside valid_from..valid_to derives a payslip line from it, with flags (taxable, avgift basis, gross vs net deduction) fixed by item_type. Amounts are kept to whole öre. A text row (item_type text) carries words only (no amount, account or flags) and is printed under the base salary on every payslip, without reaching tax, AGI or the booking. Requires an Idempotency-Key header.

**Use when:** An employee starts a benefit bike bruttolöneavdrag, a union fee, a monthly net deduction for a benefit they pay for, or any other deduction that repeats every month until further notice; or every payslip should explain how the salary is built up (item_type text).
**Do not use for:** One-off deductions on a single payslip: add a line on the salary run instead. Additions (a personligt tillägg, a monthly allowance paid in cash): not supported as recurring lines; a standing raise goes on monthly_salary (PATCH /employees/{id}) and a one-off addition on the salary run. Taxable benefits in kind: use the employee benefits endpoints.

**Pitfalls:**
- Rows are re-derived on every :calculate for runs whose payment_date falls inside valid_from..valid_to (valid_to null = open-ended). Hand edits to a derived payslip row are overwritten by the next :calculate. A run created with external_pay_lines derives no row from this register: send the line on that run (:calculate names a registered line the sent lines hold no row of the same type for in its warnings).
- The amount follows the item type: a deduction is negative (e.g. -670.17 for a benefit bike bruttolöneavdrag), and a text row (item_type text) has none: omit amount (0 is accepted) and put the words in description, e.g. how the salary is built up. The API rejects the wrong sign, or an amount on a text row, with 400 VALIDATION_ERROR on field amount.
- Recurring additions (a personligt tillägg next to Grundlön, a cash allowance) are not supported: proration, absence deductions, sjuklön, semestertillägg and the OB rate read only monthly_salary, so a standing tillägg row would be paid in full through sick leave. Put a standing raise on the employee's monthly_salary and explain the split with a text row.
- account_number overrides the default BAS account for the derived payslip row; null lets the engine use its item-type mapping. A text row has no account: account_number is ignored.
- Draft-only per-run edits (a one-off change on one payslip) still go through the salary-runs lines endpoints, not through recurring lines.
- valid_to must be on or after valid_from (inclusive); omit it for an open-ended line.
- Creating a line does not recompute an open salary run: call POST /salary-runs/{id}/calculate afterwards.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  item_type: "gross_deduction_pension" | "gross_deduction_other" | "net_deduction_union" | "net_deduction_benefit_payment" | "net_deduction_other" | "text",
  description: string,
  amount?: number,
  account_number?: string,
  benefit_type?: "bike" | "car" | "meals" | "housing" | "wellness" | "other",
  valid_from: string,
  valid_to?: string,
  metadata?: Record<string, unknown>,
  is_active?: boolean
}
```

Example request:
```json
{
  "item_type": "gross_deduction_other",
  "description": "Förmånscykel bruttolöneavdrag",
  "amount": -670.17,
  "valid_from": "2026-01-01"
}
```

Response `200`:
```ts
{
  data: {
    employee_recurring_line_id: string,
    item_type: "gross_deduction_pension" | "gross_deduction_other" | "net_deduction_union" | "net_deduction_benefit_payment" | "net_deduction_other" | "text",
    description: string,
    amount: number,
    account_number: string | null,
    valid_from: string,
    valid_to: string | null,
    is_active: boolean,
    metadata: Record<string, unknown>,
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
    "employee_recurring_line_id": "erl_5b1c…",
    "item_type": "gross_deduction_other",
    "description": "Förmånscykel bruttolöneavdrag",
    "amount": -670.17,
    "account_number": null,
    "valid_from": "2026-01-01",
    "valid_to": null,
    "is_active": true,
    "metadata": {}
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/employees/{id}/recurring-lines/{lineId}`

**Update a recurring payslip line.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Patches description, amount, account_number, valid_from, valid_to, is_active or metadata on a recurring line. The amount sign is re-checked against the stored item_type and the validity period against the merged (stored + patched) dates. A text row keeps no amount (anything but 0 is refused) and no account (account_number is ignored). item_type cannot change: delete and recreate instead. Requires an Idempotency-Key header.

**Use when:** The monthly deduction changed (new bike lease amount), the line ends on a known date (set valid_to), or it should pause without losing history (is_active=false).
**Do not use for:** Changing the kind of line (gross to net deduction): DELETE and POST a new one. Fixing one payslip only: edit the salary run line instead.

**Pitfalls:**
- Rows are re-derived on every :calculate for runs whose payment_date falls inside valid_from..valid_to (valid_to null = open-ended). Hand edits to a derived payslip row are overwritten by the next :calculate.
- The amount follows the item type: a deduction is negative (e.g. -670.17 for a benefit bike bruttolöneavdrag), and a text row (item_type text) has none: omit amount (0 is accepted) and put the words in description, e.g. how the salary is built up. The API rejects the wrong sign, or an amount on a text row, with 400 VALIDATION_ERROR on field amount.
- Recurring additions (a personligt tillägg next to Grundlön, a cash allowance) are not supported: proration, absence deductions, sjuklön, semestertillägg and the OB rate read only monthly_salary, so a standing tillägg row would be paid in full through sick leave. Put a standing raise on the employee's monthly_salary and explain the split with a text row.
- account_number overrides the default BAS account for the derived payslip row; null lets the engine use its item-type mapping. A text row has no account: account_number is ignored.
- Draft-only per-run edits (a one-off change on one payslip) still go through the salary-runs lines endpoints, not through recurring lines.
- A patch that leaves valid_to before valid_from on the merged row is rejected with 400 VALIDATION_ERROR on field valid_to; send valid_to: null to make the line open-ended again.
- Runs already calculated keep their derived rows until they are recalculated; booked runs are never touched.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `lineId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  description?: string,
  amount?: number,
  account_number?: string | null,
  benefit_type?: "bike" | "car" | "meals" | "housing" | "wellness" | "other" | null,
  valid_from?: string,
  valid_to?: string | null,
  metadata?: Record<string, unknown>,
  is_active?: boolean
}
```

Example request:
```json
{
  "amount": -700,
  "valid_to": "2026-12-31"
}
```

Response `200`:
```ts
{
  data: {
    employee_recurring_line_id: string,
    item_type: "gross_deduction_pension" | "gross_deduction_other" | "net_deduction_union" | "net_deduction_benefit_payment" | "net_deduction_other" | "text",
    description: string,
    amount: number,
    account_number: string | null,
    valid_from: string,
    valid_to: string | null,
    is_active: boolean,
    metadata: Record<string, unknown>,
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
    "employee_recurring_line_id": "erl_5b1c…",
    "item_type": "gross_deduction_other",
    "description": "Förmånscykel bruttolöneavdrag",
    "amount": -700,
    "account_number": null,
    "valid_from": "2026-01-01",
    "valid_to": "2026-12-31",
    "is_active": true,
    "metadata": {}
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/employees/{id}/recurring-lines/{lineId}`

**Delete a recurring payslip line, or deactivate it if a run already used it.**
`scope:payroll:write · risk:low · idempotent · dry-run`

Removes the line when no salary run has derived a payslip row from it. Once a run has (the derived row references the line), the database refuses the delete and the line is deactivated instead (is_active=false): the payslip row keeps its provenance, the next :calculate of a draft run drops the derived row, and nothing is re-derived. Returns 200 with deleted: true or deleted: false + deactivated: true so the caller knows which happened. Requires an Idempotency-Key header.

**Use when:** The deduction ends and there is no end date to keep (a union fee stops, the bike lease is returned), or the line was created by mistake.
**Do not use for:** Ending a line on a future date: PATCH valid_to instead, so the remaining months still derive. Removing a derived row from one draft payslip: DELETE the salary run line.

**Pitfalls:**
- Rows are re-derived on every :calculate for runs whose payment_date falls inside valid_from..valid_to (valid_to null = open-ended). Hand edits to a derived payslip row are overwritten by the next :calculate.
- The amount follows the item type: a deduction is negative (e.g. -670.17 for a benefit bike bruttolöneavdrag), and a text row (item_type text) has none: omit amount (0 is accepted) and put the words in description, e.g. how the salary is built up. The API rejects the wrong sign, or an amount on a text row, with 400 VALIDATION_ERROR on field amount.
- Recurring additions (a personligt tillägg next to Grundlön, a cash allowance) are not supported: proration, absence deductions, sjuklön, semestertillägg and the OB rate read only monthly_salary, so a standing tillägg row would be paid in full through sick leave. Put a standing raise on the employee's monthly_salary and explain the split with a text row.
- account_number overrides the default BAS account for the derived payslip row; null lets the engine use its item-type mapping. A text row has no account: account_number is ignored.
- Draft-only per-run edits (a one-off change on one payslip) still go through the salary-runs lines endpoints, not through recurring lines.
- deleted: false with deactivated: true is a success, not an error: a run already derived from the line, so it is kept for history and switched off.
- A lineId under another employee or company answers 404 NOT_FOUND.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `lineId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: { employee_recurring_line_id: string, deleted: boolean, deactivated?: true },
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
    "employee_recurring_line_id": "erl_5b1c…",
    "deleted": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/employees/{id}/vacation-balance`

**Get an employee's current vacation balance.**
`scope:payroll:read · risk:low · idempotent`

Returns the open vacation-ledger row (recomputed on every booking): entitled/taken/remaining paid days, sparade dagar still held per origin year (Semesterlagen 5-year rule; saved_days_taken shows what saved vacation lines consumed this year), the unpaid (Obetalda) and advance (Förskott) pools from the cutover import, forced-payout days from expired savings, and a computed SEK estimate of the individual semesterlöneskuld.

**Use when:** Answering "how many vacation days does Anna have left", pre-payroll review, or preparing the year-close.
**Do not use for:** The company-wide liability report: GET /reports/vacation-liability. Closing the year: POST /salary/vacation-year-close.

**Pitfalls:**
- 404 VACATION_BALANCE_NOT_FOUND until the first booking (or year-close) touches the employee: the ledger seeds lazily.
- remaining_days can go negative if more days were taken than entitled: surface it, do not clamp.
- The days are paid semesterdagar. remaining_days_off is the days the employee can still take off: equal to remaining_days at five workdays a week or more, fewer below (25 paid days are 20 days off at four days a week, Semesterlagen 12 a §).
- The SEK estimate uses the year-close day valuation (simplified BFNAR 2016:10); the booked 2920 is reconciled only at year-close.
- unpaid_days and advance_days are the cutover pools minus unpaid/advance vacation lines in booked runs; both read 0 for companies that never loaded categorized balances and outside the cutover year (unpaid days lapse at close, förskott is a one-time grant).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    employee_vacation_balance_id: string,
    employee_id: string,
    vacation_year_start: string,
    entitled_days: number,
    accrued_days: number,
    taken_days: number,
    remaining_days: number,
    remaining_days_off: number,
    saved_days: Record<string, number>,
    saved_days_total: number,
    saved_days_taken: Record<string, number>,
    unpaid_days: number,
    advance_days: number,
    forced_payout_days: number,
    estimated_liability_sek: number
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
    "employee_id": "emp_77b2…",
    "vacation_year_start": "2026-01-01",
    "entitled_days": 25,
    "taken_days": 10,
    "remaining_days": 15,
    "saved_days": {
      "2025": 5
    },
    "saved_days_total": 5,
    "estimated_liability_sek": 31151.4
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/employees/{id}/worked-days`

**List worked days (hours per date) for an employee in a date range.**
`scope:payroll:read · risk:low · idempotent`

Returns the per-day worked-hours rows (tidrapport) between ?from and ?to (inclusive, max 92 days): hours, the shifts worked when the times are known, and notes. No cursor pagination: the bounded range is the page.

**Use when:** You need what is registered for an hourly employee before running payroll, to reconcile with an external time-tracking system, or to verify the hours the salary engine will pick up.
**Do not use for:** Absence (sick, vab, parental): GET /employees/{id}/absence. The derived pay (hourly gross, OB lines): that lives on the run after POST /salary-runs/{id}/calculate. All employees, or only what changed: GET /salary/worked-days.

**Pitfalls:**
- Ranges over 92 days return 400 VALIDATION_ERROR with details.max_days = 92: iterate quarters instead.
- POST /salary-runs/{id}/calculate reads these rows by the run's deviation window (deviation_period_start..deviation_period_end), not the pay month: register hours on the dates they were worked and check the run's window.
- One row per date: a day with a break or with two shifts is ONE row with the hours together and each shift in shifts. start_time and end_time are then the first start and the last end.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `from` | query | `string` | yes | YYYY-MM-DD. First day of the range (inclusive). Required. |
| `to` | query | `string` | yes | YYYY-MM-DD. Last day of the range (inclusive), not before from. Required. |

Response `200`:
```ts
{
  data: { salary_worked_day_id: string, work_date: string, hours: number, start_time: string | null, end_time: string | null, shifts: { start_time: string, end_time: string }[], notes: string | null, carried_to_run_id: string | null, created_at: string, updated_at: string }[],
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
      "salary_worked_day_id": "wd_91d2…",
      "work_date": "2026-03-07",
      "hours": 8,
      "start_time": "12:00:00",
      "end_time": "21:00:00",
      "shifts": [
        {
          "start_time": "12:00:00",
          "end_time": "16:00:00"
        },
        {
          "start_time": "17:00:00",
          "end_time": "21:00:00"
        }
      ],
      "notes": null
    }
  ],
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PUT /api/v1/companies/{companyId}/employees/{id}/worked-days`

**Register worked hours per day for an employee (bulk upsert).**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Upserts 1..92 explicit per-day rows on the natural key (employee, work_date) in one atomic statement. A date already registered is overwritten with the new hours, times and notes (omitted optional fields are cleared, not carried forward). Idempotent by construction: replaying the same PUT converges on the same rows. Each work_date may appear once per request.

**Use when:** An external time-tracking or payroll system pushes an hourly employee's tidrapport for a period, including when each shift started and ended for OB (obekväm arbetstid) premiums, before the salary run is calculated.
**Do not use for:** Absence: PUT /employees/{id}/absence. Monthly-salaried staff without OB rules: their gross comes from the employee profile, not from this register.

**Pitfalls:**
- POST /salary-runs/{id}/calculate reads these rows by the run's deviation window (deviation_period_start..deviation_period_end), not the pay month: register the hours on the dates they were actually worked, and check the run's window before calculating.
- For hourly employees the run's gross is derived from these rows (hourly_rate x sum(hours)): PATCH /salary-runs/{id}/employees/{employeeId} monthly_salary is irrelevant for them.
- The times decide the OB and overtime premiums (GET /salary/premium-rules), hours decide the hourly pay. A break: send the shift before it and the shift after it in shifts, and the time between them gets no premium. Two shifts on a date go in shifts the same way.
- No premium is paid for more than hours, nor for hours the times do not cover. Times longer than hours hold a break: the premium is counted as if it was taken when the premium was lowest. Times shorter than hours leave the rest without a premium. POST /salary-runs/{id}/calculate names the day in warnings when the two differ by at least 15 minutes and the premium depends on it.
- A day without times is priced as 08:00-17:00, so an evening or a night earns no premium. On a date with a premium between 08:00 and 17:00, such as a Saturday, it gets that premium for at most hours and is named in the same warnings. A date with one premium around the clock, such as a Sunday, needs no times: all its hours get it.
- Times are Swedish time, HH:MM or HH:MM:SS, and are answered as HH:MM:SS. An end_time at or before its start_time is the next day, and work past midnight stays on the work_date it started.
- Worked hours plus absence hours on one date may not exceed 24 (DB trigger, shared with absence): the whole PUT is rejected with 409 ABSENCE_HOURS_CONFLICT, nothing is written.
- Days a salary run that is already calculated (review), approved, paid or booked has read are locked: 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN naming the run (details.salary_run_id, details.status, details.locked_dates, details.reason), nothing written, dry runs included. A run is read through its avvikelseperiod (deviation_period_start..deviation_period_end, NULL = the pay month). Draft runs never lock. Run in review or approved, neither paid nor declared: revert it to draft (POST /salary-runs/{id}/revert, after :unapprove for an approved run) and register the hours.
- Hours not registered yet on a date a paid, booked or declared run read are a late day (details.reason late_day_needs_later_run): register them on their real date with carried_to_run_id = the next ordinary run that is neither paid nor declared (details.later_salary_run), a draft with the employee on it, paid hourly as their own period was. That run pays them on top of its own period's hours and names the dates on the payslip. Do not correct the paid run for them: a correction run never takes late hours. A wrong carried_to_run_id returns 409 SALARY_REGISTER_LATE_DAY_REFUSED with details.reason.
- A day already registered that a paid or declared run read (details.reason read_by_settled_run) is part of what was paid and is not rewritten: pay a difference with a payslip line on the next run.
- Registering hours does not recompute a draft salary run: call POST /salary-runs/{id}/calculate afterwards.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  days: { work_date: string, hours?: number, start_time?: string | null, end_time?: string | null, shifts?: { start_time: string, end_time: string }[], notes?: string | null }[],
  carried_to_run_id?: string
}
```

Example request:
```json
{
  "days": [
    {
      "work_date": "2026-03-02",
      "hours": 8,
      "start_time": "22:00",
      "end_time": "06:00"
    },
    {
      "work_date": "2026-03-07",
      "hours": 8,
      "shifts": [
        {
          "start_time": "12:00",
          "end_time": "16:00"
        },
        {
          "start_time": "17:00",
          "end_time": "21:00"
        }
      ]
    },
    {
      "work_date": "2026-03-09",
      "hours": 4,
      "notes": "Halvdag"
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    count: number,
    days: { salary_worked_day_id?: string, work_date: string, hours: number, start_time: string | null, end_time: string | null, shifts: { start_time: string, end_time: string }[], notes: string | null, carried_to_run_id: string | null, created_at?: string, updated_at?: string }[]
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
    "count": 3,
    "days": [
      {
        "salary_worked_day_id": "wd_91d2…",
        "work_date": "2026-03-02",
        "hours": 8,
        "start_time": "22:00:00",
        "end_time": "06:00:00",
        "shifts": [
          {
            "start_time": "22:00:00",
            "end_time": "06:00:00"
          }
        ],
        "notes": null
      },
      {
        "salary_worked_day_id": "wd_4c0a…",
        "work_date": "2026-03-07",
        "hours": 8,
        "start_time": "12:00:00",
        "end_time": "21:00:00",
        "shifts": [
          {
            "start_time": "12:00:00",
            "end_time": "16:00:00"
          },
          {
            "start_time": "17:00:00",
            "end_time": "21:00:00"
          }
        ],
        "notes": null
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

### `DELETE /api/v1/companies/{companyId}/employees/{id}/worked-days`

**Delete worked days for an employee in a date range.**
`scope:payroll:write · risk:low · idempotent · dry-run`

Deletes the per-day worked-hours rows between ?from and ?to (inclusive). Returns deleted_count (200, not 204) so callers can verify how many rows went. Single day = from == to.

**Use when:** Hours were pushed for the wrong employee or the wrong dates, or a time-tracking re-sync needs a clean period before a fresh PUT.
**Do not use for:** Correcting hours on a day: PUT the day again instead. Rows a calculated, approved, paid or booked run has already read: the delete is refused (409 SALARY_REGISTER_DATES_LOCKED_BY_RUN).

**Pitfalls:**
- deleted_count: 0 with a 200 means nothing matched: not an error.
- A row a salary run that is already calculated (review), approved, paid or booked reads is not deleted: 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN naming the run (details.salary_run_id, details.status, details.locked_dates), nothing deleted, dry runs included. The run reads a row through its avvikelseperiod, or, for a late day, because the row is carried to it (carried_to_run_id). Judged by the rows: a range with nothing registered on a locked date is not refused. Draft runs never lock: a late day carried to a draft run can be deleted.
- Hours a draft run has already summed stay in the run until POST /salary-runs/{id}/calculate is called again.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `from` | query | `string` | yes | YYYY-MM-DD. First day of the range (inclusive). Required. |
| `to` | query | `string` | yes | YYYY-MM-DD. Last day of the range (inclusive), not before from. Required. |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: { deleted_count: number },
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
    "deleted_count": 2
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PUT /api/v1/companies/{companyId}/employees/opening-balances`

**Bulk-set payroll cutover opening balances (atomic).**
`scope:payroll:write · risk:medium · idempotent · dry-run · reversible`

Upserts opening balances for up to 200 employees in one call. Validation is all-or-nothing: any invalid item (unknown/inactive employee, cutover before employment_start, a change other than the förskott pool and the förskottsskuld for an employee with a booked run) fails the WHOLE request with a per-item error list and zero writes.

**Use when:** Onboarding a whole company mid-year from another payroll system: one call per migration file instead of N sequential PUTs.
**Do not use for:** Single-employee corrections after go-live: PUT /employees/{id}/opening-balances. Ledger opening balances (SIE import).

**Pitfalls:**
- Atomic: one bad item fails everything. The error details carry item_errors[{index, employee_id, code, message}]: fix and resubmit the full set.
- Full replace per employee: resubmitting with fewer fields resets the omitted ones to 0 (vacation_as_of_date to null).
- Duplicate employee_id within items is rejected outright.
- Vacation pools map one to one onto Fortnox/Azets: vacation_paid_days_remaining = Betalda, vacation_saved_days_by_year = Sparade per år, vacation_unpaid_days_remaining = Obetalda, vacation_advance_days_remaining = Förskott, vacation_extra_paid_days_remaining = Extra betalda; opening_advance_vacation_debt is the förskottsskuld in SEK.
- vacation_as_of_date is the day the pools are struck per (default: the day before cutover_date). Under salary_deviation_period = previous_month the first run deducts the month before cutover, so send the last day before that month or its leave is treated as already deducted.
- ytd_net: null when the previous system cannot export historical net pay (payslip prints "Underlag saknas"); never gross minus tax.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  items: { employee_id: string, cutover_date: string, ytd_gross?: number, ytd_tax?: number, ytd_net?: number | null, vacation_paid_days_remaining?: number, vacation_days_taken_this_year?: number, vacation_saved_days_by_year?: Record<string, number>, opening_semester_liability?: number, opening_semester_liability_avgifter?: number, karens_periods_adjustment?: number, vacation_as_of_date?: string | null, vacation_unpaid_days_remaining?: number, vacation_advance_days_remaining?: number, vacation_extra_paid_days_remaining?: number, opening_advance_vacation_debt?: number }[]
}
```

Example request:
```json
{
  "items": [
    {
      "employee_id": "emp_77b2…",
      "cutover_date": "2026-09-01",
      "ytd_gross": 280000,
      "ytd_tax": 64000,
      "ytd_net": null,
      "vacation_as_of_date": "2026-07-31",
      "vacation_paid_days_remaining": 12.5,
      "vacation_days_taken_this_year": 10,
      "vacation_saved_days_by_year": {
        "2025": 5
      },
      "vacation_unpaid_days_remaining": 0,
      "vacation_advance_days_remaining": 3,
      "vacation_extra_paid_days_remaining": 2,
      "opening_advance_vacation_debt": 4500
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    count: number,
    rows: { employee_opening_balances_id: string | null, employee_id: string, cutover_date: string, locked: boolean }[]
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
    "count": 1,
    "rows": [
      {
        "employee_id": "emp_77b2…",
        "cutover_date": "2026-07-01",
        "locked": false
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

### `GET /api/v1/companies/{companyId}/mileage-trips`

**List körjournal trips (mileage log) with total and unbooked distance.**
`scope:payroll:read · risk:low · idempotent`

Returns the company's körjournal trips, newest trip_date first, each with route, distance, purpose, vehicle and status (draft = not yet booked as milersättning, booked = in a verifikat or a salary run). Filter by trip_date range (from, to inclusive), status or employee_id. total_km sums every listed trip; draft_km sums the unbooked ones. Not paginated: every matching trip is returned.

**Use when:** You show the trip log, check what is still unbooked before booking milersättning for a period, or need the underlag behind a milersättning verifikat.
**Do not use for:** Expense claims (GET /expense-claims) or the milersättning amounts in a salary run (the salary-runs endpoints).

**Pitfalls:**
- distance_km is kilometres; milersättning is paid per mil (10 km) at the schablon rate for the vehicle type.
- Trips without employee_id are the owner's; filtering on employee_id leaves them out.
- from and to filter on trip_date, not on when the trip was logged.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `from` | query | `string` | no | First trip_date to include (YYYY-MM-DD). |
| `to` | query | `string` | no | Last trip_date to include (YYYY-MM-DD). |
| `status` | query | `"draft" \| "booked"` | no | draft = not yet booked, booked = booked. |
| `employee_id` | query | `string` | no | Only this employee's trips. |

Response `200`:
```ts
{
  data: {
    mileage_trips: { mileage_trip_id: string, trip_date: string, vehicle_type: "own_car" | "company_car_fossil" | "company_car_electric", vehicle_registration: string | null, odometer_start: number | null, odometer_end: number | null, distance_km: number, from_location: string, to_location: string, purpose: string, visited: string | null, is_round_trip: boolean, employee_id: string | null, status: "draft" | "booked", journal_entry_id: string | null, created_at: string }[],
    total_km: number,
    draft_km: number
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
    "mileage_trips": [
      {
        "mileage_trip_id": "3b7e…",
        "trip_date": "2026-10-14",
        "vehicle_type": "own_car",
        "vehicle_registration": null,
        "odometer_start": 48210,
        "odometer_end": 48352,
        "distance_km": 142,
        "from_location": "Kontoret, Uppsala",
        "to_location": "Kund AB, Stockholm",
        "purpose": "Kundmöte, uppstart av projekt",
        "visited": "Kund AB",
        "is_round_trip": true,
        "employee_id": null,
        "status": "draft",
        "journal_entry_id": null,
        "created_at": "2026-10-14T16:02:00Z"
      }
    ],
    "total_km": 142,
    "draft_km": 142
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/mileage-trips`

**Log a körjournal trip (mileage log entry).**
`scope:payroll:write · risk:low · idempotent · dry-run`

Records one business trip with what Skatteverket expects of a körjournal: date, start and destination, distance, purpose (ärende) and who was visited, plus odometer readings and the vehicle. The trip is saved as a draft; nothing is booked. Milersättning is booked later for a whole period at the tax-free schablon rate for the vehicle type. A förmånsbil trip must name the vehicle (vehicle_registration). Idempotent. Dry-runnable: the preview carries the schablon rate and the allowance the trip would add.

**Use when:** A trip was driven in a private car or a förmånsbil for the business and should go into the körjournal.
**Do not use for:** Fuel or parking receipts (expense claims or supplier invoices), or booking milersättning for a period (POST /mileage-trips/book).

**Pitfalls:**
- distance_km is kilometres, not mil; it is stored rounded to one decimal.
- vehicle_type company_car_fossil or company_car_electric without vehicle_registration returns 400 VALIDATION_ERROR.
- is_round_trip only labels the trip: distance_km must already include the return leg.
- An employee_id from another company returns 404 EMPLOYEE_NOT_FOUND.
- odometer_end must be greater than odometer_start when both are sent.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  trip_date: string,
  vehicle_type?: "own_car" | "company_car_fossil" | "company_car_electric",
  vehicle_registration?: string | null,
  odometer_start?: number | null,
  odometer_end?: number | null,
  distance_km: number,
  from_location: string,
  to_location: string,
  purpose: string,
  visited?: string | null,
  is_round_trip?: boolean,
  employee_id?: string | null,
  notes?: string | null
}
```

Example request:
```json
{
  "trip_date": "2026-10-14",
  "distance_km": 142,
  "from_location": "Kontoret, Uppsala",
  "to_location": "Kund AB, Stockholm",
  "purpose": "Kundmöte, uppstart av projekt",
  "visited": "Kund AB",
  "is_round_trip": true,
  "odometer_start": 48210,
  "odometer_end": 48352
}
```

Response `200`:
```ts
{
  data: {
    mileage_trip_id: string,
    trip_date: string,
    vehicle_type: "own_car" | "company_car_fossil" | "company_car_electric",
    vehicle_registration: string | null,
    odometer_start: number | null,
    odometer_end: number | null,
    distance_km: number,
    from_location: string,
    to_location: string,
    purpose: string,
    visited: string | null,
    is_round_trip: boolean,
    employee_id: string | null,
    status: "draft" | "booked",
    journal_entry_id: string | null,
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
    "mileage_trip_id": "3b7e…",
    "trip_date": "2026-10-14",
    "vehicle_type": "own_car",
    "vehicle_registration": null,
    "odometer_start": 48210,
    "odometer_end": 48352,
    "distance_km": 142,
    "from_location": "Kontoret, Uppsala",
    "to_location": "Kund AB, Stockholm",
    "purpose": "Kundmöte, uppstart av projekt",
    "visited": "Kund AB",
    "is_round_trip": true,
    "employee_id": null,
    "status": "draft",
    "journal_entry_id": null,
    "created_at": "2026-10-14T16:02:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/mileage-trips/book`

**Book milersättning for a period: every draft körjournal trip in it as one verifikat.**
`scope:bookkeeping:write · risk:medium · idempotent · dry-run`

Books all draft trips with trip_date in [from, to] as one milersättning verifikat dated entry_date: debit 7331 (skattefria bilersättningar) per vehicle type at the tax-free schablon for the year, credit counter_account. Omitted, counter_account is the legal form's default for these trips (2820 skuld till anställda for an employee; for the owner, 2893 in an aktiebolag or 2018 egen insättning in an enskild firma); 1930 when the money has already been paid out. The trips become status booked and point at the verifikat. Dry-runnable: the preview lists the trips, the amounts and the counter account and carries a preview_token; send it back on the commit and the booking is refused with 409 PREVIEW_STALE if the trip set or any amount moved in between. Requires Idempotency-Key.

**Use when:** A period's trips are logged (POST /mileage-trips) and the milersättning should reach the books, typically once a month or before paying the employee.
**Do not use for:** Paying milersättning through payroll: that goes as a salary-run line, and the same trips must not be booked here as well. Editing a booked trip: reverse the verifikat (POST /journal-entries/{id}/reverse) instead.

**Pitfalls:**
- from and to must be in the same calendar year: the schablon is per year. A cross-year range is 400 VALIDATION_ERROR.
- A period with trips for more than one employee (owner trips count as one) is refused with 400 MILEAGE_MIXED_EMPLOYEES: pass employee_id and book each person separately, so every verifikat names its motpart (BFL 5 kap 7 §).
- entry_date must fall in an open, unlocked fiscal period, otherwise 400 PERIOD_LOCKED.
- An entry_date in the räkenskapsår right after the latest one, at most three months ahead, creates that year with the booking (the dry run names it in opens_fiscal_year), unless the latest is the company's first, is shorter than twelve months and can be extended. Any other date without a fiscal year answers 400 PERIOD_LOCKED as well.
- A counter_account the legal form does not allow for these trips is 400 MILEAGE_COUNTER_ACCOUNT_NOT_ALLOWED with details.allowed.
- Booked is final: a booked trip cannot be edited or deleted. Correct by reversing the verifikat.
- Send the dry run's preview_token on the commit so the booking equals what was shown; without it the commit books whatever is draft at that moment.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  from: string,
  to: string,
  entry_date: string,
  counter_account?: "1930" | "2018" | "2820" | "2893",
  employee_id?: string
}
```

Example request:
```json
{
  "from": "2026-10-01",
  "to": "2026-10-31",
  "entry_date": "2026-10-31"
}
```

Response `200`:
```ts
{
  data: {
    journal_entry_id: string,
    voucher_series: string | null,
    voucher_number: number | null,
    trip_count: number,
    total_amount: number,
    counter_account: string,
    mileage_trip_ids: string[],
    summaries: { vehicle_type: "own_car" | "company_car_fossil" | "company_car_electric", trip_count: number, total_km: number, total_mil: number, rate_per_mil: number, amount: number }[]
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
    "journal_entry_id": "9f1c…",
    "voucher_series": "A",
    "voucher_number": 214,
    "trip_count": 2,
    "total_amount": 571.25,
    "counter_account": "2820",
    "mileage_trip_ids": [
      "3b7e…",
      "51d0…"
    ],
    "summaries": [
      {
        "vehicle_type": "own_car",
        "trip_count": 2,
        "total_km": 228.5,
        "total_mil": 22.85,
        "rate_per_mil": 25,
        "amount": 571.25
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

### `GET /api/v1/companies/{companyId}/salary/absence-days`

**List every employee's absence days.**
`scope:payroll:read · risk:low · idempotent`

Returns per-day absence rows (sick, vab, parental, ...) for all employees, each with its employee_id, in created-first order, cursor-paginated. Narrow with ?employee_id, ?type, ?from and ?to. With ?updated_since it returns only the days added or changed at or after the timestamp, oldest change first.

**Use when:** A connected system (booking, scheduling, time reporting) must follow the absence the office registers in Accounted: one call for the whole company instead of one per employee.
**Do not use for:** Registering or deleting absence: PUT and DELETE /employees/{id}/absence. The derived pay impact (karensavdrag, sjuklön lines): that lives on the payslip detail after :calculate.

**Pitfalls:**
- A removed day does not appear in ?updated_since: its row is gone. Read a period (?from and ?to, without updated_since) to the last page now and then, and drop every day you hold in it that was not returned. A day whose absence type was changed is one day removed and one added.
- A day is identified by employee_id, absence_date and absence_type: one date can carry several rows with different types (e.g. half-day sick + half-day vab).
- Vacation is not an absence type: vacation days are lines on the payslip and never appear here, so a day that is not in the list does not mean the employee works.
- Days of inactive employees are included.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `employee_id` | query | `string` | no | Only this employee's days. Default: every employee's. |
| `type` | query | `"sick" \| "vacation" \| "vab" \| "parental" \| "pregnancy" \| "care_relative" \| "study" \| "unpaid_leave" \| "other_leave"` | no | Only days of this absence type. Default: every type. |
| `from` | query | `string` | no | YYYY-MM-DD. Only days on or after this date. |
| `to` | query | `string` | no | YYYY-MM-DD. Only days on or before this date. |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |
| `updated_since` | query | `string` | no | ISO 8601 timestamp. Return only days added or changed at or after it, ordered by updated_at then id (oldest change first) instead of the default order. Store the updated_at of the last row you received and pass it back minus a safety margin of a few minutes, and replace the copy you hold of each returned day by its employee_id, absence_date and absence_type. |

Response `200`:
```ts
{
  data: { salary_absence_day_id: string, absence_date: string, absence_type: "sick" | "vacation" | "vab" | "parental" | "pregnancy" | "care_relative" | "study" | "unpaid_leave" | "other_leave", hours: number, notes: string | null, salary_run_employee_id: string | null, carried_to_run_id: string | null, created_at: string, updated_at: string, employee_id: string }[],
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
      "salary_absence_day_id": "abs_91d2…",
      "employee_id": "a8f1…",
      "absence_date": "2026-03-03",
      "absence_type": "sick",
      "hours": 8,
      "notes": null,
      "salary_run_employee_id": null,
      "carried_to_run_id": null,
      "created_at": "2026-03-03T07:12:00Z",
      "updated_at": "2026-03-03T07:12:00Z"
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

### `GET /api/v1/companies/{companyId}/salary/absence-requests`

**List the absence employees reported that waits for a decision.**
`scope:payroll:read · risk:low · idempotent`

Returns the absence and vacation employees reported through their own login and that nobody has approved or rejected yet, oldest first: who, which dates, which type, hours per day and their note. Narrow with employee_id.

**Use when:** Before a salary run is calculated, to see what the employees have reported and still waits for the employer; or when the person asks what is waiting for them.
**Do not use for:** Absence already in the payroll calendar (approved or registered by the employer): accounted_list_absence. Registering absence yourself: accounted_register_absence.

**Pitfalls:**
- Only waiting requests are listed: an approved one is in the calendar, a rejected or withdrawn one is gone.
- The person who made the report never decides it, also when they write in the company (own: true in the list). On MCP the person who approves the proposal is the one who decides.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `employee_id` | query | `string` | no | Only this employee's requests. Default: every employee's. |

Response `200`:
```ts
{
  data: {
    absence_requests: { absence_request_id: string, employee_id: string, employee_name: string, date_from: string, date_to: string, absence_type: "sick" | "vacation" | "vab" | "parental" | "pregnancy" | "care_relative" | "study" | "unpaid_leave" | "other_leave", hours_per_day: number | null, note: string | null, status: "pending" | "approving", created_at: string, own: boolean }[]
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
    "absence_requests": [
      {
        "absence_request_id": "5d2c…",
        "employee_id": "a8f1…",
        "employee_name": "Anna Andersson",
        "date_from": "2026-12-21",
        "date_to": "2026-12-23",
        "absence_type": "vacation",
        "hours_per_day": null,
        "note": "Jul",
        "status": "pending",
        "created_at": "2026-12-10T08:12:00Z",
        "own": false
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

### `POST /api/v1/companies/{companyId}/salary/absence-requests/{id}/decision`

**Approve or reject absence an employee reported.**
`scope:payroll:write · risk:medium · idempotent · dry-run`

Approve writes the request's weekdays into the payroll calendar as the reported type (vacation, sick, VAB...), with the reported hours or one scheduled day each, and marks the request approved; the salary run reads them like absence the employer registered. Reject writes nothing and marks it rejected. The employee sees the decision and the note on their page. The dry run (the staging preview) checks that the request still waits, and is refused at once when a salary run has read any of the days (SALARY_REGISTER_DATES_LOCKED_BY_RUN), unless they all hold the reported hours already and stay as they are. It counts the days of an approval (days_to_register) and lists the registered days it writes over (overwritten_days). A key without payroll:read gets only their dates, also of a day that stays the same (overwritten_dates), and not what the employee wrote.

**Use when:** The person decides on what an employee reported ("approve Anna's vacation"), or before a salary run so the reported absence is in it.
**Do not use for:** Absence nobody reported: accounted_register_absence. Changing the dates: reject, and the employee reports again, or register the right days yourself.

**Pitfalls:**
- Approving writes the days through the payroll calendar: a date a calculated, approved, paid or booked salary run has read is refused (SALARY_REGISTER_DATES_LOCKED_BY_RUN, or SALARY_REGISTER_LATE_DAY_REFUSED for a late day), nothing is written and the report waits again. Draft runs never lock.
- The person who made the report never decides it, also when they write in the company (own: true in the list). On MCP the person who approves the proposal is the one who decides.
- A request someone is approving right now answers EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS; one already decided or withdrawn answers EMPLOYEE_ABSENCE_REQUEST_DECIDED.
- A report left in status approving by an approval that stalled has to be approved again before it can be rejected, so its dry run is not refused for what a salary run has read.
- Vacation is whole days: a vacation request with hours under the scheduled day is refused (ABSENCE_VACATION_WHOLE_DAYS).
- Approving does not recalculate a draft salary run: call accounted_calculate_salary_run afterwards.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ decision: "approve" | "reject", note?: string | null }
```

Example request:
```json
{
  "decision": "approve"
}
```

Response `200`:
```ts
{
  data: { status: "approved" | "rejected", days_registered: number, absence_request_id: string },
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
    "absence_request_id": "5d2c…",
    "status": "approved",
    "days_registered": 3
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/salary/cycle`

**The month's payroll as a checklist: what is done, what is next, who acts and by when.**
`scope:payroll:read · risk:low · idempotent`

Returns the payroll month in progress: the oldest salary run of the last months whose payroll is not finished (booked with its AGI filed), else the next month with no run yet. Seven steps in order (eight with Ägarskuld turned on): inputs (absence, vacation and hours employees reported through their own login wait for a decision), calculate, approve (by the banking day before payday, so the pay reaches the employees on the day), payslips (sent before the pay, so an employee can point out a missed day while the run can still be unapproved), pay (attention while the bank payment of a salary is stopped, also on a run marked as paid or booked; run.salaries_not_paid_out says how many), owner_interest (only with Ägarskuld on: the month's kontoförd ränta on the owner's loan, credited on the run's payment date and booked from the run page before the AGI so its skatteavdrag is declared; the AGI is refused before), agi (the arbetsgivardeklaration of the payout month, with the day its tax and avgifter are due; done with Skatteverket's kvittens, or when the month was marked as filed outside Accounted after the pay went out) and book. next_step is the first step not done; on a run marked as paid or booked the agi comes before a stopped pay, because it has its day. waiting counts what waits on the employer from the employees, and how many employees report through a login of their own.

**Use when:** Running the month: start here to know what to do next, and come back after each step.
**Do not use for:** A run's figures: accounted_get_salary_run. The list of runs: accounted_list_salary_runs.

**Pitfalls:**
- run is null when the month has no salary run yet: next_step is then inputs or calculate, and the run is created with accounted_create_salary_run.
- A step can be done before the step listed above it (paid before the payslips went out; the pay never waits for them): read each step's state, not only next_step.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    period: { period_year: number, period_month: number },
    payment_date: string,
    run: { salary_run_id: string, status: string, calculation: "not_calculated" | "stale" | "current", salaries_not_paid_out: number } | null,
    steps: { key: "inputs" | "calculate" | "approve" | "payslips" | "pay" | "owner_interest" | "agi" | "book", state: "done" | "current" | "attention" | "upcoming", actor: "you" | "employees" | "accounted", due_date: string | null }[],
    next_step: "inputs" | "calculate" | "approve" | "payslips" | "pay" | "owner_interest" | "agi" | "book" | null,
    waiting: { absence_requests: number, worked_hours_reports: number, pay_input_reports: number, employees_with_login: number },
    auto_run_date: string | null,
    owner_interest?: { pending: { from: string, through: string, gross: number, tax: number, net: number } | null }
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
    "period": {
      "period_year": 2026,
      "period_month": 12
    },
    "payment_date": "2026-12-23",
    "run": {
      "salary_run_id": "7e2a…",
      "status": "draft",
      "calculation": "stale",
      "salaries_not_paid_out": 0
    },
    "steps": [
      {
        "key": "inputs",
        "state": "attention",
        "actor": "you",
        "due_date": "2026-12-22"
      },
      {
        "key": "calculate",
        "state": "upcoming",
        "actor": "you",
        "due_date": "2026-12-22"
      },
      {
        "key": "approve",
        "state": "upcoming",
        "actor": "you",
        "due_date": "2026-12-22"
      },
      {
        "key": "payslips",
        "state": "upcoming",
        "actor": "you",
        "due_date": "2026-12-23"
      },
      {
        "key": "pay",
        "state": "upcoming",
        "actor": "you",
        "due_date": "2026-12-23"
      },
      {
        "key": "agi",
        "state": "upcoming",
        "actor": "you",
        "due_date": "2027-01-18"
      },
      {
        "key": "book",
        "state": "upcoming",
        "actor": "you",
        "due_date": null
      }
    ],
    "next_step": "inputs",
    "waiting": {
      "absence_requests": 2,
      "worked_hours_reports": 0,
      "pay_input_reports": 0,
      "employees_with_login": 5
    },
    "auto_run_date": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/salary/fora-report`

**The Fora monthly report for a payment month: each coded worker, their FOK code and the pay Fora is told about.**
`scope:payroll:read · risk:low · idempotent`

Employers with workers under Avtalspension SAF-LO (usually arbetare) report each worker's cash gross pay to Fora every month, by the last day of the month after the payment month, by uploading a JSON file on Fora's Mina sidor. This answers what that file says for one payment month: every employee with a Fora code (fora_fok_id on the employee) who was employed or paid in the month, their code, the pay in whole kronor and the employment end date, plus warnings to look at before uploading. The month is the payment month (payment_date), like the AGI; approved, paid and booked salary runs count. Pay is the bruttolön minus taxable traktamente and taxable car allowance, which Fora leaves out. Nothing is stored: a regenerated file replaces the month at Fora.

**Use when:** The user asks what to report to Fora for a month, why a worker is missing from the Fora file, or whether the Fora figures match the payroll.
**Do not use for:** Getting the file itself (the user opens "Fora-fil" in the salary run page's menu and downloads it there), the yearly total for tjänstemän (GET /reports/salary-journal groupTotals), or Fora's premiums (Fora invoices them).

**Pitfalls:**
- An employee is only reported with a Fora code: set fora_fok_id and fora_fok_start_date on the employee (the code is on Fora's Mina sidor, FOK plus six digits). Owners and board members never get one.
- A draft or a salary run in review is not in the month: approve it first (warning FORA_RUN_NOT_APPROVED).
- A worker with a code and no payout in the month is reported with pay_amount 0, as Fora asks for every marked-up worker every month.
- Bonus earned in earlier months is reported in the payment month; attributing it to the months it was earned is not supported yet.
- 400 FORA_REPORT_INCOMPLETE lists in details.issues what blocks the file: FORA_ORG_NUMBER_MISSING, FORA_ADDRESS_REQUIRED (a samordningsnummer needs street, postal code and city), FORA_NO_CODED_EMPLOYEES or FORA_NOTHING_IN_MONTH.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `year` | query | `number` | yes | Payment year. |
| `month` | query | `number` | yes | Payment month, 1-12. |

Response `200`:
```ts
{
  data: {
    year: number,
    month: number,
    filename: string,
    payrolls: { employee_id: string, employee_name: string, personnummer_masked: string, fok_id: string, pay_amount: number, employment_end: string | null }[],
    employee_count: number,
    total_pay_amount: number,
    salary_run_ids: string[],
    warnings: { code: "FORA_PAID_BEFORE_CODE_START" | "FORA_NEGATIVE_PAY" | "FORA_RUN_NOT_APPROVED" | "FORA_ARBETARE_WITHOUT_CODE", message: string, employee_id?: string, employee_name?: string, fok_start_date?: string, pay_amount?: number, salary_run_id?: string, run_period?: string, payment_date?: string }[]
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
    "year": 2026,
    "month": 10,
    "filename": "Fora_5565601712_202610.json",
    "payrolls": [
      {
        "employee_id": "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        "employee_name": "Kalle Hall",
        "personnummer_masked": "19540801-XXXX",
        "fok_id": "FOK306834",
        "pay_amount": 31250,
        "employment_end": null
      }
    ],
    "employee_count": 1,
    "total_pay_amount": 31250,
    "salary_run_ids": [
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
    ],
    "warnings": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/salary/pay-inputs`

**List the company's pay inputs.**
`scope:payroll:read · risk:low · idempotent`

Returns the rows of the pay-input register (löneunderlag from other systems): employee_id, pay type, date, quantity, price or amount, dimensions, source and external_ref, in created-first order, cursor-paginated. Narrow with ?employee_id, ?source, ?from and ?to. With ?updated_since it returns only the rows added or changed at or after the timestamp, oldest change first.

**Use when:** Checking what a time or HR system has sent before a salary run is calculated, or reconciling it with the sender.
**Do not use for:** The pay itself: the payslip lines a run made from the rows are on the run after POST /salary-runs/{id}/calculate. Absence and worked hours: GET /salary/absence-days and GET /salary/worked-days.

**Pitfalls:**
- A deleted row does not appear in ?updated_since: read a period (?from and ?to) to find what is gone.
- unit_price null means the pay type's default price applies when the run is calculated, so a changed pay type price changes an uncalculated row.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `employee_id` | query | `string` | no | Only this employee's rows. Default: every employee's. |
| `source` | query | `string` | no | Only the rows one source sent. |
| `from` | query | `string` | no | YYYY-MM-DD. Only rows dated on or after this date. |
| `to` | query | `string` | no | YYYY-MM-DD. Only rows dated on or before this date. |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |
| `updated_since` | query | `string` | no | ISO 8601 timestamp. Return only rows created or changed at or after it, ordered by updated_at then id (oldest change first) instead of the default order. Store the updated_at of the last row you received and pass it back minus a safety margin of a few minutes, and replace the copy you hold of each returned row by its id: a row returned again inside the margin can carry the same updated_at with newer embedded data, such as invoice lines written just after the invoice. |

Response `200`:
```ts
{
  data: { salary_pay_input_id: string, employee_id: string, pay_type_id: string, pay_type_code: string | null, date: string, quantity: number | null, unit_price: number | null, amount: number | null, description: string | null, dimensions: Record<string, string>, source: string, external_ref: string | null, carried_to_run_id: string | null, created_at: string, updated_at: string }[],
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
      "salary_pay_input_id": "pi_7c1e…",
      "employee_id": "a8f1…",
      "pay_type_id": "pt_3b0d…",
      "pay_type_code": "OB1",
      "date": "2026-11-14",
      "quantity": 6.5,
      "unit_price": null,
      "amount": null,
      "description": null,
      "dimensions": {
        "1": "100"
      },
      "source": "planday",
      "external_ref": null,
      "carried_to_run_id": null,
      "created_at": "2026-11-30T16:02:00Z",
      "updated_at": "2026-11-30T16:02:00Z"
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

### `PUT /api/v1/companies/{companyId}/salary/pay-inputs`

**Send pay inputs (OB, overtime, bonus, traktamente) for any employees.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Stores up to 1000 rows of employee (employee_id or employee_number), pay_type_code, date and quantity or amount. The salary run whose avvikelseperiod holds a row's date makes a payslip line of it through the pay type when it is calculated: amount as sent, else quantity x unit_price, else x the pay type's default price. One row per employee, date, pay type, source and external_ref: sending the same rows again updates them, never adds a second copy. With replace, the request is the source's whole truth for the window: the source's other rows dated in it are deleted, for every employee.

**Use when:** A time, staffing or HR system sends what employees are owed for a period: OB or overtime hours already sorted into pay types, mertid, a bonus, traktamente, a lunch deduction.
**Do not use for:** Absence (sick, VAB, parental leave): PUT /employees/{id}/absence. The worked hours of an employee paid by the hour, and worked hours with shift times that premium rules price: PUT /employees/{id}/worked-days. Finished payslip lines: a run created with external_pay_lines, then POST /salary-runs/{id}/employees/{employeeId}/lines. A pay type that does not exist yet: POST /salary/pay-types first.

**Pitfalls:**
- Every row is checked before anything is stored: 400 PAY_INPUT_ROWS_REFUSED lists each bad row by its index in rows (details.rows[]: index, field, reason, message), and nothing is written.
- A pay type built on a line type the run derives itself (sick pay, VAB, parental leave, OB and overtime by premium rule) or prices by its own rules (monthly_salary, vacation, semesterersättning, a förmån repayment) is refused (reason pay_type_not_allowed): send OB and overtime hours on a pay type over overtime or other, priced by its default price or unit_price.
- A pay type built on hourly_salary (Timlön) is mertid on a monthly-paid employee's payslip, paid on top of the salary. For an employee paid by the hour it is refused (reason pay_type_not_allowed): the run prices their timlön from the worked hours (PUT /employees/{id}/worked-days); pay at another hourly price goes on a pay type over other.
- A row with a quantity needs a price: unit_price or the pay type's default price, else reason price_missing. A deduction type (bruttolöneavdrag, nettolöneavdrag) is stored negative whatever the sign of the quantity.
- Two rows of one employee, date and pay type need different external_ref, or they are refused as duplicate_row: sum them, or tell them apart.
- source keeps senders apart: replace and DELETE touch only the source they name. Without source the rows are "api".
- Rows a salary run that is already calculated (review), approved, paid or booked has read are locked: 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN naming the run and the employee (details.employee_id), nothing written, dry runs included. A run reads a row through its avvikelseperiod (deviation_period_start..deviation_period_end). Draft runs never lock. A new row on a date a paid, booked or declared run read (details.reason late_day_needs_later_run) is a late row: send it with carried_to_run_id = the next ordinary run that is neither paid nor declared (details.later_salary_run), a draft with the employee on it, which pays it and names its date on the payslip.
- Storing rows does not recalculate a draft run; it clears its calculation. Call POST /salary-runs/{id}/calculate afterwards.
- A run whose pay lines are given (external_pay_lines) reads no pay inputs.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  source?: string,
  rows: { employee_id?: string, employee_number?: string, pay_type_code: string, date: string, quantity?: number, unit_price?: number, amount?: number, description?: string, dimensions?: Record<string, string>, external_ref?: string }[],
  replace?: { from: string, to: string },
  carried_to_run_id?: string
}
```

Example request:
```json
{
  "source": "planday",
  "replace": {
    "from": "2026-11-01",
    "to": "2026-11-30"
  },
  "rows": [
    {
      "employee_number": "117",
      "pay_type_code": "OB1",
      "date": "2026-11-14",
      "quantity": 6.5,
      "dimensions": {
        "1": "100"
      }
    },
    {
      "employee_number": "117",
      "pay_type_code": "BONUS",
      "date": "2026-11-30",
      "amount": 2500
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    count: number,
    deleted_count: number,
    rows: { salary_pay_input_id: string, employee_id: string, pay_type_id: string, pay_type_code: string | null, date: string, quantity: number | null, unit_price: number | null, amount: number | null, description: string | null, dimensions: Record<string, string>, source: string, external_ref: string | null, carried_to_run_id: string | null, created_at: string, updated_at: string } | { employee_id: string, pay_type_code: string, date: string, quantity: number | null, unit_price: number | null, amount: number, description: string, dimensions: Record<string, string>, source: string, external_ref: string | null, carried_to_run_id: string | null }[]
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
    "count": 2,
    "deleted_count": 0,
    "rows": []
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/salary/pay-inputs`

**Delete one source's pay inputs in a date window.**
`scope:payroll:write · risk:low · idempotent · dry-run`

Deletes the rows the named ?source sent dated between ?from and ?to (inclusive), for every employee or one (?employee_id). Returns deleted_count (200, not 204).

**Use when:** A sender pushed a period to the wrong company or with the wrong codes and wants a clean window before sending it again.
**Do not use for:** Correcting a row: send it again (PUT), or send the whole period with replace.

**Pitfalls:**
- deleted_count: 0 with a 200 means nothing matched: not an error.
- A row a salary run that is already calculated (review), approved, paid or booked reads is not deleted: 409 SALARY_REGISTER_DATES_LOCKED_BY_RUN naming the run and the employee (details.employee_id), nothing deleted, dry runs included. Draft runs never lock.
- Lines a draft run made from the rows go with them; call POST /salary-runs/{id}/calculate again.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `source` | query | `string` | yes | The source whose rows go. Required: one sender never deletes another's. |
| `employee_id` | query | `string` | no | Only this employee's rows. Default: every employee's. |
| `from` | query | `string` | yes | YYYY-MM-DD. First day (inclusive). |
| `to` | query | `string` | yes | YYYY-MM-DD. Last day (inclusive), not before from. |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: { deleted_count: number },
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
    "deleted_count": 14
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/salary/pay-types`

**List the company pay types (löneartsregister).**
`scope:payroll:read · risk:low · idempotent`

Returns the company's own pay types by code: each a code and a name over one payslip line type, with an optional account and default unit price. A payslip line names one by pay_type_code or pay_type_id. Active pay types only unless include_inactive is true.

**Use when:** You map another system's pay codes (a time or HR system) to Accounted, or you need the code to send on a payslip line.
**Do not use for:** The lines of a salary run (accounted_get_salary_run). OB and övertid rules that price worked hours (the premium rules).

**Pitfalls:**
- What a line does to the pay (tax, avgifter, the AGI field, semestergrundande) follows item_type, never the pay type: a pay type has no flags of its own.
- Codes are compared without regard to case: "ob1" and "OB1" are the same pay type.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `include_inactive` | query | `boolean \| "true" \| "false"` | no | true also lists switched-off pay types. Default: active only. |

Response `200`:
```ts
{
  data: {
    pay_types: { code: string, name: string, item_type: "monthly_salary" | "hourly_salary" | "overtime" | "overtime_50" | "overtime_100" | "ob_weekday_evening" | "ob_weekend" | "ob_night" | "ob_holiday" | "bonus" | "commission" | "gross_deduction_pension" | "gross_deduction_other" | "benefit_car" | "benefit_housing" | "benefit_meals" | "benefit_wellness" | "benefit_bike" | "benefit_other" | "sick_karens" | "sick_day2_14" | "sick_day15_plus" | "vab" | "parental_leave" | "vacation" | "semesterersattning" | "traktamente_taxfree" | "traktamente_taxable" | "mileage_taxfree" | "mileage_taxable" | "expense_reimbursement" | "net_deduction_advance" | "net_deduction_union" | "net_deduction_benefit_payment" | "net_deduction_other" | "correction" | "other", account_number: string | null, default_unit_price: number | null, is_active: boolean, employee_reportable: boolean, pay_type_id: string, created_at: string, updated_at: string }[]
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
    "pay_types": [
      {
        "pay_type_id": "7d2e…",
        "code": "OB1",
        "name": "OB kväll",
        "item_type": "ob_weekday_evening",
        "account_number": null,
        "default_unit_price": 38.5,
        "is_active": true,
        "employee_reportable": false,
        "created_at": "2026-12-09T08:00:00Z",
        "updated_at": "2026-12-09T08:00:00Z"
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

### `POST /api/v1/companies/{companyId}/salary/pay-types`

**Create a company pay type (löneart).**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Adds a pay type: a code (what another system sends), a name for the payslip, the payslip line type it is built on, and optionally an account (active in the chart, never 2710-2739) and a default unit price. The code never changes and is unique in the company whatever its case. Dry-runnable: the preview is the row as it would be stored.

**Use when:** A time or HR system sends its own pay codes, or the company wants named lines (OB kväll, Jourtillägg) with their own account on the payslip.
**Do not use for:** A one-off line on one payslip (accounted_add_payslip_line). OB and övertid rules that price worked hours (the premium rules).

**Pitfalls:**
- What a line does to the pay (tax, avgifter, the AGI field, semestergrundande) follows item_type, never the pay type: a pay type has no flags of its own.
- A pay type built on a type the calculation derives (sick_*, vab, parental_leave, overtime_50, overtime_100, ob_*) is refused on an ordinary run's lines (SALARY_LINE_CALCULATED), as that type is.
- A payslip line copies the pay type's type, name, account and price when it is added: a later change reaches only lines added afterwards, never a booked run.
- A code that exists already, in any case, answers 409 PAY_TYPE_CODE_TAKEN with details.pay_type_id.
- An account that is not active in the chart, or one in 2710-2739, answers VALIDATION_ERROR on account_number.
- employee_reportable true needs item_type other and a default_unit_price above 0 (VALIDATION_ERROR otherwise): an employee reports a quantity, priced at the pay type's price.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  code: string,
  name: string,
  item_type: "monthly_salary" | "hourly_salary" | "overtime" | "overtime_50" | "overtime_100" | "ob_weekday_evening" | "ob_weekend" | "ob_night" | "ob_holiday" | "bonus" | "commission" | "gross_deduction_pension" | "gross_deduction_other" | "benefit_car" | "benefit_housing" | "benefit_meals" | "benefit_wellness" | "benefit_bike" | "benefit_other" | "sick_karens" | "sick_day2_14" | "sick_day15_plus" | "vab" | "parental_leave" | "vacation" | "semesterersattning" | "traktamente_taxfree" | "traktamente_taxable" | "mileage_taxfree" | "mileage_taxable" | "expense_reimbursement" | "net_deduction_advance" | "net_deduction_union" | "net_deduction_benefit_payment" | "net_deduction_other" | "correction" | "other",
  account_number?: string | null,
  default_unit_price?: number | null,
  is_active?: boolean,
  employee_reportable?: boolean
}
```

Example request:
```json
{
  "code": "OB1",
  "name": "OB kväll",
  "item_type": "ob_weekday_evening",
  "default_unit_price": 38.5
}
```

Response `200`:
```ts
{
  data: {
    pay_type: { code: string, name: string, item_type: "monthly_salary" | "hourly_salary" | "overtime" | "overtime_50" | "overtime_100" | "ob_weekday_evening" | "ob_weekend" | "ob_night" | "ob_holiday" | "bonus" | "commission" | "gross_deduction_pension" | "gross_deduction_other" | "benefit_car" | "benefit_housing" | "benefit_meals" | "benefit_wellness" | "benefit_bike" | "benefit_other" | "sick_karens" | "sick_day2_14" | "sick_day15_plus" | "vab" | "parental_leave" | "vacation" | "semesterersattning" | "traktamente_taxfree" | "traktamente_taxable" | "mileage_taxfree" | "mileage_taxable" | "expense_reimbursement" | "net_deduction_advance" | "net_deduction_union" | "net_deduction_benefit_payment" | "net_deduction_other" | "correction" | "other", account_number: string | null, default_unit_price: number | null, is_active: boolean, employee_reportable: boolean, pay_type_id: string, created_at: string, updated_at: string }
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
    "pay_type": {
      "pay_type_id": "7d2e…",
      "code": "OB1",
      "name": "OB kväll",
      "item_type": "ob_weekday_evening",
      "account_number": null,
      "default_unit_price": 38.5,
      "is_active": true,
      "employee_reportable": false,
      "created_at": "2026-12-09T08:00:00Z",
      "updated_at": "2026-12-09T08:00:00Z"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/salary/pay-types/{id}`

**Update a company pay type.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Changes a pay type's name, account, default unit price or active switch (is_active false switches it off; it is never deleted), or its line type while no payslip line uses it. The code never changes. Dry-runnable: the preview is the merged row.

**Use when:** The payslip name or account of a pay type changes, or a pay type is no longer used (switch it off).
**Do not use for:** A new code: create a new pay type and switch the old one off.

**Pitfalls:**
- A payslip line copies the pay type's type, name, account and price when it is added: a later change reaches only lines added afterwards, never a booked run.
- Changing item_type once a payslip line uses the pay type answers 409 PAY_TYPE_IN_USE.
- A switched-off pay type cannot be named on a new line (PAY_TYPE_INACTIVE); lines that already name it keep it.
- employee_reportable true needs item_type other and a default_unit_price above 0 (VALIDATION_ERROR otherwise): an employee reports a quantity, priced at the pay type's price.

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
  item_type?: "monthly_salary" | "hourly_salary" | "overtime" | "overtime_50" | "overtime_100" | "ob_weekday_evening" | "ob_weekend" | "ob_night" | "ob_holiday" | "bonus" | "commission" | "gross_deduction_pension" | "gross_deduction_other" | "benefit_car" | "benefit_housing" | "benefit_meals" | "benefit_wellness" | "benefit_bike" | "benefit_other" | "sick_karens" | "sick_day2_14" | "sick_day15_plus" | "vab" | "parental_leave" | "vacation" | "semesterersattning" | "traktamente_taxfree" | "traktamente_taxable" | "mileage_taxfree" | "mileage_taxable" | "expense_reimbursement" | "net_deduction_advance" | "net_deduction_union" | "net_deduction_benefit_payment" | "net_deduction_other" | "correction" | "other",
  account_number?: string | null,
  default_unit_price?: number | null,
  is_active?: boolean,
  employee_reportable?: boolean
}
```

Example request:
```json
{
  "name": "OB kväll (Handels)"
}
```

Response `200`:
```ts
{
  data: {
    pay_type: { code: string, name: string, item_type: "monthly_salary" | "hourly_salary" | "overtime" | "overtime_50" | "overtime_100" | "ob_weekday_evening" | "ob_weekend" | "ob_night" | "ob_holiday" | "bonus" | "commission" | "gross_deduction_pension" | "gross_deduction_other" | "benefit_car" | "benefit_housing" | "benefit_meals" | "benefit_wellness" | "benefit_bike" | "benefit_other" | "sick_karens" | "sick_day2_14" | "sick_day15_plus" | "vab" | "parental_leave" | "vacation" | "semesterersattning" | "traktamente_taxfree" | "traktamente_taxable" | "mileage_taxfree" | "mileage_taxable" | "expense_reimbursement" | "net_deduction_advance" | "net_deduction_union" | "net_deduction_benefit_payment" | "net_deduction_other" | "correction" | "other", account_number: string | null, default_unit_price: number | null, is_active: boolean, employee_reportable: boolean, pay_type_id: string, created_at: string, updated_at: string }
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
    "pay_type": {
      "pay_type_id": "7d2e…",
      "code": "OB1",
      "name": "OB kväll (Handels)",
      "item_type": "ob_weekday_evening",
      "account_number": null,
      "default_unit_price": 38.5,
      "is_active": true,
      "employee_reportable": false,
      "created_at": "2026-12-09T08:00:00Z",
      "updated_at": "2026-12-09T08:00:00Z"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/salary/premium-rules`

**List OB and overtime premium rules.**
`scope:payroll:read · risk:low · idempotent`

Returns the shift premium rules the salary engine applies to worked days (OB-tillägg for evenings, nights, weekends and public holidays; tiered overtime), each with its amount form and validity. Active rules only unless ?include_inactive=true. No pagination: a company has a handful of rules.

**Use when:** You want to verify how OB or overtime will be derived before calculating a run, or to mirror a kollektivavtal into the company configuration.
**Do not use for:** The derived premium amounts on a payslip (GET /salary-runs/{id}/employees/{employeeId} after :calculate; each derived line names its rule). Worked hours themselves (the worked-days register).

**Pitfalls:**
- Rules go by the times of the worked days (PUT /employees/{id}/worked-days), shift by shift, and never pay for more than the hours of the day. A day without times is read as 08:00-17:00.
- Overlapping rules never double-pay: each minute goes to the highest priority, then to the rule paying the most per hour for that employee.
- ob_holiday rules fire only on actual Swedish public holidays, not on ordinary Sundays.
- A rule pays only on dates between valid_from and valid_to; a rate step is two rules, the old one ending the day before the new one starts.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `include_inactive` | query | `"true" \| "false"` | no | true also returns switched-off rules. Default: active only. |

Response `200`:
```ts
{
  data: { premium_rule_id: string, name: string, applies_to_all_employees: boolean, applies_to_employee_ids: string[], day_of_week: number[], start_time: string, end_time: string, amount_form: "percent_of_hourly" | "monthly_divisor" | "sek_per_hour", premium_percent: number | null, monthly_divisor: number | null, sek_per_hour: number | null, hourly_divisor: number | null, valid_from: string | null, valid_to: string | null, item_type: "overtime_50" | "overtime_100" | "ob_weekday_evening" | "ob_weekend" | "ob_night" | "ob_holiday", priority: number, is_active: boolean, created_at: string, updated_at: string }[],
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
      "premium_rule_id": "c3f2…",
      "name": "OB kväll",
      "applies_to_all_employees": true,
      "applies_to_employee_ids": [],
      "day_of_week": [
        1,
        2,
        3,
        4,
        5
      ],
      "start_time": "18:00",
      "end_time": "06:00",
      "amount_form": "monthly_divisor",
      "premium_percent": null,
      "monthly_divisor": 480,
      "sek_per_hour": null,
      "hourly_divisor": null,
      "valid_from": "2025-04-01",
      "valid_to": null,
      "item_type": "ob_weekday_evening",
      "priority": 0,
      "is_active": true,
      "created_at": "2026-10-27T08:00:00Z",
      "updated_at": "2026-10-27T08:00:00Z"
    }
  ],
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary/premium-rules`

**Create an OB or overtime premium rule.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Adds a rule: weekdays (ISO 1-7), a wall-clock window (end <= start wraps midnight), an amount form with exactly its own field (percent_of_hourly: premium_percent of the hourly wage, optionally with the agreement hourly_divisor for monthly-paid staff, e.g. Handels 166; monthly_divisor: månadslön / monthly_divisor per hour, e.g. Almega 480/300/150 or övertid 94/72; sek_per_hour: fixed kronor per hour, e.g. Gröna riksavtalet 27.59), a validity (valid_from required, valid_to optional), one of six item types, a priority for overlaps, and a scope (all employees or a named list). Supports ?dry_run=true.

**Use when:** Configuring OB and overtime from a kollektivavtal, or entering a new rate from a date (create the new rule with valid_from and set valid_to on the old one).
**Do not use for:** One-off manual premium lines on a single payslip (put the amount on item_type overtime or other on the run instead). Mertid or kompensationsledighet (not modelled).

**Pitfalls:**
- Send only the field of the chosen form: a percent on a monthly_divisor rule returns 400 VALIDATION_ERROR naming premium_percent.
- monthly_divisor prices from the månadslön: OB types use the actual (degree-adjusted) salary, övertid types the full-time salary. It does not apply to hourly-paid employees, and naming one returns 400 SHIFT_PREMIUM_RULE_HOURLY_EMPLOYEE.
- applies_to_all_employees=true requires an empty applies_to_employee_ids; false requires at least one id.
- An employee id from another company returns 404 SHIFT_PREMIUM_RULE_EMPLOYEE_NOT_FOUND with the offending ids in details.
- For "no OB on overtime hours" give the övertid rules a higher priority than the OB rules on the same window; at equal priority the rule paying the most per hour wins.
- New rules apply to the next calculation of any open run; booked runs are never recomputed.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  name: string,
  day_of_week: number[],
  start_time: string,
  end_time: string,
  amount_form?: "percent_of_hourly" | "monthly_divisor" | "sek_per_hour",
  premium_percent?: number | null,
  monthly_divisor?: number | null,
  sek_per_hour?: number | null,
  hourly_divisor?: number | null,
  valid_from: string,
  valid_to?: string | null,
  item_type: "overtime_50" | "overtime_100" | "ob_weekday_evening" | "ob_weekend" | "ob_night" | "ob_holiday",
  priority?: number,
  applies_to_all_employees?: boolean,
  applies_to_employee_ids?: string[],
  is_active?: boolean
}
```

Example request:
```json
{
  "name": "OB kväll",
  "day_of_week": [
    1,
    2,
    3,
    4,
    5
  ],
  "start_time": "18:00",
  "end_time": "06:00",
  "amount_form": "monthly_divisor",
  "monthly_divisor": 480,
  "valid_from": "2025-04-01",
  "item_type": "ob_weekday_evening"
}
```

Response `200`:
```ts
{
  data: {
    premium_rule_id: string,
    name: string,
    applies_to_all_employees: boolean,
    applies_to_employee_ids: string[],
    day_of_week: number[],
    start_time: string,
    end_time: string,
    amount_form: "percent_of_hourly" | "monthly_divisor" | "sek_per_hour",
    premium_percent: number | null,
    monthly_divisor: number | null,
    sek_per_hour: number | null,
    hourly_divisor: number | null,
    valid_from: string | null,
    valid_to: string | null,
    item_type: "overtime_50" | "overtime_100" | "ob_weekday_evening" | "ob_weekend" | "ob_night" | "ob_holiday",
    priority: number,
    is_active: boolean,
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
    "premium_rule_id": "c3f2…",
    "name": "OB kväll",
    "applies_to_all_employees": true,
    "applies_to_employee_ids": [],
    "day_of_week": [
      1,
      2,
      3,
      4,
      5
    ],
    "start_time": "18:00",
    "end_time": "06:00",
    "amount_form": "monthly_divisor",
    "premium_percent": null,
    "monthly_divisor": 480,
    "sek_per_hour": null,
    "hourly_divisor": null,
    "valid_from": "2025-04-01",
    "valid_to": null,
    "item_type": "ob_weekday_evening",
    "priority": 0,
    "is_active": true,
    "created_at": "2026-10-27T08:00:00Z",
    "updated_at": "2026-10-27T08:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/salary/premium-rules/{id}`

**Update an OB or overtime premium rule.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Patches any subset of the rule fields. The scope pair, the amount field of the form and the validity order are validated on the merged state. Sending amount_form switches the form and clears the fields of the other forms, so send the new form's field with it. Set valid_to to end a rule on a date, or is_active=false to switch it off.

**Use when:** A kollektivavtal changed a window, or a rule should end on a date (valid_to). For a new rate from a date, end this rule and create a new one, so runs before the date keep the old rate.
**Do not use for:** Retroactive corrections of booked runs (use the salary run correction flow, which recomputes from the dated rules).

**Pitfalls:**
- Changing the rate in place changes it for every date the rule covers, including open runs of earlier periods; a dated step is a new rule.
- A field of another form without amount_form returns 400 SHIFT_PREMIUM_RULE_FORM_INVALID.
- Flipping applies_to_all_employees to false without applies_to_employee_ids returns 400 SHIFT_PREMIUM_RULE_SCOPE_INVALID.
- Named employee ids are re-verified whenever the list or the form changes.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  name?: string,
  day_of_week?: number[],
  start_time?: string,
  end_time?: string,
  amount_form?: "percent_of_hourly" | "monthly_divisor" | "sek_per_hour",
  premium_percent?: number,
  monthly_divisor?: number,
  sek_per_hour?: number,
  hourly_divisor?: number | null,
  valid_from?: string,
  valid_to?: string | null,
  item_type?: "overtime_50" | "overtime_100" | "ob_weekday_evening" | "ob_weekend" | "ob_night" | "ob_holiday",
  priority?: number,
  applies_to_all_employees?: boolean,
  applies_to_employee_ids?: string[],
  is_active?: boolean
}
```

Example request:
```json
{
  "valid_to": "2026-03-31"
}
```

Response `200`:
```ts
{
  data: {
    premium_rule_id: string,
    name: string,
    applies_to_all_employees: boolean,
    applies_to_employee_ids: string[],
    day_of_week: number[],
    start_time: string,
    end_time: string,
    amount_form: "percent_of_hourly" | "monthly_divisor" | "sek_per_hour",
    premium_percent: number | null,
    monthly_divisor: number | null,
    sek_per_hour: number | null,
    hourly_divisor: number | null,
    valid_from: string | null,
    valid_to: string | null,
    item_type: "overtime_50" | "overtime_100" | "ob_weekday_evening" | "ob_weekend" | "ob_night" | "ob_holiday",
    priority: number,
    is_active: boolean,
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
    "premium_rule_id": "c3f2…",
    "name": "OB kväll",
    "applies_to_all_employees": true,
    "applies_to_employee_ids": [],
    "day_of_week": [
      1,
      2,
      3,
      4,
      5
    ],
    "start_time": "18:00",
    "end_time": "06:00",
    "amount_form": "monthly_divisor",
    "premium_percent": null,
    "monthly_divisor": 480,
    "sek_per_hour": null,
    "hourly_divisor": null,
    "valid_from": "2025-04-01",
    "valid_to": "2026-03-31",
    "item_type": "ob_weekday_evening",
    "priority": 0,
    "is_active": true,
    "created_at": "2026-10-27T08:00:00Z",
    "updated_at": "2026-10-27T09:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/salary/premium-rules/{id}`

**Delete an OB or overtime premium rule.**
`scope:payroll:write · risk:low · idempotent · dry-run`

Deletes a rule no payslip line derives from. A rule a calculated run already derived a line from is kept and switched off (is_active=false) instead, so the line keeps the rule it was paid under; it derives nothing on the next calculation. Answers deleted and deactivated.

**Use when:** A rule was created by mistake, or it should no longer apply at all.
**Do not use for:** Ending a rule on a date while it still pays before it (PATCH valid_to).

**Pitfalls:**
- deleted=false with deactivated=true is a success: a payslip line already derives from the rule.
- Returns 404 SHIFT_PREMIUM_RULE_NOT_FOUND when the id is unknown to this company.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: { premium_rule_id: string, deleted: boolean, deactivated: boolean },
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
    "premium_rule_id": "c3f2…",
    "deleted": true,
    "deactivated": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/salary/settings`

**Get the company payroll settings.**
`scope:payroll:read · risk:low · idempotent`

Returns the payroll settings that drive new salary runs: pay day (salary_pay_day), avvikelseperiod (salary_deviation_period: which month a run reads absence and worked days from), salary payment file format (preferred_payment_format), the fallback bank for the upload instructions (salary_default_bank: the dashboard opens the instructions of the bank the payment file pays from first), öresavrundning of net pay (salary_net_rounding), whether the employee's payslip copy prints Arbetsgivarkostnad (salary_payslip_show_employer_cost) and Beräkningsunderlag (salary_payslip_show_breakdown), the calculation conventions (salary_calculation_policy: partial_month, sick_rate, short_leave_rate, long_leave, leave_context, net_rounding, one_off_tax_rounding, every key always present) and the voucher series salary runs book into (salary_voucher_series). A company that has no settings row yet answers with the defaults the engine would apply (pay day 25, same_month, pain001, no bank, no rounding, both payslip sections shown, every convention at its default, series A).

**Use when:** You are provisioning or auditing a customer for payroll and need to know how new salary runs will be dated, which month their deviations are read from, which calculation conventions the engine applies, which payment file the bank expects, or which voucher series the salary vouchers land in.
**Do not use for:** Invoice payment and contact details (PATCH /api/v1/companies/{companyId}/settings). Per-run values such as payment_date or deviation window (GET /salary-runs/{id}: they are snapshotted on the run). The conventions a calculated run actually used (GET /salary-runs/{id}: calculation_params.salary_calculation_policy). Employee-level pay settings (GET /employees/{id}).

**Pitfalls:**
- salary_payslip_show_employer_cost and salary_payslip_show_breakdown only change the payslip copy the employee receives (the emailed payslip link, and GET /salary-runs/{id}/payslips/{employeeId}/pdf?audience=employee). The employer view (the same PDF endpoint without audience) always prints both sections. The breakdown steps carry the employer cost figures, so salary_payslip_show_employer_cost=false also hides Beräkningsunderlag on the employee copy, whatever salary_payslip_show_breakdown says (its stored value is kept and applies again once the employer cost is shown). Both default to true. A change applies to runs whose payslips have not yet gone to employees: the first send or employee-copy download of a run fixes its sections on the run, and payslips already handed out keep the content they were issued with.
- salary_deviation_period is snapshotted onto each salary run at creation: changing it never moves a run that already exists. Set it before the first run of a new month. Switching from same_month to previous_month makes the next run read no deviations: the previous run already read its pay month, and this month's days belong to the run after it. That run gets an empty window, deviation_period_start the day after deviation_period_end (a December run after a November run that read November: 2026-12-01..2026-11-30); it pays the fixed salary, deducts and pays no absence or worked days, and its AGI has no frånvarouppgifter except late days carried to it. An hourly employee's hours_worked (sent with POST /salary-runs/{id}/employees or set with PATCH /salary-runs/{id}/employees/{employeeId}) is still paid on that run, and POST /salary-runs/{id}/calculate names it in warnings: hours that November's run already paid, or that are in the worked days January reads, are then paid twice, so leave hours_worked off that run unless no other run pays those hours. January then reads December. Switching from previous_month to same_month makes the next run also read the month the previous run left unread: its window starts the day after the previous month's run window ended (at most 62 days).
- salary_pay_day only drives the default payment_date of NEW runs (the day of the pay month, 1-28 so it exists in every month). Existing runs keep their payment_date; override per run on POST /salary-runs.
- salary_voucher_series is an alias for company_settings.default_voucher_series_per_source_type.salary_payment. Writes MERGE that one key into the per-source-type map; the other source types keep their letters. The default company layout books salaries on K.
- preferred_payment_format: pain001 (ISO 20022) is the default; bg_lb is the format of Bankgirot's services Leverantörsbetalningar and Löner, closed on 4 December 2026, so only pick it for a customer whose bank takes LB files itself, as Svea Bank does.
- salary_calculation_policy holds the company's calculation conventions (beräkningsprinciper). Every key defaults to the historical Accounted behaviour; a customer migrated from Fortnox usually wants partial_month=annual_calendar_days (månadslön × 12 / 365 per calendar day employed), sick_rate=annual_hourly (timlön = månadslön × 12 / (52 × veckoarbetstid) for sjuklön), long_leave=calendar_after_five_workdays (leave longer than five working days deducted per calendar day at månadslön × 12 / 365, a whole month = the monthly salary) and, with salary_net_rounding, net_rounding=nearest. Compare one historical payslip before switching.
- A PATCH of salary_calculation_policy is merged key by key into the stored policy (omitted keys keep their value); the response and the stored value always carry all eight keys. It is not snapshotted onto existing runs at creation: the conventions are read at :calculate and frozen into the run's calculation_params, so a draft recalculated after a change follows the new conventions and a calculated run does not.
- short_leave_rate is how VAB, tjänstledighet utan lön and föräldraledighet are deducted wherever they are priced per working day: every VAB day, and the other two under long_leave=workdays or in an episode of at most five working days under calendar_after_five_workdays (longer episodes stay per calendar day). daily_divisor = månadslön / dagdivisor per day weighted by hours (the historical value), annual_hourly = per absent hour at månadslön × 12 / (52 × veckoarbetstid), the timlön of sick_rate=annual_hourly.
- long_leave=calendar_after_five_workdays is a five-day-week rule. For a monthly employee whose workdays_per_week is not 5, :calculate refuses (400 VALIDATION_ERROR, details.reason absence_input_incomplete, every such employee in details.issues) when the period holds sick leave from day 15, or föräldraledighet or tjänstledighet utan lön that may exceed five working days: more than five registered dates of that type in the period and the 31 days either side of it, separate days included (dates after the period are left out under leave_context=through_deviation_end), or any such date below two workdays a week. Shorter leave is deducted per working day, and an employee without such leave calculates as usual. A run created with external_pay_lines prices no leave and refuses none. leave_context only matters under that convention.
- one_off_tax_rounding governs engångsskatt on payslip lines that carry one_off_tax_percent (POST /salary-runs/{id}/employees/{employeeId}/lines); truncate (öretal bortfaller) is the statutory rule, nearest exists to reproduce another system's history.
- vacation_day_value is how one paid semesterdag is valued under sammalöneregeln when the semesterlöneskuld is computed (the vacation-liability report, the vacation-year close, the vacation-balance estimate and the remeasurement): daily_divisor = månadslön / 21 at a five-day week (the historical value), percent_4_6 = 4,6 % of the månadslön, as Fortnox and Spiris value it. It never changes what a payslip pays. Valuations read the company's current value, not a run snapshot.
- A company without a settings row reports series A (the engine fallback). The first PATCH creates the row with the standard series set, where salary_payment is K, unless salary_voucher_series is supplied in that same call: send it explicitly when provisioning so the letter never changes under you.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    company_id: string,
    salary_pay_day: number,
    salary_deviation_period: "same_month" | "previous_month",
    preferred_payment_format: "pain001" | "bg_lb",
    salary_default_bank: "swedbank" | "seb" | "handelsbanken" | "nordea" | "other" | null,
    salary_net_rounding: boolean,
    salary_payslip_show_employer_cost: boolean,
    salary_payslip_show_breakdown: boolean,
    salary_calculation_policy: { partial_month?: "workdays" | "annual_calendar_days", sick_rate?: "daily_divisor" | "annual_hourly", short_leave_rate?: "daily_divisor" | "annual_hourly", long_leave?: "workdays" | "calendar_after_five_workdays", leave_context?: "all_registered" | "through_deviation_end", net_rounding?: "up" | "nearest", one_off_tax_rounding?: "truncate" | "nearest", vacation_day_value?: "daily_divisor" | "percent_4_6" },
    salary_voucher_series: string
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
    "company_id": "aaaa1111-2222-4333-8444-555566667777",
    "salary_pay_day": 25,
    "salary_deviation_period": "previous_month",
    "preferred_payment_format": "pain001",
    "salary_default_bank": "swedbank",
    "salary_net_rounding": true,
    "salary_payslip_show_employer_cost": true,
    "salary_payslip_show_breakdown": false,
    "salary_calculation_policy": {
      "partial_month": "annual_calendar_days",
      "sick_rate": "annual_hourly",
      "short_leave_rate": "annual_hourly",
      "long_leave": "calendar_after_five_workdays",
      "leave_context": "all_registered",
      "net_rounding": "nearest",
      "one_off_tax_rounding": "truncate",
      "vacation_day_value": "percent_4_6"
    },
    "salary_voucher_series": "K"
  },
  "meta": {
    "request_id": "req_...",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/salary/settings`

**Partially update the company payroll settings.**
`scope:payroll:write · risk:low · idempotent · dry-run · reversible`

Patches the payroll settings: salary_pay_day (1-28), salary_deviation_period (same_month | previous_month), preferred_payment_format (pain001 | bg_lb), salary_default_bank (swedbank | seb | handelsbanken | nordea | other | null), salary_net_rounding (boolean), salary_payslip_show_employer_cost (boolean), salary_payslip_show_breakdown (boolean), salary_calculation_policy (an object with any of partial_month: workdays | annual_calendar_days, sick_rate: daily_divisor | annual_hourly, short_leave_rate: daily_divisor | annual_hourly, long_leave: workdays | calendar_after_five_workdays, leave_context: all_registered | through_deviation_end, net_rounding: up | nearest, one_off_tax_rounding: truncate | nearest; merged key by key into the stored policy) and salary_voucher_series (one letter A-Z). All fields optional; at least one must be supplied; unknown fields are rejected. Upserts: a company without a settings row gets one created with the supplied values and DB defaults for the rest. Returns the full resource after the write. Idempotent (mandatory Idempotency-Key). Dry-runnable: ?dry_run=true returns the merged resource without writing.

**Use when:** You are onboarding a customer for payroll over the API (set the pay day, avvikelseperiod, calculation conventions, payment file format and voucher series before the first run), a customer changes pay day, or a customer migrated from Fortnox needs the same partial-month, sick-pay and long-leave conventions as their old payslips.
**Do not use for:** Invoice payment and contact details (PATCH /api/v1/companies/{companyId}/settings). Changing the payment date or deviation window of an existing run (PATCH /salary-runs/{id}, or explicit deviation_period_start/end on POST). Changing the conventions of a run that is already calculated (recalculate the draft, or :correct a booked run). Tax and legal profile changes (not on the public API).

**Pitfalls:**
- Only an owner or admin of the company may change settings: other members get 403 FORBIDDEN, on a dry run too.
- Idempotency-Key is mandatory; calls without it return 400.
- At least one field must be supplied; an empty body returns 400. Unknown fields return 400 (strict body), also inside salary_calculation_policy.
- salary_payslip_show_employer_cost and salary_payslip_show_breakdown only change the payslip copy the employee receives (the emailed payslip link, and GET /salary-runs/{id}/payslips/{employeeId}/pdf?audience=employee). The employer view (the same PDF endpoint without audience) always prints both sections. The breakdown steps carry the employer cost figures, so salary_payslip_show_employer_cost=false also hides Beräkningsunderlag on the employee copy, whatever salary_payslip_show_breakdown says (its stored value is kept and applies again once the employer cost is shown). Both default to true. A change applies to runs whose payslips have not yet gone to employees: the first send or employee-copy download of a run fixes its sections on the run, and payslips already handed out keep the content they were issued with.
- salary_deviation_period is snapshotted onto each salary run at creation: changing it never moves a run that already exists. Set it before the first run of a new month. Switching from same_month to previous_month makes the next run read no deviations: the previous run already read its pay month, and this month's days belong to the run after it. That run gets an empty window, deviation_period_start the day after deviation_period_end (a December run after a November run that read November: 2026-12-01..2026-11-30); it pays the fixed salary, deducts and pays no absence or worked days, and its AGI has no frånvarouppgifter except late days carried to it. An hourly employee's hours_worked (sent with POST /salary-runs/{id}/employees or set with PATCH /salary-runs/{id}/employees/{employeeId}) is still paid on that run, and POST /salary-runs/{id}/calculate names it in warnings: hours that November's run already paid, or that are in the worked days January reads, are then paid twice, so leave hours_worked off that run unless no other run pays those hours. January then reads December. Switching from previous_month to same_month makes the next run also read the month the previous run left unread: its window starts the day after the previous month's run window ended (at most 62 days).
- salary_pay_day only drives the default payment_date of NEW runs (the day of the pay month, 1-28 so it exists in every month). Existing runs keep their payment_date; override per run on POST /salary-runs.
- salary_voucher_series is an alias for company_settings.default_voucher_series_per_source_type.salary_payment. Writes MERGE that one key into the per-source-type map; the other source types keep their letters. The default company layout books salaries on K.
- preferred_payment_format: pain001 (ISO 20022) is the default; bg_lb is the format of Bankgirot's services Leverantörsbetalningar and Löner, closed on 4 December 2026, so only pick it for a customer whose bank takes LB files itself, as Svea Bank does.
- salary_calculation_policy holds the company's calculation conventions (beräkningsprinciper). Every key defaults to the historical Accounted behaviour; a customer migrated from Fortnox usually wants partial_month=annual_calendar_days (månadslön × 12 / 365 per calendar day employed), sick_rate=annual_hourly (timlön = månadslön × 12 / (52 × veckoarbetstid) for sjuklön), long_leave=calendar_after_five_workdays (leave longer than five working days deducted per calendar day at månadslön × 12 / 365, a whole month = the monthly salary) and, with salary_net_rounding, net_rounding=nearest. Compare one historical payslip before switching.
- A PATCH of salary_calculation_policy is merged key by key into the stored policy (omitted keys keep their value); the response and the stored value always carry all eight keys. It is not snapshotted onto existing runs at creation: the conventions are read at :calculate and frozen into the run's calculation_params, so a draft recalculated after a change follows the new conventions and a calculated run does not.
- short_leave_rate is how VAB, tjänstledighet utan lön and föräldraledighet are deducted wherever they are priced per working day: every VAB day, and the other two under long_leave=workdays or in an episode of at most five working days under calendar_after_five_workdays (longer episodes stay per calendar day). daily_divisor = månadslön / dagdivisor per day weighted by hours (the historical value), annual_hourly = per absent hour at månadslön × 12 / (52 × veckoarbetstid), the timlön of sick_rate=annual_hourly.
- long_leave=calendar_after_five_workdays is a five-day-week rule. For a monthly employee whose workdays_per_week is not 5, :calculate refuses (400 VALIDATION_ERROR, details.reason absence_input_incomplete, every such employee in details.issues) when the period holds sick leave from day 15, or föräldraledighet or tjänstledighet utan lön that may exceed five working days: more than five registered dates of that type in the period and the 31 days either side of it, separate days included (dates after the period are left out under leave_context=through_deviation_end), or any such date below two workdays a week. Shorter leave is deducted per working day, and an employee without such leave calculates as usual. A run created with external_pay_lines prices no leave and refuses none. leave_context only matters under that convention.
- one_off_tax_rounding governs engångsskatt on payslip lines that carry one_off_tax_percent (POST /salary-runs/{id}/employees/{employeeId}/lines); truncate (öretal bortfaller) is the statutory rule, nearest exists to reproduce another system's history.
- vacation_day_value is how one paid semesterdag is valued under sammalöneregeln when the semesterlöneskuld is computed (the vacation-liability report, the vacation-year close, the vacation-balance estimate and the remeasurement): daily_divisor = månadslön / 21 at a five-day week (the historical value), percent_4_6 = 4,6 % of the månadslön, as Fortnox and Spiris value it. It never changes what a payslip pays. Valuations read the company's current value, not a run snapshot.
- salary_default_bank: null clears the bank; omitting the field leaves it unchanged. It only pre-selects upload instructions in the dashboard, and only when the account the payment file pays from is at a bank without instructions there. It changes neither the payment file format nor the account the file pays from: that is the bank account the salary is booked on, the company's primary bank account.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  salary_pay_day?: number,
  salary_deviation_period?: "same_month" | "previous_month",
  preferred_payment_format?: "bg_lb" | "pain001",
  salary_default_bank?: "swedbank" | "seb" | "handelsbanken" | "nordea" | "other" | null,
  salary_net_rounding?: boolean,
  salary_payslip_show_employer_cost?: boolean,
  salary_payslip_show_breakdown?: boolean,
  salary_calculation_policy?: {
    partial_month?: "workdays" | "annual_calendar_days",
    sick_rate?: "daily_divisor" | "annual_hourly",
    short_leave_rate?: "daily_divisor" | "annual_hourly",
    long_leave?: "workdays" | "calendar_after_five_workdays",
    leave_context?: "all_registered" | "through_deviation_end",
    net_rounding?: "up" | "nearest",
    one_off_tax_rounding?: "truncate" | "nearest",
    vacation_day_value?: "daily_divisor" | "percent_4_6"
  },
  salary_voucher_series?: string
}
```

Example request:
```json
{
  "salary_pay_day": 25,
  "salary_deviation_period": "previous_month",
  "salary_default_bank": "swedbank",
  "salary_net_rounding": true,
  "salary_calculation_policy": {
    "partial_month": "annual_calendar_days",
    "sick_rate": "annual_hourly",
    "long_leave": "calendar_after_five_workdays",
    "net_rounding": "nearest"
  },
  "salary_voucher_series": "K"
}
```

Response `200`:
```ts
{
  data: {
    company_id: string,
    salary_pay_day: number,
    salary_deviation_period: "same_month" | "previous_month",
    preferred_payment_format: "pain001" | "bg_lb",
    salary_default_bank: "swedbank" | "seb" | "handelsbanken" | "nordea" | "other" | null,
    salary_net_rounding: boolean,
    salary_payslip_show_employer_cost: boolean,
    salary_payslip_show_breakdown: boolean,
    salary_calculation_policy: { partial_month?: "workdays" | "annual_calendar_days", sick_rate?: "daily_divisor" | "annual_hourly", short_leave_rate?: "daily_divisor" | "annual_hourly", long_leave?: "workdays" | "calendar_after_five_workdays", leave_context?: "all_registered" | "through_deviation_end", net_rounding?: "up" | "nearest", one_off_tax_rounding?: "truncate" | "nearest", vacation_day_value?: "daily_divisor" | "percent_4_6" },
    salary_voucher_series: string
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
    "company_id": "aaaa1111-2222-4333-8444-555566667777",
    "salary_pay_day": 25,
    "salary_deviation_period": "previous_month",
    "preferred_payment_format": "pain001",
    "salary_default_bank": "swedbank",
    "salary_net_rounding": true,
    "salary_payslip_show_employer_cost": true,
    "salary_payslip_show_breakdown": false,
    "salary_calculation_policy": {
      "partial_month": "annual_calendar_days",
      "sick_rate": "annual_hourly",
      "short_leave_rate": "annual_hourly",
      "long_leave": "calendar_after_five_workdays",
      "leave_context": "all_registered",
      "net_rounding": "nearest",
      "one_off_tax_rounding": "truncate",
      "vacation_day_value": "percent_4_6"
    },
    "salary_voucher_series": "K"
  },
  "meta": {
    "request_id": "req_...",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary/vacation-liability/reconcile`

**Book the semesterlöneskuld at its computed value on a date: the difference to 2920/2940 as one verifikat.**
`scope:payroll:write · risk:medium · idempotent · dry-run`

Computes the vacation liability as of `as_of` per employee (unpaid vacation pay for days earned and not taken: the remaining paid days of the vacation year, sparade dagar, on the statutory April to March basis the days earned so far toward the next semesterår, and under sammalöneregeln the unpaid semesterlön of rörliga lönedelar; each day valued at the company's vacation_day_value convention, avgifter at each employee's age-tier rate) and books the difference to what 2920 and 2940 hold: 7090 (arbetare) or 7290 per employee against 2920, and 7519 against 2940, debit when the liability grows and credit when it shrinks, dated `as_of` (source_type salary_payment). The calculation behind it is stored as the verifikat's underlag and is what the Semesterskuld report starts from afterwards. A side whose every amount stays within 1 krona is not booked; when nothing moves, `adjusted` is false and no verifikat is created, so a repeat is harmless. Dry-runnable: the dry run answers the lines and the per-employee figures and writes nothing.

**Use when:** A month or quarter end without a salary run, when the balance sheet should carry the vacation liability as it stands (for example before a bokslut or a report to the bank).
**Do not use for:** The yearly semesterårsavslut that rolls days into the next vacation year (POST /salary/vacation-year-close), or reading the liability without booking (GET /reports/vacation-liability).

**Pitfalls:**
- `as_of` must not be in the future: 400 VACATION_LIABILITY_DATE_AHEAD.
- A closed or locked period, or a date on or before the company lock date, answers 400 PERIOD_LOCKED; no voucher number is spent.
- Salary runs count when they are booked and were paid on or before `as_of`, or deduct leave that ended by then. Book the month's run first, or reconcile as of a date before it.
- Two reconciles at once post one: the other answers 409 VACATION_LIABILITY_RECONCILE_ALREADY_POSTED with nothing posted. Read the liability again before retrying.
- A posted verifikat is permanent: undo it with storno (POST /journal-entries/{id}/reverse), never by editing. After a storno the report starts from the previous remeasurement or close again.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ as_of: string }
```

Example request:
```json
{
  "as_of": "2026-10-31"
}
```

Response `200`:
```ts
{
  data: {
    as_of: string,
    adjusted: boolean,
    journal_entry_id: string | null,
    voucher_series: string | null,
    voucher_number: number | null,
    booked_2920: number,
    booked_2940: number,
    computed_liability: number,
    computed_avgifter: number,
    difference_2920: number,
    difference_2940: number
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
    "as_of": "2026-10-31",
    "adjusted": true,
    "journal_entry_id": "9a0b…",
    "voucher_series": "K",
    "voucher_number": 41,
    "booked_2920": 48210,
    "booked_2940": 15147.58,
    "computed_liability": 60550,
    "computed_avgifter": 19024.81,
    "difference_2920": 12340,
    "difference_2940": 3877.23
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/salary/vacation-year-close`

**Close a vacation year (semesterberedning + arsavslut).**
`scope:payroll:write · risk:high · idempotent · dry-run`

Rolls every active employee's vacation balances into the next year (only days above the 20-day must-take floor are saved; saved days older than 5 years become forced payouts) and reconciles the day-valued semesterlöneskuld against the booked 2920/2940, posting one adjustment verifikation when drift exceeds 1 kr. The frozen report is stored with the closure (BFL 7 kap).

**Use when:** Once per year after the vacation year ends (Jan for calendar basis, Apr for statutory). ALWAYS dry-run first and review the report: the close is not reversible via API.
**Do not use for:** Mid-year balance corrections (fix the source: absence days, opening balances, or run corrections). Paying out expired days (create a semesterersattning line in the next salary run: the close only flags them).

**Pitfalls:**
- dry_run=true returns the full review report with zero writes: treat it as mandatory before the live call.
- 409 VACATION_YEAR_ALREADY_CLOSED on replay: the closure row is the idempotency anchor.
- 423-style PERIOD_LOCKED when the adjustment date falls in a locked period: unlock or close without adjustment (book_adjustment=false) and post manually.
- Untaken days at or below the 20-day floor are flagged in the report, NOT auto-saved (Semesterlagen 18 §).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ vacation_year_start?: string, book_adjustment?: boolean }
```

Example request:
```json
{
  "book_adjustment": true
}
```

Response `200`:
```ts
{
  data: { vacation_year_closure_id: string, adjustment_entry_id: string | null, report?: unknown },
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
    "vacation_year_closure_id": "vyc_a1b2…",
    "adjustment_entry_id": "je_c3d4…",
    "report": {
      "vacation_year_start": "2025-01-01",
      "rows": [],
      "sek": {
        "drift_2920": 8690.84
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

### `GET /api/v1/companies/{companyId}/salary/worked-days`

**List every employee's worked days.**
`scope:payroll:read · risk:low · idempotent`

Returns the per-day worked-hours rows (tidrapport) for all employees, each with its employee_id: hours, the shifts worked when the times are known, and notes, in created-first order, cursor-paginated. Narrow with ?employee_id, ?from and ?to. With ?updated_since it returns only the days added or changed at or after the timestamp, oldest change first.

**Use when:** A connected system (booking, scheduling, time reporting) must follow the hours the office registers in Accounted: one call for the whole company instead of one per employee.
**Do not use for:** Registering or deleting hours: PUT and DELETE /employees/{id}/worked-days. Absence: GET /salary/absence-days. The derived pay (hourly gross, OB lines): that lives on the run after POST /salary-runs/{id}/calculate.

**Pitfalls:**
- A removed day does not appear in ?updated_since: its row is gone. Read a period (?from and ?to, without updated_since) to the last page now and then, and drop every day you hold in it that was not returned.
- A day is identified by employee_id and work_date (one row per employee and date), not by salary_worked_day_id: editing a day in the app can store it under a new id.
- Days of inactive employees are included.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `employee_id` | query | `string` | no | Only this employee's days. Default: every employee's. |
| `from` | query | `string` | no | YYYY-MM-DD. Only days on or after this date. |
| `to` | query | `string` | no | YYYY-MM-DD. Only days on or before this date. |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |
| `updated_since` | query | `string` | no | ISO 8601 timestamp. Return only days added or changed at or after it, ordered by updated_at then id (oldest change first) instead of the default order. Store the updated_at of the last row you received and pass it back minus a safety margin of a few minutes, and replace the copy you hold of each returned day by its employee_id and work_date. |

Response `200`:
```ts
{
  data: { salary_worked_day_id: string, work_date: string, hours: number, start_time: string | null, end_time: string | null, shifts: { start_time: string, end_time: string }[], notes: string | null, carried_to_run_id: string | null, created_at: string, updated_at: string, employee_id: string }[],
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
      "salary_worked_day_id": "wd_91d2…",
      "employee_id": "a8f1…",
      "work_date": "2026-03-02",
      "hours": 8,
      "start_time": "22:00:00",
      "end_time": "06:00:00",
      "shifts": [
        {
          "start_time": "22:00:00",
          "end_time": "06:00:00"
        }
      ],
      "notes": null,
      "carried_to_run_id": null,
      "created_at": "2026-03-02T07:12:00Z",
      "updated_at": "2026-03-02T07:12:00Z"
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

### `GET /api/v1/companies/{companyId}/salary/worked-hours-reports`

**List the hours employees reported that wait for a decision.**
`scope:payroll:read · risk:low · idempotent`

Returns the worked hours employees reported through their own login and that nobody has approved or rejected yet, oldest day first: who, which day, hours, shift times and their note. Narrow with employee_id.

**Use when:** Before a salary run is calculated for employees paid by the hour or with OB and overtime rules, to see what waits for the employer.
**Do not use for:** Hours already in the calendar: accounted_list_worked_days. Registering hours yourself: accounted_set_worked_days.

**Pitfalls:**
- Only waiting reports are listed.
- The person who made the report never decides it, also when they write in the company (own: true in the list). On MCP the person who approves the proposal is the one who decides.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `employee_id` | query | `string` | no | Only this employee's reports. Default: every employee's. |

Response `200`:
```ts
{
  data: {
    worked_hours_reports: { worked_hours_report_id: string, employee_id: string, employee_name: string, work_date: string, hours: number, start_time: string | null, end_time: string | null, shifts: { start_time: string, end_time: string }[], note: string | null, status: "pending" | "approving", created_at: string, own: boolean }[]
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
    "worked_hours_reports": [
      {
        "worked_hours_report_id": "0e7b…",
        "employee_id": "a8f1…",
        "employee_name": "Omar Haddad",
        "work_date": "2026-12-12",
        "hours": 7,
        "start_time": "16:00",
        "end_time": "23:30",
        "shifts": [
          {
            "start_time": "16:00",
            "end_time": "19:00"
          },
          {
            "start_time": "19:30",
            "end_time": "23:30"
          }
        ],
        "note": null,
        "status": "pending",
        "created_at": "2026-12-12T23:41:00Z",
        "own": false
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

### `POST /api/v1/companies/{companyId}/salary/worked-hours-reports/{id}/decision`

**Approve or reject hours an employee reported.**
`scope:payroll:write · risk:medium · idempotent · dry-run`

Approve writes the reported day into the payroll calendar (the worked-days register: hours and shift times, which hourly pay and the OB and overtime rules read) and marks the report approved. Reject writes nothing and marks it rejected. The employee sees the decision and the note. The dry run (the staging preview) checks that the report still waits, and is refused at once when an open salary run holds the period's hours as a total (EMPLOYEE_WORKED_HOURS_REPORT_PERIOD_TOTAL) or a run has read the day (SALARY_REGISTER_DATES_LOCKED_BY_RUN), unless the day holds the reported hours already and stays as it is. It shows the day as an approval leaves it, with the registered day it writes over (replaces). A key without payroll:read gets the day as it was reported, without what the employee wrote, and only the date of a registered day it writes over, also one that stays the same (overwritten_dates).

**Use when:** The person decides on hours an employee reported, or before a salary run so the reported hours are in it.
**Do not use for:** Hours nobody reported: accounted_set_worked_days. Other hours than reported: reject, then register the right ones.

**Pitfalls:**
- Approving writes the days through the payroll calendar: a date a calculated, approved, paid or booked salary run has read is refused (SALARY_REGISTER_DATES_LOCKED_BY_RUN, or SALARY_REGISTER_LATE_DAY_REFUSED for a late day), nothing is written and the report waits again. Draft runs never lock.
- The person who made the report never decides it, also when they write in the company (own: true in the list). On MCP the person who approves the proposal is the one who decides.
- A report someone is approving right now answers EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS; one already decided or withdrawn answers EMPLOYEE_WORKED_HOURS_REPORT_DECIDED.
- A report left in status approving by an approval that stalled has to be approved again before it can be rejected, so its dry run is not refused for what a salary run has read.
- Approving does not recalculate a draft salary run: call accounted_calculate_salary_run afterwards.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ decision: "approve" | "reject", note?: string | null }
```

Example request:
```json
{
  "decision": "approve"
}
```

Response `200`:
```ts
{
  data: { status: "approved" | "rejected", days_registered: number, worked_hours_report_id: string },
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
    "worked_hours_report_id": "0e7b…",
    "status": "approved",
    "days_registered": 1
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```
