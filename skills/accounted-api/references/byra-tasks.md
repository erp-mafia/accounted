<!-- GENERATED FILE, do not edit. Source: lib/api/v1 registry + scripts/api-skill/overlays. Regenerate with `npm run apiskill:generate`. -->

# Firm tasks and time endpoints

An accounting firm's recurring tasks per client, as Uppgifter in the app: the week across the clients the key's user reaches in their byrå team (GET /byra/tasks), and creating, changing, removing and ticking a task on one client company. And the hours the team works, as Tid in the app (/byra/time-entries, /byra/time-weeks): entries per person, day, client and activity, written in bulk under your own external_reference so a repeat adds nothing, sums per person and week, locking a week, and the days worked without logging hours (/byra/work-without-time). Neither is bookkeeping or payroll: the writes commit directly under tasks:write and time:write, with no approval. And what the clients pay for the hours, as Fakturera tid in the app: agreements per client (/byra-agreements), what is to be invoiced and invoice drafts of it (/byra-invoicing), on the company the firm invoices from.

Conventions (auth, envelope, pagination, dry-run, idempotency, standard errors)
are in SKILL.md and are not repeated per endpoint.

### `GET /api/v1/byra/tasks`

**The accounting firm's recurring tasks of one week, across the clients the key reaches.**
`scope:companies:read · risk:low · idempotent`

The week under Uppgifter in the app: every task that falls due that week on a client the key's user reaches in their byrå team, by day, done (who and when) or open, late when its due date has passed; on the current week also the tasks left undone in the 13 weeks before (late; a yearly task in the 52 weeks before). rules lists the recurring tasks in force, people the team and the clients each can own. The tasks are computed from the rules: there is nothing to create per week. owner narrows to one person's tasks, or none for the ones without an owner.

**Use when:** Seeing what the firm has to do this week and what is late, one person's list, or finding the rule_id and due_date to tick a task (POST /companies/{companyId}/byra-tasks/{id}/complete).
**Do not use for:** A company's statutory deadlines (GET /companies/{companyId}/deadlines) or the clients' bookkeeping status (GET /portfolio/overview).

**Pitfalls:**
- A key user in no byrå team gets 404. A client the key's allowlist leaves out, or one the user does not reach in the team, is not in the answer.
- late lists earlier weeks on the current week only; on another week a past task that is open is marked late in its own day.
- Ticks are per due date: tick with the task's due_date, not today.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `week` | query | `string` | no | Any day of the week to read, YYYY-MM-DD. Omitted: this week. |
| `owner` | query | `"none" \| string` | no | Only the tasks of this team member (a user id), or none for the tasks without an owner. |

Response `200`:
```ts
{
  data: {
    team: { id: string, handle?: string, name: string },
    week: { start: string, end: string, label: string, is_current: boolean },
    summary: { tasks: number, done: number, late: number },
    late: { rule_id: string, company_id: string, company_name: string, title: string, note: string | null, due_date: string, owner_user_id: string | null, owner_name: string | null, done: { done_by_user_id: string | null, done_by_name: string | null, done_at: string } | null, late: boolean }[],
    days: { date: string, tasks: { rule_id: string, company_id: string, company_name: string, title: string, note: string | null, due_date: string, owner_user_id: string | null, owner_name: string | null, done: { done_by_user_id: string | null, done_by_name: string | null, done_at: string } | null, late: boolean }[] }[],
    rules: { rule_id: string, company_id: string, company_name: string, title: string, note: string | null, cadence: "weekly" | "monthly" | "quarterly" | "yearly", weekday: number | null, month_day: number | null, month: number | null, owner_user_id: string | null, owner_name: string | null, starts_on: string }[],
    people: { user_id: string, name: string, is_you: boolean, company_ids: string[] }[]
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
    "team": {
      "id": "2a7a9e8c-4c2e-4a68-9a1a-4f0f6f3f2a10",
      "name": "Siffra Redovisning"
    },
    "week": {
      "start": "2026-11-23",
      "end": "2026-11-29",
      "label": "2026-W48",
      "is_current": true
    },
    "summary": {
      "tasks": 1,
      "done": 0,
      "late": 1
    },
    "late": [],
    "days": [
      {
        "date": "2026-11-26",
        "tasks": [
          {
            "rule_id": "5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f",
            "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
            "company_name": "Acme AB",
            "title": "Leverantörsreskontra",
            "note": null,
            "due_date": "2026-11-26",
            "owner_user_id": "0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f",
            "owner_name": "Sara Lind",
            "done": null,
            "late": true
          }
        ]
      }
    ],
    "rules": [
      {
        "rule_id": "5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f",
        "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
        "company_name": "Acme AB",
        "title": "Leverantörsreskontra",
        "note": null,
        "cadence": "weekly",
        "weekday": 4,
        "month_day": null,
        "month": null,
        "owner_user_id": "0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f",
        "owner_name": "Sara Lind",
        "starts_on": "2026-11-02"
      }
    ],
    "people": [
      {
        "user_id": "0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f",
        "name": "Sara Lind",
        "is_you": true,
        "company_ids": [
          "8fd5b1f4-0000-4000-8000-000000000001"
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

### `GET /api/v1/byra/time-entries`

**The hours an accounting firm's team has worked.**
`scope:time:read · risk:low · idempotent`

Time entries of the byrå team the key's user is in, newest first: who, which day, on which client or on what, hours worked and hours to bill. A member sees their own hours. An owner or admin sees the team's client hours too, never another person's internal hours or absence (GET /byra/time-weeks gives those as a week's sum). Pass updated_since to follow changes.

**Use when:** Building a client's invoice basis, a report of the firm's hours or a sync to another system.
**Do not use for:** Hours per person and week (GET /byra/time-weeks), or a company's own payroll absence (the salary endpoints).

**Pitfalls:**
- A key user in no byrå team gets 404. A key limited to some companies sees the hours of those clients only.
- Deleted hours are gone from the list: updated_since shows changes, not removals.
- client_name is the name the client had when the hours were written; match on company_id.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `from` | query | `string` | no | Hours worked on or after this day, YYYY-MM-DD. |
| `to` | query | `string` | no | Hours worked on or before this day, YYYY-MM-DD. |
| `company_id` | query | `string` | no | Only the hours for this client company. |
| `user_id` | query | `string` | no | Only the hours of this person. |
| `kind` | query | `"client" \| "internal" \| "absence"` | no | Only client, internal or absence hours. |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |
| `updated_since` | query | `string` | no | ISO 8601 timestamp. Return only rows created or changed at or after it, ordered by updated_at then id (oldest change first) instead of the default order. Store the updated_at of the last row you received and pass it back minus a safety margin of a few minutes, and replace the copy you hold of each returned row by its id: a row returned again inside the margin can carry the same updated_at with newer embedded data, such as invoice lines written just after the invoice. |

Response `200`:
```ts
{
  data: { time_entry_id: string, user_id: string | null, user_name: string | null, kind: "client" | "internal" | "absence", company_id: string | null, client_name: string | null, activity: string | null, date: string, hours: number, billable_hours: number, note: string | null, source: "app" | "api" | "agent", external_reference: string | null, invoiced: boolean, created_at: string, updated_at: string }[],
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
      "time_entry_id": "3c1f6f0a-8a55-4a0e-9d2b-6f3f0f7c1a10",
      "user_id": "0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f",
      "user_name": "Sara Lind",
      "kind": "client",
      "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
      "client_name": "Acme AB",
      "activity": "Löpande bokföring",
      "date": "2026-12-16",
      "hours": 1.5,
      "billable_hours": 1.5,
      "note": "Leverantörsfakturor och bank",
      "source": "api",
      "external_reference": "planner-8841",
      "created_at": "2026-12-16T14:02:11.000Z",
      "updated_at": "2026-12-16T14:02:11.000Z"
    }
  ],
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/byra/time-entries`

**Write hours to an accounting firm's time register.**
`scope:time:write · risk:low · idempotent · dry-run · reversible`

Adds up to 500 time entries, all or none, to the byrå team the key's user is in. Each carries your own external_reference: one the firm already has updates that entry, so a call sent again never adds hours twice. Client hours name a company_id, or a client_name for a customer that is not in Accounted; internal hours and absence name neither. An owner's or admin's key may write for others in the team (user_id), which is how hours are imported from another system.

**Use when:** Logging time from a planner, a timer or a chat, or moving earlier hours in from another time system.
**Do not use for:** An employee's sick leave or vacation on a payslip (the salary endpoints): nothing here reaches payroll or the books.

**Pitfalls:**
- external_reference is required on every entry and is what makes a retry safe, so Idempotency-Key is not read here. Use the id the row has in your system.
- An existing reference is replaced whole: a field left out is emptied, not kept. Change one field with PATCH /byra/time-entries/{id}.
- A locked week answers 409 CONFLICT with details.reason week_locked and writes nothing of the call; entries sent again unchanged pass.
- hours takes at most two decimals: send 1.33 for 1 h 20 min, not 1.3333.
- billable_hours left out is the worked hours for a client. Send 0 for work that is not billed.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  entries: { external_reference: string, user_id?: string, kind?: "client" | "internal" | "absence", company_id?: string | null, client_name?: string | null, activity?: string | null, date: string, hours: number, billable_hours?: number, note?: string | null }[]
}
```

Example request:
```json
{
  "entries": [
    {
      "external_reference": "planner-8841",
      "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
      "activity": "Löpande bokföring",
      "date": "2026-12-16",
      "hours": 1.5,
      "note": "Leverantörsfakturor och bank"
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    entries: { time_entry_id: string, user_id: string | null, user_name: string | null, kind: "client" | "internal" | "absence", company_id: string | null, client_name: string | null, activity: string | null, date: string, hours: number, billable_hours: number, note: string | null, source: "app" | "api" | "agent", external_reference: string | null, invoiced: boolean, created_at: string, updated_at: string }[]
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
        "time_entry_id": "3c1f6f0a-8a55-4a0e-9d2b-6f3f0f7c1a10",
        "user_id": "0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f",
        "user_name": "Sara Lind",
        "kind": "client",
        "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
        "client_name": "Acme AB",
        "activity": "Löpande bokföring",
        "date": "2026-12-16",
        "hours": 1.5,
        "billable_hours": 1.5,
        "note": "Leverantörsfakturor och bank",
        "source": "api",
        "external_reference": "planner-8841",
        "created_at": "2026-12-16T14:02:11.000Z",
        "updated_at": "2026-12-16T14:02:11.000Z"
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

### `PATCH /api/v1/byra/time-entries/{id}`

**Change a time entry.**
`scope:time:write · risk:low · idempotent · dry-run · reversible`

Changes the fields sent and keeps the rest. Hours to bill follow the worked hours while the two are the same; once set apart they stay as they are. The person never changes: delete the entry and write it for the other.

**Use when:** Correcting the hours, the client, the day or the note of one entry.
**Do not use for:** Syncing many rows from another system: POST /byra/time-entries updates them by external_reference.

**Pitfalls:**
- 404 for an entry the key's user may not change: another person's, unless the user is an owner or admin and it is client hours.
- A locked week answers 409 CONFLICT with details.reason week_locked: open it first with PUT /byra/time-weeks/{week}.
- Send null for activity or note to empty it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  kind?: "client" | "internal" | "absence",
  company_id?: string | null,
  client_name?: string | null,
  activity?: string | null,
  date?: string,
  hours?: number,
  billable_hours?: number,
  note?: string | null
}
```

Example request:
```json
{
  "hours": 2
}
```

Response `200`:
```ts
{
  data: {
    time_entry_id: string,
    user_id: string | null,
    user_name: string | null,
    kind: "client" | "internal" | "absence",
    company_id: string | null,
    client_name: string | null,
    activity: string | null,
    date: string,
    hours: number,
    billable_hours: number,
    note: string | null,
    source: "app" | "api" | "agent",
    external_reference: string | null,
    invoiced: boolean,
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
    "time_entry_id": "3c1f6f0a-8a55-4a0e-9d2b-6f3f0f7c1a10",
    "user_id": "0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f",
    "user_name": "Sara Lind",
    "kind": "client",
    "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
    "client_name": "Acme AB",
    "activity": "Löpande bokföring",
    "date": "2026-12-16",
    "hours": 2,
    "billable_hours": 2,
    "note": null,
    "source": "app",
    "external_reference": null,
    "created_at": "2026-12-16T14:02:11.000Z",
    "updated_at": "2026-12-16T15:10:40.000Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/byra/time-entries/{id}`

**Remove a time entry.**
`scope:time:write · risk:low · idempotent · dry-run`

Removes the entry from the firm's register for good. Nothing in the books or payroll changes.

**Use when:** Hours were written by mistake or for the wrong person.
**Do not use for:** Work that is done but not billed: set billable_hours to 0 with PATCH, so the firm still sees what the client costs.

**Pitfalls:**
- 404 for an entry the key's user may not change: another person's, unless the user is an owner or admin and it is client hours.
- A locked week answers 409 CONFLICT with details.reason week_locked: open it first with PUT /byra/time-weeks/{week}.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: { time_entry_id: string, deleted: true },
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
    "time_entry_id": "3c1f6f0a-8a55-4a0e-9d2b-6f3f0f7c1a10",
    "deleted": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/byra/time-weeks`

**Hours per person and week in the firm, and which weeks are locked.**
`scope:time:read · risk:low · idempotent`

One row per person and week with hours or a lock: worked (client and internal), billable, internal and absence. An owner or admin gets the whole team, a member themselves. The range is widened to whole weeks. The billable share of a week is billable_hours / worked_hours: absence is not work and is left out.

**Use when:** Seeing who has logged their week, how much of it is billable, or that every week of a month is locked before invoicing.
**Do not use for:** What the hours were spent on (GET /byra/time-entries).

**Pitfalls:**
- A person without hours or a lock in a week has no row for it.
- A key limited to some companies gets 403 FORBIDDEN: the sums count all hours.
- from and to may be at most 380 days apart.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `from` | query | `string` | yes | Any day of the first week, YYYY-MM-DD. |
| `to` | query | `string` | yes | Any day of the last week, YYYY-MM-DD. |

Response `200`:
```ts
{
  data: {
    weeks: { user_id: string, user_name: string | null, week_start: string, worked_hours: number, billable_hours: number, internal_hours: number, absence_hours: number, locked_at: string | null }[]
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
    "weeks": [
      {
        "user_id": "0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f",
        "user_name": "Sara Lind",
        "week_start": "2026-12-14",
        "worked_hours": 37,
        "billable_hours": 31,
        "internal_hours": 6,
        "absence_hours": 3,
        "locked_at": "2026-12-18T15:40:02.000Z"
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

### `PUT /api/v1/byra/time-weeks/{week}`

**Lock a person's week, or open it again.**
`scope:time:write · risk:low · idempotent · dry-run · reversible`

Any day of the week names it, YYYY-MM-DD. While a week is locked the person's hours of that week take no change on any door. A member locks and opens their own weeks; an owner or admin anyone's in the team.

**Use when:** A week is complete and its hours should stay as they are, for example before invoicing.
**Do not use for:** A company's bookkeeping periods (the fiscal period endpoints).

**Pitfalls:**
- Locking a locked week, or opening an open one, changes nothing.
- A key limited to some companies gets 403 FORBIDDEN: a lock covers all hours of the week.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `week` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ locked: boolean, user_id?: string }
```

Example request:
```json
{
  "locked": true
}
```

Response `200`:
```ts
{
  data: { user_id: string, week_start: string, locked_at: string | null },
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
    "user_id": "0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f",
    "week_start": "2026-12-14",
    "locked_at": "2026-12-18T15:40:02.000Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/byra/work-without-time`

**Days the key's user worked at a client without logging hours.**
`scope:time:read · risk:low · idempotent`

One row per client and day where the books name the key's user and the time register has no hours of theirs on that client: how many verifikat they booked by hand, accounts they signed off and supplier invoices they approved, and whether they worked on payroll, VAT or year-end. Only ever the key's own user, whatever their role in the firm. A day in a locked week is left out.

**Use when:** Helping a person fill in their week: ask how long each day took, then POST /byra/time-entries.
**Do not use for:** Hours already logged (GET /byra/time-entries), or what a colleague did: it is not shown to anyone else.

**Pitfalls:**
- No hours are given. The time between first_at and last_at is not the time worked: ask the person.
- Work outside Accounted (calls, mail, meetings) leaves no trace here, and neither does what an agent or a scheduled run booked.
- Any hours on the client that day take the row away, whatever the activity.
- from and to may cover at most 31 days.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `from` | query | `string` | yes | The first day, YYYY-MM-DD. |
| `to` | query | `string` | yes | The last day, YYYY-MM-DD, at most 31 days in all. |

Response `200`:
```ts
{
  data: {
    days: { company_id: string, client_name: string, date: string, first_at: string, last_at: string, work: { kind: "year_end" | "payroll" | "vat" | "vouchers" | "reconciliations" | "invoice_approvals", count: number | null }[] }[]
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
    "days": [
      {
        "company_id": "8fd5b1f4-3f0a-4e7b-9c5d-1a2b3c4d5e6f",
        "client_name": "Björk Bygg AB",
        "date": "2026-12-17",
        "first_at": "2026-12-17T09:40:12.000Z",
        "last_at": "2026-12-17T10:35:48.000Z",
        "work": [
          {
            "kind": "payroll",
            "count": null
          },
          {
            "kind": "vouchers",
            "count": 9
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

### `GET /api/v1/companies/{companyId}/byra-agreements`

**What each of the accounting firm's clients pays: hourly, a fixed price, or a fixed price up to a number of hours.**
`scope:time:read · risk:low · idempotent · reversible`

Every agreement of the firm, by client name. A client without one is billed by the hour at the firm's own prices.

**Use when:** Reading the firm's price list, or a client's agreement before changing it.
**Do not use for:** What is to be invoiced now (GET /byra-invoicing/to-invoice).

**Pitfalls:**
- The company in the path is the one the firm invoices from (chosen once in the app: Tid, Fakturera tid), and the key's user an owner or admin of the byrå team who may write in it. FORBIDDEN otherwise, and for a key limited to certain companies: the answer is about every client.
- Amounts are SEK excluding VAT.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    agreements: { agreement_id: string | null, company_id: string | null, client_name: string, customer_id: string | null, model: "hourly" | "fixed" | "capped", hourly_rate: number | null, fixed_price: number | null, billing_interval: "month" | "quarter" | "year" | null, included_hours: number | null, activity_prices: { activity: string, hourly_rate: number | null }[], starts_on: string }[]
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
        "agreement_id": "5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f",
        "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
        "client_name": "Exempel Måleri AB",
        "customer_id": null,
        "model": "capped",
        "hourly_rate": 950,
        "fixed_price": 3600,
        "billing_interval": "month",
        "included_hours": 4,
        "activity_prices": [
          {
            "activity": "Rådgivning",
            "hourly_rate": 1350
          }
        ],
        "starts_on": "2026-12-01"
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

### `PUT /api/v1/companies/{companyId}/byra-agreements`

**Set what a client pays the accounting firm for its hours.**
`scope:time:write · risk:low · idempotent · dry-run · reversible`

Sets the whole agreement of one client: a field left out is cleared, not kept. The next invoice follows it, for every hour not yet invoiced. To go back to the firm's own prices, set model hourly with no hourly_rate. Not bookkeeping: written directly under time:write. Dry-runnable.

**Use when:** A client gets a price, or it changes.
**Do not use for:** The firm's own hourly price, which an owner or admin sets in the app.

**Pitfalls:**
- The company in the path is the one the firm invoices from (chosen once in the app: Tid, Fakturera tid), and the key's user an owner or admin of the byrå team who may write in it. FORBIDDEN otherwise, and for a key limited to certain companies: the answer is about every client.
- Amounts are SEK excluding VAT.
- Read the agreement first (GET /byra-agreements) and send all of it back with the change.
- Under a fixed or capped price, an activity in activity_prices is billed by the hour on top; every other is covered.
- Intervals are counted from starts_on. When some are already invoiced, another interval or start must begin after them (CONFLICT with details.earliest_starts_on).
- Invoice what is due before raising a price: hours already worked follow the new one.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  company_id?: string,
  client_name?: string,
  model: "hourly" | "fixed" | "capped",
  hourly_rate?: number | null,
  fixed_price?: number | null,
  billing_interval?: "month" | "quarter" | "year" | null,
  included_hours?: number | null,
  activity_prices?: { activity: string, hourly_rate: number | null }[],
  customer_id?: string | null,
  starts_on?: string
}
```

Example request:
```json
{
  "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
  "model": "capped",
  "fixed_price": 3600,
  "billing_interval": "month",
  "included_hours": 4,
  "hourly_rate": 950,
  "activity_prices": [
    {
      "activity": "Rådgivning",
      "hourly_rate": 1350
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    agreement: { agreement_id: string | null, company_id: string | null, client_name: string, customer_id: string | null, model: "hourly" | "fixed" | "capped", hourly_rate: number | null, fixed_price: number | null, billing_interval: "month" | "quarter" | "year" | null, included_hours: number | null, activity_prices: { activity: string, hourly_rate: number | null }[], starts_on: string }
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
    "agreement": {
      "agreement_id": "5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f",
      "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
      "client_name": "Exempel Måleri AB",
      "customer_id": null,
      "model": "capped",
      "hourly_rate": 950,
      "fixed_price": 3600,
      "billing_interval": "month",
      "included_hours": 4,
      "activity_prices": [
        {
          "activity": "Rådgivning",
          "hourly_rate": 1350
        }
      ],
      "starts_on": "2026-12-01"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/byra-invoicing/earnings`

**What each client of the accounting firm, and each kind of work, gives per hour worked.**
`scope:time:read · risk:low · idempotent · reversible`

For whole months that have ended: per client and per activity the hours worked, what they earned and the amount per hour, the lowest first; the billable share of the worked time; and what is on no invoice yet through the last month that has ended. Earned is what the client's invoices give for the work of the period, as they stand, and what is still to be invoiced for it. A fixed price counts by the month, and is shared between the hours it covers. An invoice whose work spans several periods is split by its hours. Nothing is written.

**Use when:** The firm asks which clients or fixed prices pay too little for the work, or how much of its time it bills.
**Do not use for:** Hours per person and week (GET /api/v1/byra/time-weeks), or a client company's own result.

**Pitfalls:**
- The company in the path is the one the firm invoices from (chosen once in the app: Tid, Fakturera tid), and the key's user an owner or admin of the byrå team who may write in it. FORBIDDEN otherwise, and for a key limited to certain companies: the answer is about every client.
- Amounts are SEK excluding VAT.
- Only clients with hours in the period are listed, and the period starts with the first month the firm registered client hours in: read period in the answer.
- A client with activities_without_price has no per_hour and is not in total.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `from` | query | `string` | no | YYYY-MM, the first month. Left out with to: the last quarter that has ended. |
| `to` | query | `string` | no | YYYY-MM, the last month: one that has ended, at most 24 months in all. |

Response `200`:
```ts
{
  data: {
    period: { from: string, to: string },
    total: { hours: number, amount: number, per_hour: number | null },
    clients: { company_id: string | null, client_name: string, agreement: { agreement_id: string | null, company_id: string | null, client_name: string, customer_id: string | null, model: "hourly" | "fixed" | "capped", hourly_rate: number | null, fixed_price: number | null, billing_interval: "month" | "quarter" | "year" | null, included_hours: number | null, activity_prices: { activity: string, hourly_rate: number | null }[], starts_on: string } | null, hours: number, amount: number, per_hour: number | null, activities_without_price: (string | null)[] }[],
    activities: { activity: string | null, hours: number, amount: number, per_hour: number | null }[],
    time: { worked_hours: number, billable_hours: number, billable_share: number | null },
    to_invoice: { through: string, clients: number, hours: number, amount: number }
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
      "from": "2026-10-01",
      "to": "2026-12-31"
    },
    "total": {
      "hours": 48,
      "amount": 44250,
      "per_hour": 921.88
    },
    "clients": [
      {
        "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
        "client_name": "Exempel Måleri AB",
        "agreement": {
          "agreement_id": "5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f",
          "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
          "client_name": "Exempel Måleri AB",
          "customer_id": null,
          "model": "capped",
          "hourly_rate": 950,
          "fixed_price": 3600,
          "billing_interval": "month",
          "included_hours": 4,
          "activity_prices": [
            {
              "activity": "Rådgivning",
              "hourly_rate": 1350
            }
          ],
          "starts_on": "2026-12-01"
        },
        "hours": 20,
        "amount": 14850,
        "per_hour": 742.5,
        "activities_without_price": []
      }
    ],
    "activities": [
      {
        "activity": "Löpande bokföring",
        "hours": 31,
        "amount": 24800,
        "per_hour": 800
      }
    ],
    "time": {
      "worked_hours": 60,
      "billable_hours": 45,
      "billable_share": 75
    },
    "to_invoice": {
      "through": "2026-12-31",
      "clients": 6,
      "hours": 38,
      "amount": 37225
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/byra-invoicing/invoices`

**Make invoice drafts of the accounting firm's hours, one per client.**
`scope:invoices:write · risk:medium · idempotent · dry-run · reversible`

For each client named: a draft kundfaktura in the company with the lines GET /byra-invoicing/to-invoice showed, made out to the client's customer card (made from the client company's details when there is none), and the hours put on it. While they are on an invoice the hours take no change and are never billed again; deleting the draft, or cancelling or crediting the invoice, frees them. Each client stands by itself: one that cannot be invoiced is answered with status refused and why, and the others get their drafts. Nothing is numbered, booked or sent. Dry-runnable.

**Use when:** The firm invoices its clients for the hours of a month.
**Do not use for:** Sending the invoices (POST /invoices/{id}/send) or an invoice that is not for hours (POST /invoices).

**Pitfalls:**
- The company in the path is the one the firm invoices from (chosen once in the app: Tid, Fakturera tid), and the key's user an owner or admin of the byrå team who may write in it. FORBIDDEN otherwise, and for a key limited to certain companies: the answer is about every client.
- Amounts are SEK excluding VAT.
- Pass expected_amount from what you showed the user: when the hours changed since, that client is refused (reason hours_changed) and nothing is made for it.
- time_entry_ids leaves the other hours for the next invoice. Hours that are never to be billed: set billable_hours to 0 on the entry.
- Making a customer card needs customers:write as well; without it a client with no card is refused unless customer_id is given.
- A note on a time entry is the firm's own and never reaches the invoice.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  through: string,
  invoice_date?: string,
  clients: { company_id?: string, client_name?: string, time_entry_ids?: string[], expected_amount?: number, group_by?: "activity" | "person" | "day", customer_id?: string }[]
}
```

Example request:
```json
{
  "through": "2026-12-31",
  "clients": [
    {
      "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
      "expected_amount": 5500
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    clients: { company_id: string | null, client_name: string, status: "created" | "would_create" | "refused", invoice_id: string | null, customer_id: string | null, customer_name: string | null, customer_created: boolean, hours: number, amount: number, lines: { description: string, quantity: number, unit: string, unit_price: number, amount: number }[], refusal: { code: string, message_sv: string, message_en: string, details?: Record<string, unknown> } | null }[]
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
    "clients": [
      {
        "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
        "client_name": "Exempel Måleri AB",
        "status": "created",
        "invoice_id": "0e9c1d2f-0000-4000-8000-000000000004",
        "customer_id": "7c1d2e3f-0000-4000-8000-000000000002",
        "customer_name": "Exempel Måleri AB",
        "customer_created": false,
        "hours": 6,
        "amount": 5500,
        "lines": [
          {
            "description": "Fast pris, december 2026",
            "quantity": 1,
            "unit": "st",
            "unit_price": 3600,
            "amount": 3600
          },
          {
            "description": "Löpande bokföring, utöver avtalet, december 2026",
            "quantity": 2,
            "unit": "tim",
            "unit_price": 950,
            "amount": 1900
          }
        ],
        "refusal": null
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

### `GET /api/v1/companies/{companyId}/byra-invoicing/to-invoice`

**What each of the accounting firm's clients is to be invoiced for the hours worked through a day.**
`scope:time:read · risk:low · idempotent · reversible`

Per client: the hours on no invoice yet, the agreement, the lines the next invoice would have, and what the hours are worth beside what the client pays. A fixed price is billed when its interval has ended, once; hours in an interval that has not ended wait for it. Price of an hour: the agreement's for the activity, else the agreement's, else the company's active SEK article priced by the hour with the activity's name, else the firm's own. Nothing is written.

**Use when:** The firm is about to invoice its clients for a month, or wants to know how fixed prices compare with the hours behind them.
**Do not use for:** The hours themselves (GET /api/v1/byra/time-entries) or a client's own invoices.

**Pitfalls:**
- The company in the path is the one the firm invoices from (chosen once in the app: Tid, Fakturera tid), and the key's user an owner or admin of the byrå team who may write in it. FORBIDDEN otherwise, and for a key limited to certain companies: the answer is about every client.
- Amounts are SEK excluding VAT.
- A client with activities_without_price cannot be invoiced until they have one.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `through` | query | `string` | no | YYYY-MM-DD, the last day counted. Left out: today. |

Response `200`:
```ts
{
  data: {
    through: string,
    clients: { company_id: string | null, client_name: string, agreement: { agreement_id: string | null, company_id: string | null, client_name: string, customer_id: string | null, model: "hourly" | "fixed" | "capped", hourly_rate: number | null, fixed_price: number | null, billing_interval: "month" | "quarter" | "year" | null, included_hours: number | null, activity_prices: { activity: string, hourly_rate: number | null }[], starts_on: string } | null, customer_id: string | null, customer_can_be_created: boolean, hours: number, included_hours: number, value: number | null, amount: number, lines: { kind: "fixed" | "hours", activity: string | null, from: string, to: string, above_included: boolean, hours: number, unit_price: number, amount: number }[], time_entry_ids: string[], waiting: { hours: number, until: string } | null, activities_without_price: (string | null)[] }[]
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
    "through": "2026-12-31",
    "clients": [
      {
        "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
        "client_name": "Exempel Måleri AB",
        "agreement": {
          "agreement_id": "5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f",
          "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
          "client_name": "Exempel Måleri AB",
          "customer_id": null,
          "model": "capped",
          "hourly_rate": 950,
          "fixed_price": 3600,
          "billing_interval": "month",
          "included_hours": 4,
          "activity_prices": [
            {
              "activity": "Rådgivning",
              "hourly_rate": 1350
            }
          ],
          "starts_on": "2026-12-01"
        },
        "customer_id": "7c1d2e3f-0000-4000-8000-000000000002",
        "customer_can_be_created": true,
        "hours": 6,
        "included_hours": 4,
        "value": 5700,
        "amount": 5500,
        "lines": [
          {
            "kind": "fixed",
            "activity": null,
            "from": "2026-12-01",
            "to": "2026-12-31",
            "above_included": false,
            "hours": 0,
            "unit_price": 3600,
            "amount": 3600
          },
          {
            "kind": "hours",
            "activity": "Löpande bokföring",
            "from": "2026-12-18",
            "to": "2026-12-18",
            "above_included": true,
            "hours": 2,
            "unit_price": 950,
            "amount": 1900
          }
        ],
        "time_entry_ids": [
          "3f2a1b0c-0000-4000-8000-000000000003"
        ],
        "waiting": null,
        "activities_without_price": []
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

### `POST /api/v1/companies/{companyId}/byra-tasks`

**Create a recurring task of the accounting firm for this client company.**
`scope:tasks:write · risk:low · idempotent · dry-run · reversible`

Adds a recurring task to the firm's Uppgifter for the client company in the path, as Ny uppgift in the app does: a title, weekly on a weekday or on a day of the month every month, quarter or year, an owner from the firm's team (the key's user when left out) and an optional note. It starts today and falls due on its days from then on; nothing is copied into rows. Not bookkeeping: no verifikat, period or filing is touched, so it is written directly (no approval) under tasks:write. Dry-runnable.

**Use when:** The firm sets up work it does for a client again and again, e.g. the supplier ledger every Thursday, payslips on the 15th, the quarterly VAT or the yearly closing.
**Do not use for:** A one-off date or a statutory deadline: those are the company's deadlines (accounted_list_deadlines). Several clients: call once per client (their ids: accounted_list_companies, or accounted_client_overview with scope team).

**Pitfalls:**
- cadence weekly takes weekday (1 = Monday ... 7 = Sunday); monthly takes month_day (1-31); quarterly and yearly take month (1-12) and month_day. A field the cadence does not use is refused. A quarterly task falls due in month and every third month from it, so any of its four months names the same schedule and the answer gives the first (month 5 comes back as 2). A month shorter than month_day uses its last day.
- The company in the path is the client: the key's user must be in the byrå team the client belongs to (FORBIDDEN otherwise) and may not only read it.
- The owner must be a member of the firm's team who can write for the client (VALIDATION_ERROR otherwise); accounted_list_byra_tasks lists the team (people) and the clients each can own.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  title: string,
  cadence: "weekly" | "monthly" | "quarterly" | "yearly",
  weekday?: number,
  month_day?: number,
  month?: number,
  assignee_user_id?: string,
  note?: string
}
```

Example request:
```json
{
  "title": "Leverantörsreskontra",
  "cadence": "weekly",
  "weekday": 4
}
```

Response `200`:
```ts
{
  data: {
    rule: { rule_id: string, company_id: string, title: string, note: string | null, cadence: "weekly" | "monthly" | "quarterly" | "yearly", weekday: number | null, month_day: number | null, month: number | null, owner_user_id: string | null, starts_on: string, ended_on: string | null }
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
      "rule_id": "5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f",
      "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
      "title": "Leverantörsreskontra",
      "note": null,
      "cadence": "weekly",
      "weekday": 4,
      "month_day": null,
      "month": null,
      "owner_user_id": "0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f",
      "starts_on": "2026-11-30",
      "ended_on": null
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/byra-tasks/{id}`

**Change a recurring task's title, note, owner or schedule.**
`scope:tasks:write · risk:low · idempotent · dry-run · reversible`

Changes one task of the firm's Uppgifter for the client in the path, as Ändra in the app does. Title, note and owner change in place. Another schedule is another rule: the task ends today and its successor starts today with the new schedule (replaced_rule_id names the old one), so earlier weeks keep their days and ticks. A removed task takes no change. Not bookkeeping; written directly under tasks:write. Dry-runnable.

**Use when:** A task moves to another day, gets another owner or its title or note changes.
**Do not use for:** Stopping a task (accounted_remove_byra_task) or ticking a day done (accounted_complete_byra_task).

**Pitfalls:**
- cadence weekly takes weekday (1 = Monday ... 7 = Sunday); monthly takes month_day (1-31); quarterly and yearly take month (1-12) and month_day. A field the cadence does not use is refused. A quarterly task falls due in month and every third month from it, so any of its four months names the same schedule and the answer gives the first (month 5 comes back as 2). A month shorter than month_day uses its last day. Send cadence with its fields to change the schedule.
- The company in the path is the client: the key's user must be in the byrå team the client belongs to (FORBIDDEN otherwise) and may not only read it.
- After a schedule change the task has a new rule_id: use the returned rule for later calls.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  title?: string,
  note?: string | null,
  assignee_user_id?: string,
  cadence?: "weekly" | "monthly" | "quarterly" | "yearly",
  weekday?: number,
  month_day?: number,
  month?: number
}
```

Example request:
```json
{
  "rule_id": "5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f",
  "cadence": "weekly",
  "weekday": 3
}
```

Response `200`:
```ts
{
  data: {
    rule: { rule_id: string, company_id: string, title: string, note: string | null, cadence: "weekly" | "monthly" | "quarterly" | "yearly", weekday: number | null, month_day: number | null, month: number | null, owner_user_id: string | null, starts_on: string, ended_on: string | null },
    replaced_rule_id: string | null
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
      "rule_id": "6c3e8d2f-4a1b-4f8c-8d6e-2b3c4d5e6f7a",
      "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
      "title": "Leverantörsreskontra",
      "note": null,
      "cadence": "weekly",
      "weekday": 3,
      "month_day": null,
      "month": null,
      "owner_user_id": "0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f",
      "starts_on": "2026-11-30",
      "ended_on": null
    },
    "replaced_rule_id": "5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/byra-tasks/{id}`

**Remove a recurring task: it no longer falls due from today.**
`scope:tasks:write · risk:low · idempotent · dry-run`

Ends one task of the firm's Uppgifter for the client in the path, as Ta bort in the app does: from today it no longer falls due, and earlier weeks keep its days and ticks. Removing it again changes nothing. Not bookkeeping; written directly under tasks:write. Dry-runnable.

**Use when:** The firm stops doing the work for the client.
**Do not use for:** Moving it to another day (accounted_update_byra_task) or taking back a tick (accounted_complete_byra_task with is_completed false).

**Pitfalls:**
- The company in the path is the client: the key's user must be in the byrå team the client belongs to (FORBIDDEN otherwise) and may not only read it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: {
    rule: { rule_id: string, company_id: string, title: string, note: string | null, cadence: "weekly" | "monthly" | "quarterly" | "yearly", weekday: number | null, month_day: number | null, month: number | null, owner_user_id: string | null, starts_on: string, ended_on: string | null }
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
      "rule_id": "5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f",
      "company_id": "8fd5b1f4-0000-4000-8000-000000000001",
      "title": "Leverantörsreskontra",
      "note": null,
      "cadence": "weekly",
      "weekday": 4,
      "month_day": null,
      "month": null,
      "owner_user_id": "0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f",
      "starts_on": "2026-11-30",
      "ended_on": "2026-12-01"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/byra-tasks/{id}/complete`

**Tick the task of one day done, or take the tick back.**
`scope:tasks:write · risk:low · idempotent · dry-run · reversible`

Ticks one day a firm task falls due on done for the client in the path, as the checkbox under Uppgifter in the app does, recording the key's user and the time. A day already ticked keeps its first tick (who and when). is_completed false takes the tick back, whoever made it. Not bookkeeping; written directly under tasks:write. Dry-runnable.

**Use when:** The work of a task is done for that day (or was ticked by mistake).
**Do not use for:** A company deadline (accounted_complete_deadline).

**Pitfalls:**
- date is the day the task falls due (due_date in accounted_list_byra_tasks), not today: a day it does not fall due on is a VALIDATION_ERROR.
- The company in the path is the client: the key's user must be in the byrå team the client belongs to (FORBIDDEN otherwise) and may not only read it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ date: string, is_completed?: boolean }
```

Example request:
```json
{
  "rule_id": "5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f",
  "date": "2026-12-03",
  "is_completed": true
}
```

Response `200`:
```ts
{
  data: { rule_id: string, date: string, done: { done_by_user_id: string | null, done_at: string } | null },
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
    "rule_id": "5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f",
    "date": "2026-12-03",
    "done": {
      "done_by_user_id": "0c6a2f0e-4d1b-4c3a-8e2f-9a8b7c6d5e4f",
      "done_at": "2026-12-03T13:02:00.000Z"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```
