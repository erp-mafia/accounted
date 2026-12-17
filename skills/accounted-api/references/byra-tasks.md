<!-- GENERATED FILE, do not edit. Source: lib/api/v1 registry + scripts/api-skill/overlays. Regenerate with `npm run apiskill:generate`. -->

# Firm tasks endpoints

An accounting firm's recurring tasks per client, as Uppgifter in the app: the week across the clients the key's user reaches in their byrå team (GET /byra/tasks), and creating, changing, removing and ticking a task on one client company. Planning, not bookkeeping: the writes commit directly under tasks:write, with no approval.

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
