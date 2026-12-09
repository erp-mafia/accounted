<!-- GENERATED FILE, do not edit. Source: lib/api/v1 registry + scripts/api-skill/overlays. Regenerate with `npm run apiskill:generate`. -->

# Questions endpoints

The questions an agent or the accounting firm put to the company, as the person answering them reads them (a person's own app): each with who asked, its answer options and the records it rests on, and the answer, which saves a fact that is the person's own. Filing and closing a question as an agent is MCP only.

Conventions (auth, envelope, pagination, dry-run, idempotency, standard errors)
are in SKILL.md and are not repeated per endpoint.

### `GET /api/v1/companies/{companyId}/questions`

**List the questions put to the company, newest first.**
`scope:questions:read · risk:low · idempotent`

Returns the company's questions newest first: the open ones, and those answered or closed in the last 90 days. Each carries `asked_by` (who asked it, as the agent or the accounting firm that filed it is named; null when none was recorded), its answer `options`, the records it rests on (`evidence`, each with `kind`, `record_id` and, where the record is found, its date, label, detail, amount and currency) and, once it ended, `answer` (the option chosen or the text written) or `close_reason`. Answer an open question with POST /questions/{id}/answer.

**Use when:** A person's own app shows the questions waiting for them, or what they answered.
**Do not use for:** Filing or closing a question as an agent: the MCP tools accounted_ask_question and accounted_close_question. The staged operations that follow an answer: GET /pending-operations.

**Pitfalls:**
- Answered and closed questions older than 90 days are not listed.
- An evidence line with found: false names a record the company no longer holds; show it as missing.
- A company the question list is not switched on for answers 409 COMPANY_QUESTIONS_OFF.
- A cursor that no longer decodes starts from the first page again: stop on a null next_cursor.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `status` | query | `"open" \| "answered" \| "closed"` | no | Only questions with this status. Default: every status. |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |

Response `200`:
```ts
{
  data: { question_id: string, status: "open" | "answered" | "closed", question: string, why: string | null, options: { id: string, label: string }[], asked_by: string | null, created_at: string, evidence: { kind: "transaction" | "journal_entry" | "document" | "invoice" | "supplier_invoice" | "fact" | "account", record_id: string, found: boolean, date: string | null, label: string | null, detail: string | null, amount: number | null, currency: string | null }[], answer: { option_id: string | null, option_label: string | null, text: string | null } | null, close_reason: "dont_know" | "not_relevant" | "settled" | "withdrawn" | null, ended_at: string | null }[],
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
      "question_id": "6f1c2a40-0000-4000-8000-000000000001",
      "status": "open",
      "question": "Leverantören drog 4 990 kr den 3 november, mer än vanligt. Vad har ändrats?",
      "why": "Beloppet är dubbelt så stort som de tre månaderna före.",
      "options": [
        {
          "id": "more_licenses",
          "label": "Fler licenser"
        },
        {
          "id": "annual",
          "label": "Årsbetalning"
        }
      ],
      "asked_by": "Claude (Anthropic)",
      "created_at": "2026-11-19T08:00:00.000Z",
      "evidence": [
        {
          "kind": "transaction",
          "record_id": "1b2c3d4e-0000-4000-8000-000000000001",
          "found": true,
          "date": "2026-11-03",
          "label": "Programvaran AB",
          "detail": null,
          "amount": -4990,
          "currency": "SEK"
        }
      ],
      "answer": null,
      "close_reason": null,
      "ended_at": null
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

### `POST /api/v1/companies/{companyId}/questions/{id}/answer`

**Answer an open question with one of its options or in your own words.**
`scope:questions:write · risk:low · idempotent`

Answers an open question as the person whose key this is: `option_id` (one of the question's options) or `text` (their own words), never both. The question and the answer are saved as one fact that is the person's own, and the question is marked answered with it; the agent that asked reads the answer from there. A question ends once: a second answer is refused.

**Use when:** The person picked an answer to a question in their own app.
**Do not use for:** An agent saving what it learnt: the MCP tool accounted_remember_fact. Closing a question without an answer: the app's question page. Attaching a receipt or invoice: upload it to the inbox (POST /documents or POST /inbox-items); an answer links no document.

**Pitfalls:**
- Exactly one of option_id and text; both or neither answers 400.
- A question already answered or closed answers 409 COMPANY_QUESTION_ALREADY_ENDED; one of another company 404 COMPANY_QUESTION_NOT_FOUND.
- A service account's key is refused (403): an answer is a person's own.
- Idempotency-Key is required: a retry with the same key answers the first call's result instead of a 409.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Request body:
```ts
{ option_id?: string, text?: string, locale?: "sv" | "en" }
```

Example request:
```json
{
  "option_id": "more_licenses"
}
```

Response `200`:
```ts
{
  data: { question_id: string, status: "answered", answered_at: string, fact_id: string, fact: string },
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
    "question_id": "6f1c2a40-0000-4000-8000-000000000001",
    "status": "answered",
    "answered_at": "2026-11-19T09:12:00.000Z",
    "fact_id": "2a3b4c5d-0000-4000-8000-000000000001",
    "fact": "Leverantören drog 4 990 kr den 3 november, mer än vanligt. Vad har ändrats? Svar: Fler licenser"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```
