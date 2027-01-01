<!-- GENERATED FILE, do not edit. Source: lib/api/v1 registry + scripts/api-skill/overlays. Regenerate with `npm run apiskill:generate`. -->

# Invoices (AR) endpoints

Accounts receivable invoices: draft -> send -> paid/credited; the F-series number is assigned at send, not create. Supplier bills you receive are a different resource: see suppliers.md. Customer and article registers: customers.md. Recurring invoice schedules (återkommande fakturor) create an invoice from the same lines every 1-24 months; ?stage=true proposes a schedule or a change for a person to approve. Collections: overdue invoices handed to the collections provider the company activated (the handover and escalations are staged for a person to approve in Accounted), the case on each invoice, and booking what the provider collected and paid out. Setting a customer invoice off against a supplier invoice of the same counterparty: setoffs.

Conventions (auth, envelope, pagination, dry-run, idempotency, standard errors)
are in SKILL.md and are not repeated per endpoint.

### `GET /api/v1/companies/{companyId}/collections/candidates`

**List the overdue customer invoices that could be handed over to the company's collections provider.**
`scope:invoices:read · risk:low · idempotent`

Overdue customer invoices (due date passed, Europe/Stockholm) that are issued and still owed, checked against the handover rules: SEK and a Swedish customer, at least the company's minimum, no open case, a complete postal address, an org number for a business, not time-barred, no ROT/RUT share refused by Skatteverket. The bank check (an unbooked payment that may be this invoice) and a consumer's age are checked when the invoice is handed over, not here.

**Use when:** Deciding which overdue invoices to stage for collection with accounted_send_invoice_to_collection.
**Do not use for:** Reading an invoice's case (accounted_get_collection_case) or listing every unpaid invoice (GET /invoices).

**Pitfalls:**
- needs_attestation=true means only a person can hand the invoice over in the web UI (the invoice has no delivery record, was imported, or the customer answered a reminder).
- COLLECTIONS_DISABLED or COLLECTIONS_NOT_ACTIVE: the company has not activated collections, or it is switched off on this installation.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `include_ineligible` | query | `boolean \| "true" \| "false"` | no | Also list overdue invoices that fail a check, with the checks they fail. |

Response `200`:
```ts
{
  data: {
    candidates: { invoice_id: string, invoice_number: string | null, customer_id: string | null, customer_name: string | null, due_date: string, overdue_days: number, claim_amount: number, remaining_amount: number, eligible: boolean, blocks: string[], needs_attestation: boolean }[]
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
    "candidates": [
      {
        "invoice_id": "7d1e…",
        "invoice_number": "F-1042",
        "customer_id": "1c2d…",
        "customer_name": "Kund AB",
        "due_date": "2026-09-01",
        "overdue_days": 33,
        "claim_amount": 12500,
        "remaining_amount": 12500,
        "eligible": true,
        "blocks": [],
        "needs_attestation": false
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

### `POST /api/v1/companies/{companyId}/collections/payments/{paymentId}/book`

**Book a payment a debtor made to the collections provider as a payment of the invoice.**
`scope:invoices:write · risk:high · idempotent · dry-run`

Books the capital the debtor paid on the day they paid, against the clearing account for money the provider holds (default 1689), with the provider's payment data rendered as the voucher's underlag. A payment the books refuse (a locked period, an invoice already paid) answers outcome needs_review with the reason and waits for a person. The dry run reads only and names the invoice and the clearing account; the staged booking pins the payment day.

**Use when:** accounted_list_collection_settlements lists a collected payment as pending or needs_review.
**Do not use for:** Payments the customer made to the company itself (mark the invoice paid; it is reported to the provider).

**Pitfalls:**
- A booked payment is corrected only with "Bokför om" under Avräkningar; a generic storno of its voucher is refused.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `paymentId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ payment_date?: string }
```

Example request:
```json
{}
```

Response `200`:
```ts
{
  data: {
    outcome: "booked" | "needs_review",
    journal_entry_id?: string | null,
    invoice_payment_id?: string,
    write_off_id?: string,
    already_booked?: boolean,
    reason?: string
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
    "outcome": "booked",
    "journal_entry_id": "je…",
    "already_booked": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/collections/settlements`

**List the payments debtors made to the collections provider and the provider's payouts, with how far each is booked.**
`scope:invoices:read · risk:low · idempotent · reversible`

Newest first, up to 200 of each. With settlement_id it also returns that payout's lines: the account each books to and the choices a person (or an approved staged booking) must make before it books. Served whatever the collections start gates say.

**Use when:** Before booking a collected payment or a payout, or to see what waits in Avräkningar.
**Do not use for:** Open collection cases (accounted_get_collection_case) or invoices not handed over.

**Pitfalls:**
- A payout in needs_mapping with reason possible_duplicate is answered by a person in the web UI, not by an agent.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `settlement_id` | query | `string` | no | A payout to read with its lines. |

Response `200`:
```ts
{
  data: {
    provider: string | null,
    settlements: { settlement_id: string, provider_settlement_ref: string, payment_date: string, amount: number, currency: string, status: string, needs_mapping_reason: string | null, journal_entry_id: string | null, voucher: string | null, bank_reference: string | null, acknowledged: boolean, duplicate_cleared: boolean, ignored_reason: string | null }[],
    collected_payments: { collected_payment_id: string, case_id: string, invoice_id: string, invoice_number: string | null, customer_name: string | null, paid_at: string, capital_paid: number, to_agency: number, status: string, review_reason: string | null, journal_entry_id: string | null, voucher: string | null, settlement_id: string | null }[],
    settlement: { settlement_id: string, provider_settlement_ref: string, payment_date: string, amount: number, currency: string, status: string, needs_mapping_reason: string | null, journal_entry_id: string | null, voucher: string | null, bank_reference: string | null, acknowledged: boolean, duplicate_cleared: boolean, ignored_reason: string | null, settlement_date: string | null, provider_status_ok: boolean, document_id: string | null, duplicate_of: { journal_entry_id: string, voucher: string | null } | null, lines: { position: number, kind: string, in_payout: boolean, amount: number, tax_amount: number, account_number: string | null, vat_account_number: string | null, chosen_by_person: boolean, needs_account: "vat" | "any" | null, needs_vat_account: boolean }[], voucher_preview: { account_number: string, debit: number, credit: number }[] | null } | null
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
    "provider": "Acme Inkasso",
    "settlements": [
      {
        "settlement_id": "5c1e…",
        "amount": 843.75,
        "status": "needs_mapping",
        "needs_mapping_reason": "vat_unconfirmed"
      }
    ],
    "collected_payments": [
      {
        "collected_payment_id": "8a2b…",
        "capital_paid": 1000,
        "status": "pending"
      }
    ],
    "settlement": {
      "settlement_id": "5c1e…",
      "lines": [
        {
          "position": 1,
          "kind": "agency_fee_vat",
          "needs_account": "vat"
        }
      ],
      "voucher_preview": null
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/collections/settlements/{settlementId}/book`

**Book a payout from the collections provider as one voucher, with the settlement PDF as its underlag.**
`scope:bookkeeping:write · risk:high · idempotent · dry-run`

Records the accounts chosen for the lines the ledger could not place (lines), books the payout's pending collected payments first, then posts one voucher dated the payout day: principal against the clearing account, the provider's fees and their VAT, the payout to the payout account. The dry run reads only and previews that voucher (voucher_lines); it refuses a payout the ledger cannot book with the choices given (409 COLLECTION_SETTLEMENT_NEEDS_PERSON with the reason). The staged booking pins the payout's day, amount, lines and voucher: a payout or voucher that changed before approval answers 409 COLLECTION_SETTLEMENT_CHANGED. A payout that still needs a person at commit answers outcome needs_mapping with the reason.

**Use when:** accounted_list_collection_settlements lists a payout as received or needs_mapping, and its lines show the choices to make.
**Do not use for:** A payout held as a possible duplicate of one booked by hand: a person answers that in Avräkningar.

**Pitfalls:**
- Pass a choice for every line with needs_account or needs_vat_account; VAT takes 2641 (deductible) or 6062 (cost) only.
- 409 COLLECTION_SETTLEMENT_POSSIBLE_DUPLICATE: a bank row of the payout already sits on a voucher.
- 409 COLLECTION_SETTLEMENT_CHANGED: read the payout again and stage a new booking.
- A payout day in the räkenskapsår right after the latest one, at most three months ahead, creates that year with the booking (the dry run names it in opens_fiscal_year), unless the latest is the company's first, is shorter than twelve months and can be extended. Any other date without an open fiscal year answers outcome needs_mapping with the reason no_fiscal_period.
- 409 COLLECTION_SETTLEMENT_NEEDS_PERSON at staging: details.reason and details.issues say what is missing (a line without an account, an unbooked collected payment, a payout that does not balance).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `settlementId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  lines?: { position: number, account_number?: string, vat_account_number?: string }[],
  payment_date?: string,
  expected_amount?: number,
  expected_lines?: { position: number, kind: string, amount: number, tax_amount: number }[],
  expected_voucher?: { account_number: string, debit: number, credit: number }[]
}
```

Example request:
```json
{
  "lines": [
    {
      "position": 1,
      "account_number": "2641"
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    outcome: "booked" | "needs_mapping",
    journal_entry_id?: string,
    already_booked?: boolean,
    acknowledged?: boolean,
    reason?: string,
    issues?: { reason: string, position: number | null }[]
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
    "outcome": "booked",
    "journal_entry_id": "je…",
    "acknowledged": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/invoice-designs`

**List the looks the company's invoices and quotes can print in.**
`scope:invoices:read · risk:low · idempotent`

Returns the invoice designs the company has added besides its standard look: logo, colours, font, layout, header and footer line. A company that runs two businesses under one organisation number has one for each. Send invoice_design_id on POST /invoices, PATCH /invoices/{id} or a recurring schedule to print in one. The company name, organisation number, address and payment details are the same on every design.

**Use when:** The user names a business or a look the invoice should go out in, and you need its id.
**Do not use for:** The standard look (GET /settings: invoice_primary_color, invoice_layout and the like).

**Pitfalls:**
- A company with only the standard look gets an empty list. The standard look has no id: it is invoice_design_id null.
- Designs are added and changed in the app, under Inställningar > Fakturor > Fakturamallar.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `include_archived` | query | `boolean \| "true" \| "false"` | no | true also lists archived designs. Default false. |

Response `200`:
```ts
{
  data: {
    designs: { invoice_design_id: string, name: string, own_logo: boolean, show_logo: boolean, logo_size: "small" | "standard" | "large", primary_color: string, accent_color: string, font_family: string, layout: "standard" | "letter" | "centered", header_text: string | null, footer_text: string | null, archived: boolean }[]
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
    "designs": [
      {
        "invoice_design_id": "4c2e…",
        "name": "Webbutiken",
        "own_logo": true,
        "show_logo": true,
        "logo_size": "standard",
        "primary_color": "#1f4d3a",
        "accent_color": "#666666",
        "font_family": "Helvetica",
        "layout": "centered",
        "header_text": null,
        "footer_text": "www.example.com",
        "archived": false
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

### `GET /api/v1/companies/{companyId}/invoices`

**List invoices for a company.**
`scope:invoices:read · risk:low · idempotent`

Cursor-paginated invoice list ordered by created_at DESC, id ASC (newest-registered first; the `invoice_date` column is the business date and is filterable via ?date_from / ?date_to but is not the sort key). Includes the customer name inline; pass ?expand=customer for the main fields of the customer card, ?expand=items for line items.

**Use when:** You need to enumerate invoices for a company: for AR reporting, payment matching, or building an invoice dashboard.
**Do not use for:** Fetching a single invoice you already know the id of: use GET /api/v1/companies/{companyId}/invoices/{id}. Supplier invoices are a different resource (supplier-invoices).

**Pitfalls:**
- ?updated_since returns invoices whose own row changed: payment, crediting, sending and draft edits all move updated_at. The line items (expand=items) are written just after the invoice row and do not move it, so a page read in between can return an invoice without its new lines; the next read inside your safety margin returns it with them at the same updated_at, so replace the copy you hold by id rather than skipping a row you already have. Three things never show: the reported status turning overdue as the due date passes (compare due_date yourself), the embedded customer fields (follow the customer list's own ?updated_since), and an unnumbered draft deleted outright, which leaves no row behind (a numbered draft is makulerad and does appear).
- Draft invoices have invoice_number=null until they are sent.
- payment_reference is the reference the invoice asks the payer to quote, the one its PDF prints; payment_reference_type says how it is built. ocr: the digits of invoice_number followed by a Luhn (10-modulen) check digit, 2 to 25 digits (invoice 2026-0042 gives 202600425). When the company setting invoice_ocr_length_digit is true, Bankgirot's length digit stands before the check digit (202600425 becomes 2026004206), for a bankgiro whose OCR control also checks the length; without it the reference fits a control of the check digit alone. invoice_number: the invoice number as it is, written as the message of the payment. An invoice carries ocr when it is printed in Swedish with a bankgiro or plusgiro and the company has not turned the OCR reference off, otherwise invoice_number; the value follows those settings, as the PDF does. Both are null when the document asks for no payment under a reference: no number yet (a draft), a credit note, a quote, a proforma, a delivery note, an invoice debited by Autogiro. An incoming payment is matched under either form.
- reminder_level, reminder_sent_at and reminder_count are the payment reminders Accounted emailed for the invoice: the latest one's level (1 to 3) and time, and how many were sent. Level and time are null and the count 0 when none was sent; a paid invoice keeps the ones it got. These reminders add no fee and no interest, so amount_to_pay and remaining_amount are the same with or without them. Sent means the mail was handed over, not that it was read, and a reminder sent by a collections provider is not counted. A new reminder does not move updated_at: read these fields again instead of waiting for the invoice to show under ?updated_since.
- remaining_amount is what the books have open after payments (paid_amount) and the invoice's issued credit notes, to the öre, never below 0 (a part-paid invoice asks for it plus ore_rounding_amount, unless it is credited in part or a payment has taken the öre already); use status=paid or remaining_amount=0 to filter for closed invoices. A full credit sets it to 0 and the status to credited. A partial credit (POST /invoices/{id}/credit with lines) lowers it by what it credits and keeps the invoice's status; the credit that covers the rest of the total moves it to credited.
- A credit note is a row of its own with a total below zero. One issued in Accounted stays at status=sent (one imported from another system can be credited), and credited_invoice_id on the detail endpoint names the invoice it credits. status=credited marks the invoice its credit notes cover in full.
- Ordering is by created_at (registration time), not invoice_date. Backdated invoices therefore appear where they were created, not where their date falls: filter on ?date_from / ?date_to when you care about the business date.
- Cursor pagination: pass ?cursor=<next_cursor> from the previous response. A stale or tampered cursor is ignored and the first page is returned again.
- Quotes (document_type=quote, offert) carry valid_until and quote_status (open | accepted | declined | expired). "expired" is derived: an open quote past valid_until; filter with ?quote_status=expired. Quotes never book and are never payable: convert an accepted quote to an invoice in the dashboard first.
- The register holds invoices issued in Accounted and invoices registered from the books (already booked, linked to their verifikat). A company migrated or backfilled mid-year can still have customer invoices that exist only as journal entries and are NOT in this list. Check meta.coverage: when has_pre_register_invoices is true, treat periods before covers_from as not answered by this endpoint (query journal entries instead).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `status` | query | `"draft" \| "sent" \| "paid" \| "partially_paid" \| "overdue" \| "cancelled" \| "credited" \| "written_off"` | no | Only invoices in this status. overdue = past due_date with remaining_amount > 0, partially_paid included. |
| `customer_id` | query | `string` | no | Only invoices to this customer (id). |
| `document_type` | query | `"invoice" \| "proforma" \| "delivery_note" \| "quote"` | no | Only this document type. Default: every type. |
| `quote_status` | query | `"open" \| "accepted" \| "declined" \| "expired"` | no | Quotes only (implies document_type=quote). expired = open with valid_until before today. |
| `currency` | query | `string` | no | 3-letter ISO 4217 code, uppercase (e.g. SEK, EUR). |
| `date_from` | query | `string` | no | YYYY-MM-DD. Invoices with invoice_date on or after this date. |
| `date_to` | query | `string` | no | YYYY-MM-DD. Invoices with invoice_date on or before this date. |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |
| `updated_since` | query | `string` | no | ISO 8601 timestamp. Return only rows created or changed at or after it, ordered by updated_at then id (oldest change first) instead of the default order. Store the updated_at of the last row you received and pass it back minus a safety margin of a few minutes, and replace the copy you hold of each returned row by its id: a row returned again inside the margin can carry the same updated_at with newer embedded data, such as invoice lines written just after the invoice. |
| `expand` | query | `string` | no | Comma-separated related records to embed: customer, items. An unknown key returns 400 VALIDATION_ERROR. |

Response `200`:
```ts
{
  data: { id: string, handle?: string, invoice_number: string | null, external_invoice_number: string | null, is_self_billed: boolean, customer_id: string, customer_name: string, invoice_date: string, due_date: string, status: "draft" | "sent" | "paid" | "partially_paid" | "overdue" | "cancelled" | "credited" | "written_off", document_type: "invoice" | "proforma" | "delivery_note" | "quote", valid_until: string | null, quote_status: "open" | "accepted" | "declined" | "expired" | null, currency: string, subtotal: number, vat_amount: number, total: number, amount_to_pay: number, ore_rounding_amount: number, remaining_amount: number, payment_reference: string | null, payment_reference_type: "ocr" | "invoice_number" | null, reminder_level: number | null, reminder_sent_at: string | null, reminder_count: number, paid_at: string | null, created_at: string, updated_at: string, customer?: { id: string, name: string, customer_type: string, email: string | null, country: string | null, archived_at: string | null }, items?: { id: string, sort_order: number | null, description: string, quantity: number | null, unit: string | null, unit_price: number | null, line_total: number | null, vat_rate: number, vat_amount: number, created_at: string }[] }[],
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
      "invoice_number": "2026-0042",
      "customer_id": "a8f1…",
      "customer_name": "Acme AB",
      "invoice_date": "2026-05-01",
      "due_date": "2026-05-31",
      "status": "sent",
      "document_type": "invoice",
      "currency": "SEK",
      "subtotal": 10000,
      "vat_amount": 2500,
      "total": 12500,
      "amount_to_pay": 12500,
      "ore_rounding_amount": 0,
      "remaining_amount": 12500,
      "payment_reference": "202600425",
      "payment_reference_type": "ocr",
      "reminder_level": null,
      "reminder_sent_at": null,
      "reminder_count": 0,
      "paid_at": null,
      "created_at": "2026-05-01T09:14:33Z"
    }
  ],
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12",
    "next_cursor": null,
    "coverage": {
      "covers_from": "2026-05-01",
      "has_pre_register_invoices": true
    }
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices`

**Create a draft invoice, proforma, or delivery note.**
`scope:invoices:draft|invoices:write · risk:medium · idempotent · dry-run · reversible`

Creates an invoice in draft status. The F-series invoice_number is allocated atomically on the first send action (PR-B-2b). Per-item VAT rates are validated against the customer's allowed rates (mixed-rate invoices supported). Non-SEK invoices are converted to SEK at the Riksbanken exchange rate fetched at create time and read again when :send issues the invoice. An invoice can state its own VAT treatment (vat_treatment, delivery_country for goods shipped abroad: export ruta 36, intra-EU supply ruta 35; reverse_charge_domestic for construction services, ruta 41; outside_scope for a räntefaktura's dröjsmålsränta, no ruta) instead of the customer's, validated against the legal preconditions, or be made under the company's VAT registration in another country (vat_registration_id). Supports skattereduktion lines (items[].deduction_type = "rot"|"rut"|"gron_teknik" with invoice-level deduction_personnummer + deduction_housing_designation, or deduction_apartment_number + deduction_brf_org_number for bostadsrätt), article linkage (items[].article_id + optional revenue_account override from the artikelregister), and project/cost-centre tagging (default_dimensions / items[].dimensions). Idempotent (mandatory Idempotency-Key). Dry-runnable: the preview returns the validated would-be invoice + items with computed totals; no journal entry is involved at draft stage (posting happens on :send). Set is_self_billed=true (with external_invoice_number + received_date) to instead register a received self-billing invoice (mottagen självfaktura, ML 17 kap 15§): a sale booked immediately with the counterparty's number, not a draft.

**Use when:** You need to issue a new invoice, proforma, or delivery note. Use dry-run first to confirm VAT calculations and currency conversion before committing.
**Do not use for:** Updating an existing invoice (PATCH instead, drafts only). Issuing a credit note (use POST /:id:credit in PR-B-2b). Posting a previously-created draft to the journal (use POST /:id:send in PR-B-2b).

**Pitfalls:**
- Idempotency-Key is mandatory; calls without it return 400.
- For mixed-rate invoices, set vat_rate per item explicitly. Items where vat_rate is omitted use the customer's default rate from getVatRules(), except for a customer with services_supplied_abroad: there only a service line takes the 0 % default, and a line of a goods article (type vara) or a ROT, RUT or grön teknik line takes the domestic 25 %.
- Non-SEK currencies take Riksbanken's rate for the delivery date, else the invoice date. A day up to a week ahead takes the latest known rate. When there is none the invoice is still created, with null SEK fields, and :send and :mark-sent read one. :mark-sent keeps a rate the draft holds, since the customer may already have the invoice.
- invoice_number is null on creation. The number is allocated atomically when the invoice transitions out of draft. Counting on a specific number at create time is a bug.
- document_type='delivery_note' produces no VAT and a different number sequence (D-series). Most use cases want the default document_type='invoice'.
- document_type='quote' (offert) requires valid_until (YYYY-MM-DD, the expiry; due_date mirrors it). A quote is numbered OF-nnn from its own series at create, starts as quote_status='open', never posts a journal entry, never emits invoice.created and cannot be sent-and-booked or paid: record the customer decision with POST /invoices/{id}/quote-status and convert an accepted quote to an invoice in the dashboard.
- is_self_billed=true registers a self-billing invoice your CUSTOMER issued on your behalf (a sale for you). It is booked immediately (not a draft, no F-number), so external_invoice_number and received_date are required and it is NOT dry-run-free of side effects on the live call. Do NOT set it for a normal invoice you issue yourself.
- A self-billed sale books VAT per rate as the customer's document does: on the summed base of each rate, or the figure in vat_breakdown (percent rates, [{ vat_rate: 25, vat_amount: 1967.2 }]) when it lies within half an öre per line of that; else 400 VAT_BREAKDOWN_MISMATCH. vat_breakdown without is_self_billed returns 400 VALIDATION_ERROR.
- A key whose membership in the company has the Invoicing role (invoicer) cannot register a self-billed sale: is_self_billed returns 403 FORBIDDEN (details.code INVOICER_ROUTE_NOT_ALLOWED) before anything is read, as in the dashboard.
- Project/cost-center tagging: pass default_dimensions ({"6":"P001"} = project, {"1":"KS01"} = kostnadsställe) for the whole invoice and/or items[].dimensions per line (per-line wins per key). Tags are stored on the draft and applied to the journal entry lines when the invoice is sent. When the company has the dimension registry enabled, unknown or archived codes are rejected at :send with 400 DIMENSION_VALIDATION_FAILED — list valid codes via GET /dimensions.
- ROT/RUT: set items[].deduction_type ("rot"|"rut") on labor lines plus labor_hours and work_type (Skatteverket arbetstypskod). The invoice must carry a personnummer AND housing info: deduction_housing_designation (fastighetsbeteckning) for småhus, or deduction_apartment_number + deduction_brf_org_number for bostadsrätt. Without deduction_personnummer, the personnummer on the customer card is used when the customer is an individual and the card holds a valid one; the response shows its last four digits (deduction_personnummer_last4) as for one you send, and the invoice PDF prints it as on every ROT/RUT invoice (birth date shown, last four digits hidden). The deduction is computed server-side: each line gets the full 30 % (ROT) or 50 % (RUT) unless you send deduction_amount (see below); the response exposes deduction_total and remaining_amount = total - deduction_total (Skatteverket pays the rest via 1513). Validation failures return 400 INVOICE_CREATE_ROT_RUT_VALIDATION, as does a deduction line on a quote, proforma or delivery note (a skattereduktion exists on an invoice only).
- A lower ROT or RUT than the lines give: send the invoice-level deduction_amount in whole kronor, e.g. 12000 when the buyer has only that much of the year's ceiling left. The lines, the prices and the VAT stay as they are, the customer pays the rest, and the begäran om utbetalning asks for that amount. It is spread over the deduction lines in proportion (items[].deduction_amount in the response), never higher than they give together. SEK invoices whose deduction lines are all ROT or all RUT only, not grön teknik; anything else returns 400 INVOICE_CREATE_ROT_RUT_VALIDATION. Omit it, or send null, for the full deduction.
- Several buyers who share the skattereduktion (ROT, RUT or grön teknik): send deduction_buyers, two to ten of { name, personnummer, share_percent }, in place of deduction_personnummer. share_percent has at most two decimals and totals 100; leave it out on every buyer to share equally. A buyer with the customer's name may leave out personnummer when the customer card has it. SEK invoices only. The invoice prints each buyer with their part in whole kronor, and the begäran om utbetalning has one ärende per buyer. The response shows deduction_buyers with id, name, personnummer_last4, share_percent and amount. A buyer who would get 0 kr, shares that do not total 100 and a repeated personnummer return 400 INVOICE_CREATE_ROT_RUT_VALIDATION.
- Grön teknik: items[].deduction_type "gron_teknik" on the labor AND material lines of the installation, work_type INSTALLATION_SOLCELLER (15 %), INSTALLATION_LAGRING or INSTALLATION_LADDPUNKT (50 %) of the line total incl. VAT. Put labor and material on lines of their own (the invoice must show the cost of labor and of material); travel, freight, machinery, projektering and rented material stay on lines without a deduction. At a fixed price (totalentreprenad) Skatteverket counts labor and material as 97 % of the price: flag a line with 97 % of it and leave 3 % on an unflagged line. Selling material only gives no reduction. labor_hours (the hours actually worked, also at a fixed price) are required on at least one line per installation type, not on every line. Personnummer and housing info are required as for ROT. The yearly ceiling is 50 000 kr per person, separate from ROT/RUT (a warning, never an error). A grön teknik line cannot share an invoice with ROT/RUT lines (400 INVOICE_CREATE_ROT_RUT_VALIDATION). The payout file comes from POST /api/rot-rut/payout-file with deduction_type gron_teknik, uploaded in Skatteverket's e-tjänst for grön teknik.
- Articles: pass items[].article_id (from the artikelregister, GET /articles) to link a line to a catalog article; price/description are still taken from the request body (the API never auto-fills from the article: send the values you want on the invoice). items[].revenue_account is the legacy wire name for an optional BAS class 1-3 posting-account override and is validated against the chart of accounts.
- Per-invoice VAT treatment (vat_treatment + delivery_country): the customer decides by default; an invoice can state its own supply instead. delivery_country is the ISO code of the country the GOODS are transported to, and setting it makes the invoice a supply of goods. vat_treatment export + delivery_country outside the EU (e.g. a Swedish buyer, goods shipped to NO) = export of goods: 0 %, revenue 3105, moms_ruta 36, notice "Export, undantagen från skatteplikt, ML 10 kap. 64 §". vat_treatment reverse_charge + delivery_country in another EU member state = intra-EU supply of goods: 0 %, revenue 3108, moms_ruta 35, periodisk sammanställning, notice citing Article 138 / ML 10 kap. 42 §; it needs the customer's vat_number to be its VIES-validated number from a member state other than Sweden (a Swedish buyer qualifies when its card carries its number from that state; its SE number does not, and a per-invoice buyer VAT number is not supported yet). vat_treatment standard = Swedish VAT at the line rates, always allowed (e.g. no export evidence, or a consumer in another member state under the distance-sales threshold). Without delivery_country, export / reverse_charge are the services treatments (3305 ruta 40, notice "Tjänst tillhandahållen utomlands, ej svensk moms, ML 6 kap. 33 §" / 3308 ruta 39) and only accepted where the customer already gets them. delivery_country alone implies the treatment (SE = standard, EU = reverse_charge, elsewhere = export). Use XI for Northern Ireland. A goods treatment allows only 0 % on its priced lines (omit vat_rate); invoice a Swedish-VAT supply separately. Refusals are 400 INVOICE_VAT_TREATMENT_DELIVERY_COUNTRY_REQUIRED, _DELIVERY_COUNTRY_MISMATCH, _BUYER_VAT_NUMBER_REQUIRED (details.reason) and _NOT_VAT_REGISTERED: the invoice never gets 0 % without the facts. The dry run returns vat_treatment, moms_ruta, reverse_charge_text, vat_treatment_override and delivery_country: check them before sending. vat_treatment reverse_charge_domestic = omvänd betalningsskyldighet for construction services (ML 16 kap. 13 §: the buyer is a construction business and the supply a construction service, which only the seller can state): 0 %, revenue 3231, moms_ruta 41, notice "Omvänd betalningsskyldighet, byggtjänster, ML 16 kap. 13 §", the buyer's VAT number printed. It needs customer_type swedish_business and a Swedish vat_number (SE + 12 digits) on the customer, takes no delivery_country and allows only 0 % lines; refusals are 400 INVOICE_VAT_TREATMENT_DOMESTIC_BUYER_REQUIRED (details.reason: private_person, not_swedish_business, missing, not_swedish_vat_number) and _DELIVERY_COUNTRY_MISMATCH. vat_treatment outside_scope = no Swedish VAT and no ruta, for an amount that is not a supply: today the dröjsmålsränta of a räntefaktura (compensation for a late payment, ML 8 kap. 2-3 §§). Every priced line is 0 % with revenue_account on an interest-income account (825x, 826x, 831x or 836x, e.g. 8313), no delivery_country, notice "Utanför svensk mervärdesskatt: ingen omsättning i Sverige"; refusals are 400 INVOICE_VAT_TREATMENT_OUTSIDE_SCOPE_LINE (details.rows) and _DELIVERY_COUNTRY_MISMATCH. The Dröjsmålsränta page in the app makes such drafts from GET /invoices/late-payment-interest and marks the charged invoices; a draft made here does not.
- VAT registration in another country: vat_registration_id (GET /vat/registrations) makes the invoice under that number instead of the Swedish one, for goods sold from that country. It is chosen per invoice, not per customer. vat_treatment is then read from that country and has to be sent: standard = its VAT at the line rates (percent, one of the registration's rates; omitted = its highest, an article's Swedish rate is not used); reverse_charge_domestic = the buyer owes the VAT there, 0 %; reverse_charge + delivery_country = goods to a business in another EU country, SE included, 0 %; export + delivery_country = goods out of the EU, 0 %. A registration outside the EU has only standard and export, and its export is to any other country, Sweden included. An invoice is one of these: invoice another kind of sale separately. The invoice prints the registration's number (seller_vat_number), each line gets the registration's accounts (revenue_account, and vat_account for the VAT), and moms_ruta is null: the sale is in neither the momsdeklaration nor the periodisk sammanställning. Goods the seller sends from Sweden and installs in the country belong in ruta 42 of the momsdeklaration all the same: that figure is not worked out. A sale with the country's VAT to a private person in another EU country carries the warning LOCAL_VAT_TO_CONSUMER_IN_OTHER_COUNTRY: goods sent there carry that country's VAT instead. is_self_billed takes no vat_registration_id. Refusals are 400 INVOICE_VAT_REGISTRATION_TREATMENT_REQUIRED (details.allowed), _DELIVERY_COUNTRY (details.required), _BUYER_VAT_NUMBER (details.reason), _NOT_VALID_ON_DATE, _CURRENCY (local VAT is invoiced in the currency of the registration), _CASH_METHOD (faktureringsmetoden only) and _LINE_UNSUPPORTED (no ROT/RUT, no accrual period, sales accounts only), 409 INVOICE_VAT_REGISTRATION_ACCOUNT_MISSING and 404 VAT_REGISTRATION_NOT_FOUND. What only the seller can know is not checked: in the Netherlands the buyer owes the VAT when it is established there (a Dutch VAT number alone is not enough), in France when it has a French VAT number.
- EU customers: reverse charge (0 %, ruta 39) needs customer_type eu_business, a VIES-validated vat_number and a country other than SE. When any of those is missing the invoice is created WITH Swedish VAT and the 201 carries meta.warnings (codes EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED, EU_BUSINESS_VAT_NUMBER_MISSING, EU_BUSINESS_COUNTRY_IS_SE, each with a remediation). A Swedish rate set explicitly on a line to a validated EU or non-EU business is accepted (taxed-where-performed supplies) but flagged as SWEDISH_VAT_TO_REVERSE_CHARGE_CUSTOMER / SWEDISH_VAT_TO_EXPORT_CUSTOMER. Warnings never fail the request; read them before sending. Dry-run returns the same list.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  customer_id: string,
  invoice_date: string,
  due_date: string,
  delivery_date?: string | "",
  currency: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD",
  document_type?: "invoice" | "proforma" | "delivery_note" | "quote",
  valid_until?: string | "",
  your_reference?: string,
  our_reference?: string,
  invoice_marking?: string,
  delivery_address?: {
    name?: string | null,
    address_line1?: string | null,
    address_line2?: string | null,
    postal_code?: string | null,
    city?: string | null,
    country?: string | "" | null
  } | null,
  notes?: string,
  payment_link_url?: string | "",
  payment_link_auto?: boolean,
  qr_mode?: "auto" | "bank_app" | "swish" | "payment_link" | "none" | null,
  invoice_design_id?: string | "" | null,
  deduction_personnummer?: string,
  deduction_buyers?: { id?: string, name?: string, personnummer?: string, share_percent?: number | null }[],
  deduction_amount?: number | null,
  deduction_housing_designation?: string,
  deduction_apartment_number?: string,
  deduction_brf_org_number?: string | "",
  save_as_draft?: boolean,
  ore_rounding?: boolean,
  default_dimensions?: Record<string, string>,
  is_self_billed?: boolean,
  external_invoice_number?: string | "",
  self_billing_agreement_ref?: string,
  received_date?: string | "",
  vat_breakdown?: { vat_rate: 0 | 6 | 12 | 25, vat_amount: number }[],
  payment_cash_account_id?: string | "" | null,
  vat_treatment?: "standard" | "export" | "reverse_charge" | "reverse_charge_domestic" | "outside_scope" | null,
  delivery_country?: string | null,
  vat_registration_id?: string | null,
  items: { line_type?: "product" | "text", description: string, quantity: number, unit: string, unit_price: number, discount_percent?: number | null, amount_only?: boolean, vat_rate?: number, article_id?: string | null, revenue_account?: string | null, sales_order_item_id?: string | null, deduction_type?: "rot" | "rut" | "gron_teknik" | null, labor_hours?: number | null, work_type?: string | null, housing_designation?: string | null, apartment_number?: string | null, brf_org_number?: string | "" | null, accrual_period_start?: string | null, accrual_period_end?: string | null, accrual_balance_account?: string | null, dimensions?: Record<string, string> }[]
}
```

Example request:
```json
{
  "customer_id": "a8f1…",
  "invoice_date": "2026-05-12",
  "due_date": "2026-06-11",
  "currency": "SEK",
  "items": [
    {
      "description": "Konsultation",
      "quantity": 8,
      "unit": "tim",
      "unit_price": 1250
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
    invoice_number: string | null,
    external_invoice_number?: string | null,
    is_self_billed?: boolean,
    customer_id: string,
    invoice_date: string,
    due_date: string,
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
    amount_to_pay: number,
    ore_rounding_amount: number,
    ore_rounding?: boolean | null,
    credited_ore_rounding?: number | null,
    vat_treatment: string | null,
    vat_rate: number | null,
    moms_ruta: string | null,
    vat_treatment_override: string | null,
    delivery_country: string | null,
    vat_registration_id?: string | null,
    seller_vat_number?: string | null,
    your_reference: string | null,
    our_reference: string | null,
    invoice_marking: string | null,
    notes: string | null,
    payment_link_url: string | null,
    stripe_payment_link_id: string | null,
    payment_link_auto: boolean,
    payment_cash_account_id: string | null,
    payment_details: Record<string, string | null> | null,
    qr_mode: string | null,
    invoice_design_id: string | null,
    reverse_charge_text: string | null,
    credited_invoice_id: string | null,
    document_type: string,
    converted_from_id: string | null,
    valid_until?: string | null,
    quote_status?: string | null,
    quote_decided_at?: string | null,
    paid_at: string | null,
    paid_amount: number | null,
    remaining_amount: number,
    default_dimensions: Record<string, string>,
    deduction_total: number,
    deduction_personnummer_last4: string | null,
    created_at: string,
    updated_at: string,
    deduction_buyers?: { id: string, name: string, personnummer_last4: string, share_percent: number | null, amount: number | null }[],
    items?: { id: string, sort_order: number | null, line_type: string, description: string, quantity: number | null, unit: string | null, unit_price: number | null, discount_percent: number, amount_only: boolean, line_total: number | null, vat_rate: number, vat_amount: number, article_id: string | null, article_number: string | null, revenue_account: string | null, vat_account: string | null, deduction_type: string | null, deduction_amount: number, labor_hours: number | null, work_type: string | null, housing_designation: string | null, apartment_number: string | null, brf_org_number: string | null, accrual_period_start: string | null, accrual_period_end: string | null, accrual_balance_account: string | null, dimensions: Record<string, string>, sales_order_item_id: string | null, created_at: string }[]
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
    "invoice_number": null,
    "customer_id": "a8f1…",
    "invoice_date": "2026-05-12",
    "due_date": "2026-06-11",
    "status": "draft",
    "currency": "SEK",
    "subtotal": 10000,
    "vat_amount": 2500,
    "total": 12500,
    "amount_to_pay": 12500,
    "ore_rounding_amount": 0,
    "remaining_amount": 12500
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/invoices/{id}`

**Retrieve a single invoice by id.**
`scope:invoices:read · risk:low · idempotent`

Returns the full invoice record with the customer embedded. Pass ?expand=items for line items, ?expand=payments for payment history, or ?expand=items,payments for both.

**Use when:** You have an invoice id (from a webhook, the list endpoint, or a customer transaction) and need the full record including amounts, dates, status, and the customer details.
**Do not use for:** Listing invoices (use GET /api/v1/companies/{companyId}/invoices). Bookkeeping verifikationer tied to the invoice (use the journal-entries endpoints in a later phase).

**Pitfalls:**
- Returns 404 if the invoice does not belong to the company in the URL: does not leak existence across companies.
- paid_at and remaining_amount can lag behind the latest payment by a few seconds during high-volume reconciliation.
- total is the exact invoice total the books carry; amount_to_pay is what the invoice asks the customer for: total after öresavrundning (ore_rounding_amount), minus any ROT/RUT deduction. Reconcile payments against amount_to_pay. remaining_amount is what the books have open, to the öre. What a part-paid invoice still asks for is remaining_amount plus ore_rounding_amount, less any öre a payment has taken already: with 500 paid of 999.75 asked for as 1000, remaining_amount is 499.75 and the PDF, the payment QR and the reminder ask for 500. After a partial credit it is remaining_amount. A credit note carries the credited invoice's rounding choice, so a whole credit of an unpaid invoice has the same ore_rounding_amount with the opposite sign; one of a paid invoice gives back what was paid, stated in credited_ore_rounding (null there: the same rounding as the invoice). An issued invoice keeps the rounding it was issued with: a later change of the company setting changes neither field.
- payment_reference is the reference the invoice asks the payer to quote, the one its PDF prints; payment_reference_type says how it is built. ocr: the digits of invoice_number followed by a Luhn (10-modulen) check digit, 2 to 25 digits (invoice 2026-0042 gives 202600425). When the company setting invoice_ocr_length_digit is true, Bankgirot's length digit stands before the check digit (202600425 becomes 2026004206), for a bankgiro whose OCR control also checks the length; without it the reference fits a control of the check digit alone. invoice_number: the invoice number as it is, written as the message of the payment. An invoice carries ocr when it is printed in Swedish with a bankgiro or plusgiro and the company has not turned the OCR reference off, otherwise invoice_number; the value follows those settings, as the PDF does. Both are null when the document asks for no payment under a reference: no number yet (a draft), a credit note, a quote, a proforma, a delivery note, an invoice debited by Autogiro. An incoming payment is matched under either form.
- reminder_level, reminder_sent_at and reminder_count are the payment reminders Accounted emailed for the invoice: the latest one's level (1 to 3) and time, and how many were sent. Level and time are null and the count 0 when none was sent; a paid invoice keeps the ones it got. These reminders add no fee and no interest, so amount_to_pay and remaining_amount are the same with or without them. Sent means the mail was handed over, not that it was read, and a reminder sent by a collections provider is not counted. A new reminder does not move updated_at: read these fields again instead of waiting for the invoice to show under ?updated_since.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `expand` | query | `string` | no | Comma-separated related records to embed: items, payments. An unknown key returns 400 VALIDATION_ERROR. |

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    invoice_number: string | null,
    external_invoice_number?: string | null,
    is_self_billed?: boolean,
    customer_id: string,
    invoice_date: string,
    due_date: string,
    delivery_date: string | null,
    status: string,
    currency: string,
    exchange_rate: number | null,
    exchange_rate_date: string | null,
    subtotal: number | null,
    subtotal_sek: number | null,
    vat_amount: number | null,
    vat_amount_sek: number | null,
    total: number,
    total_sek: number | null,
    amount_to_pay: number,
    ore_rounding_amount: number,
    ore_rounding?: boolean | null,
    credited_ore_rounding?: number | null,
    vat_treatment: string | null,
    vat_rate: number | null,
    moms_ruta: string | null,
    vat_treatment_override: string | null,
    delivery_country: string | null,
    vat_registration_id?: string | null,
    seller_vat_number?: string | null,
    your_reference: string | null,
    our_reference: string | null,
    invoice_marking: string | null,
    notes: string | null,
    payment_link_url: string | null,
    stripe_payment_link_id: string | null,
    payment_link_auto: boolean,
    payment_cash_account_id: string | null,
    payment_details: Record<string, string | null> | null,
    qr_mode: string | null,
    invoice_design_id: string | null,
    reverse_charge_text: string | null,
    credited_invoice_id: string | null,
    document_type: string,
    converted_from_id: string | null,
    valid_until?: string | null,
    quote_status?: string | null,
    quote_decided_at?: string | null,
    paid_at: string | null,
    paid_amount: number | null,
    remaining_amount: number,
    default_dimensions: Record<string, string>,
    deduction_total: number,
    deduction_personnummer_last4: string | null,
    created_at: string,
    updated_at: string,
    payment_reference?: string | null,
    payment_reference_type?: "ocr" | "invoice_number" | null,
    reminder_level?: number | null,
    reminder_sent_at?: string | null,
    reminder_count?: number,
    deduction_buyers?: { id: string, name: string, personnummer_last4: string, share_percent: number | null, amount: number | null }[],
    customer: { id: string, name: string, customer_type: string, email: string | null, phone: string | null, address_line1: string | null, address_line2: string | null, postal_code: string | null, city: string | null, address_state: string | null, country: string | null, org_number: string | null, vat_number: string | null, vat_number_validated: boolean, default_payment_terms: number | null, notes: string | null, archived_at: string | null, created_at: string, updated_at: string } | null,
    items?: { id: string, sort_order: number | null, line_type: string, description: string, quantity: number | null, unit: string | null, unit_price: number | null, discount_percent: number, amount_only: boolean, line_total: number | null, vat_rate: number, vat_amount: number, article_id: string | null, article_number: string | null, revenue_account: string | null, vat_account: string | null, deduction_type: string | null, deduction_amount: number, labor_hours: number | null, work_type: string | null, housing_designation: string | null, apartment_number: string | null, brf_org_number: string | null, accrual_period_start: string | null, accrual_period_end: string | null, accrual_balance_account: string | null, dimensions: Record<string, string>, sales_order_item_id: string | null, created_at: string }[],
    payments?: { id: string, payment_date: string, amount: number, currency: string | null, exchange_rate: number | null, exchange_rate_difference: number | null, journal_entry_id: string | null, transaction_id: string | null, notes: string | null, created_at: string }[]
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
    "invoice_number": "2026-0042",
    "customer_id": "a8f1…",
    "customer": {
      "id": "a8f1…",
      "name": "Acme AB"
    },
    "invoice_date": "2026-05-01",
    "due_date": "2026-05-31",
    "status": "sent",
    "total": 12500,
    "amount_to_pay": 12500,
    "ore_rounding_amount": 0,
    "remaining_amount": 12500,
    "payment_reference": "202600425",
    "payment_reference_type": "ocr",
    "reminder_level": 1,
    "reminder_sent_at": "2026-06-15T06:00:12Z",
    "reminder_count": 1,
    "paid_at": null,
    "created_at": "2026-05-01T09:14:33Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/invoices/{id}`

**Update a draft invoice (metadata fields, optionally replacing line items).**
`scope:invoices:draft|invoices:write · risk:low · idempotent · dry-run · reversible`

Partial update for invoices in draft status. Allowed fields: invoice_date, due_date, delivery_date, your_reference, our_reference, notes, default_dimensions (project/cost-centre tags, e.g. {"6":"P001"}; replaces the whole bag), vat_treatment + delivery_country (the per-invoice VAT treatment) and vat_registration_id (a VAT registration in another country), same rules as POST /invoices, deduction_amount (a lower ROT or RUT than the lines give), and an optional items array. When items is present, it fully REPLACES the draft's line items and subtotal / VAT / total are recomputed against the invoice's existing customer (same validation as POST /invoices); when omitted, items and totals are unchanged, but a draft in a foreign currency gets its exchange rate and *_sek amounts read again for its date. customer_id, currency, and document_type are immutable: replace those by deleting the draft and recreating it. Returns 409 INVOICE_UPDATE_NOT_DRAFT if the invoice is no longer in draft status. Idempotent and dry-runnable.

**Use when:** You need to correct a typo, push the due date, update a customer reference, or rewrite the line items on a draft you have not sent yet. The invoice number stays null until the first :send action.
**Do not use for:** Updating a sent / paid / credited invoice (those are immutable per ML 17 kap; issue a credit note via POST /:id:credit in PR-B-2b). Changing currency or customer: drafts are cheap to delete and recreate.

**Pitfalls:**
- Idempotency-Key is mandatory.
- A 409 INVOICE_UPDATE_NOT_DRAFT means the invoice has been sent / paid / credited / cancelled. The DELETE handler on this path uses its own code, INVOICE_DELETE_NOT_DRAFT.
- items is a FULL REPLACE (no per-line merge): send the complete new line set, minimum one item. Omitting items keeps the current lines untouched. VAT rates are re-validated against the customer type and totals are recomputed server-side.
- items are always built against the invoice's EXISTING customer: customer_id cannot change on PATCH.
- ROT/RUT lines (sent in items, or the draft's own lines rebuilt by a vat_treatment change) keep the personnummer stored on the draft. A draft without one takes the personnummer on the customer card when the customer is an individual and the card holds a valid one, as on POST /invoices; otherwise the update returns 400 INVOICE_CREATE_ROT_RUT_VALIDATION.
- deduction_amount sets a lower ROT or RUT than the lines give, as on POST /invoices, with or without items; null goes back to the full deduction. Omitting it keeps the lower amount the draft has, also when items are replaced. New lines that give less than that amount return 400 INVOICE_CREATE_ROT_RUT_VALIDATION: send deduction_amount with them.
- vat_treatment and delivery_country are a pair: sending either replaces both (null clears), omitting both keeps the draft's. Changing them re-decides the VAT of the lines even without items: the current lines are rebuilt, so a draft whose lines carry 25 % cannot become an export of goods until its lines are 0 % (send items with vat_rate 0 or omitted). A draft that states its own treatment keeps it across edits that do not mention it, and falls back to the customer's treatment (the statement cleared) if a later customer change no longer supports it.
- vat_registration_id stands on its own: a new vat_treatment keeps the draft's registration. Another registration, or null (back to the Swedish number), drops a vat_treatment and delivery_country that are not sent again, because they mean another sale there: send vat_treatment with a new registration. Send items too: the rates on the current lines belong to the number they were written under, so a change without items returns 400 VALIDATION_ERROR (details.field items). Each line gets the new registration's accounts.
- default_dimensions replaces the entire bag (no per-key merge): read the current value first if you want to add a tag. Send {} to clear all tags. Codes are validated against the dimension registry at :send, not at PATCH time.
- When items are replaced, the VAT treatment is decided again from the customer's current row (customer_type, vat_number validation, country), so it can differ from the draft's stored one: an eu_business whose country is SE gets Swedish VAT, never reverse charge. The 200 may carry meta.warnings about the treatment (same codes as POST /invoices: EU_BUSINESS_VAT_NUMBER_NOT_VALIDATED, EU_BUSINESS_VAT_NUMBER_MISSING, EU_BUSINESS_COUNTRY_IS_SE, SWEDISH_VAT_TO_REVERSE_CHARGE_CUSTOMER, SWEDISH_VAT_TO_EXPORT_CUSTOMER). The update succeeded; the warning says why the rates are what they are.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  invoice_date?: string,
  due_date?: string,
  delivery_date?: string | null,
  your_reference?: string | null,
  our_reference?: string | null,
  notes?: string | null,
  delivery_address?: {
    name?: string | null,
    address_line1?: string | null,
    address_line2?: string | null,
    postal_code?: string | null,
    city?: string | null,
    country?: string | "" | null
  } | null,
  default_dimensions?: Record<string, string>,
  payment_cash_account_id?: string | null,
  qr_mode?: "auto" | "bank_app" | "swish" | "payment_link" | "none" | null,
  invoice_design_id?: string | "" | null,
  vat_treatment?: "standard" | "export" | "reverse_charge" | "reverse_charge_domestic" | "outside_scope" | null,
  delivery_country?: string | null,
  vat_registration_id?: string | null,
  deduction_amount?: number | null,
  items?: { line_type?: "product" | "text", description: string, quantity: number, unit: string, unit_price: number, discount_percent?: number | null, amount_only?: boolean, vat_rate?: number, article_id?: string | null, revenue_account?: string | null, sales_order_item_id?: string | null, deduction_type?: "rot" | "rut" | "gron_teknik" | null, labor_hours?: number | null, work_type?: string | null, housing_designation?: string | null, apartment_number?: string | null, brf_org_number?: string | "" | null, accrual_period_start?: string | null, accrual_period_end?: string | null, accrual_balance_account?: string | null, dimensions?: Record<string, string> }[]
}
```

Example request:
```json
{
  "due_date": "2026-07-15",
  "notes": "Förlängd förfallotid"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    invoice_number: string | null,
    external_invoice_number?: string | null,
    is_self_billed?: boolean,
    customer_id: string,
    invoice_date: string,
    due_date: string,
    delivery_date: string | null,
    status: string,
    currency: string,
    exchange_rate: number | null,
    exchange_rate_date: string | null,
    subtotal: number | null,
    subtotal_sek: number | null,
    vat_amount: number | null,
    vat_amount_sek: number | null,
    total: number,
    total_sek: number | null,
    amount_to_pay: number,
    ore_rounding_amount: number,
    ore_rounding?: boolean | null,
    credited_ore_rounding?: number | null,
    vat_treatment: string | null,
    vat_rate: number | null,
    moms_ruta: string | null,
    vat_treatment_override: string | null,
    delivery_country: string | null,
    vat_registration_id?: string | null,
    seller_vat_number?: string | null,
    your_reference: string | null,
    our_reference: string | null,
    invoice_marking: string | null,
    notes: string | null,
    payment_link_url: string | null,
    stripe_payment_link_id: string | null,
    payment_link_auto: boolean,
    payment_cash_account_id: string | null,
    payment_details: Record<string, string | null> | null,
    qr_mode: string | null,
    invoice_design_id: string | null,
    reverse_charge_text: string | null,
    credited_invoice_id: string | null,
    document_type: string,
    converted_from_id: string | null,
    valid_until?: string | null,
    quote_status?: string | null,
    quote_decided_at?: string | null,
    paid_at: string | null,
    paid_amount: number | null,
    remaining_amount: number,
    default_dimensions: Record<string, string>,
    deduction_total: number,
    deduction_personnummer_last4: string | null,
    created_at: string,
    updated_at: string,
    payment_reference?: string | null,
    payment_reference_type?: "ocr" | "invoice_number" | null,
    reminder_level?: number | null,
    reminder_sent_at?: string | null,
    reminder_count?: number,
    deduction_buyers?: { id: string, name: string, personnummer_last4: string, share_percent: number | null, amount: number | null }[],
    items?: { id: string, sort_order: number | null, line_type: string, description: string, quantity: number | null, unit: string | null, unit_price: number | null, discount_percent: number, amount_only: boolean, line_total: number | null, vat_rate: number, vat_amount: number, article_id: string | null, article_number: string | null, revenue_account: string | null, vat_account: string | null, deduction_type: string | null, deduction_amount: number, labor_hours: number | null, work_type: string | null, housing_designation: string | null, apartment_number: string | null, brf_org_number: string | null, accrual_period_start: string | null, accrual_period_end: string | null, accrual_balance_account: string | null, dimensions: Record<string, string>, sales_order_item_id: string | null, created_at: string }[]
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
    "status": "draft",
    "due_date": "2026-07-15",
    "notes": "Förlängd förfallotid"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/invoices/{id}`

**Delete a draft invoice (hard delete if unnumbered, makulering if numbered).**
`scope:invoices:write · risk:high · idempotent · dry-run`

Removes an invoice in draft status. An unnumbered draft (never finalized: no F-series number was consumed) is hard deleted and responds { deleted: true }; its line items cascade. A numbered draft is makulerad: the row and its number are retained, status flips to cancelled, and the response is { cancelled: true, invoice_number } so the F-series stays gap-free per ML 17 kap 24 and BFNAR 2013:2. Returns 409 INVOICE_DELETE_NOT_DRAFT for any non-draft status: sent / paid / credited invoices are immutable and must be reversed via a credit note. Requires Idempotency-Key; dry-runnable.

**Use when:** You created a draft by mistake, or want to discard a draft instead of sending it. Check the response shape: deleted means the row is gone, cancelled means it survives as makulerad with its number.
**Do not use for:** Withdrawing a sent / paid invoice (issue a credit note via POST /:id/credit). Editing a draft (use PATCH). Cancelling recurring schedules.

**Pitfalls:**
- Idempotency-Key is mandatory. A repeated DELETE with a fresh key returns 404 for a hard-deleted draft (the row is gone) and 409 INVOICE_DELETE_NOT_DRAFT for a makulerad one (status is now cancelled).
- 409 INVOICE_DELETE_NOT_DRAFT means the invoice left draft status: it is immutable and can only be reversed via a credit note.
- 409 INVOICE_CANCEL_RACE means the invoice was finalized or sent concurrently: re-read the invoice before retrying.
- The hard-delete path emits an invoice.draft_deleted audit event; the makulering path leaves its trail in the invoice row itself.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: { deleted?: boolean, cancelled?: boolean, invoice_number?: string },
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
    "cancelled": true,
    "invoice_number": "2026-0042"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/invoices/{id}/attachments`

**List the files emailed with a customer invoice after its PDF (its attachments), in the order they are sent.**
`scope:invoices:read · risk:low · idempotent`

Every email delivery of the invoice carries these files; an e-faktura over Peppol embeds them too. Works in every state of the invoice, so a draft can be checked before it is sent.

**Use when:** You want to check which files go out with an invoice before sending it, or which went out with it.
**Do not use for:** The internal documents an invoice rests on, never sent (GET /invoices/{id}/underlag).

**Pitfalls:**
- A Kivra or Billo mailbox and the PDF download do not carry the attachments.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    invoice_id: string,
    attachments: { document_id: string, file_name: string, mime_type: string | null, file_size_bytes: number | null, created_at: string }[]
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
    "invoice_id": "1d2e…",
    "attachments": [
      {
        "document_id": "4f1c…",
        "file_name": "tidrapport-oktober.pdf",
        "mime_type": "application/pdf",
        "file_size_bytes": 48210,
        "created_at": "2026-11-06T13:05:10Z"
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

### `POST /api/v1/companies/{companyId}/invoices/{id}/attachments`

**Attach archived documents to a draft customer invoice, to be emailed with it after its PDF.**
`scope:invoices:draft|invoices:write · risk:low · idempotent · dry-run · reversible`

Attaches each document in the order given; a document already attached stays once, so a repeat is harmless. Sends nothing: the invoice stays a draft to be checked and sent later. Answers the invoice's whole attachment list. Only a draft that has never been emailed takes changes: on any other invoice the call is 409 INVOICE_ATTACHMENTS_FIXED and nothing changes. Dry-runnable.

**Use when:** A draft invoice should go out with a time report, a specification or a copy of a receipt invoiced onward. Upload a new file first (POST /documents) and attach its id.
**Do not use for:** Documents the invoice rests on that the customer should not get (POST /invoices/{id}/underlag). Sending the invoice (POST /invoices/{id}/send, which also takes attachment_document_ids).

**Pitfalls:**
- Only a draft that has never been emailed takes changes: on any other invoice the call is 409 INVOICE_ATTACHMENTS_FIXED and nothing changes.
- Every document must be a current version in the same company: anything else is 404 INVOICE_ATTACHMENT_DOCUMENT_NOT_FOUND and nothing is attached.
- At most 10 files per invoice (400 INVOICE_ATTACHMENTS_TOO_MANY) and 25 MB together (400 INVOICE_ATTACHMENTS_TOO_LARGE).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ document_ids: string[] }
```

Example request:
```json
{
  "document_ids": [
    "4f1c…"
  ]
}
```

Response `200`:
```ts
{
  data: {
    invoice_id: string,
    attachments: { document_id: string, file_name: string, mime_type: string | null, file_size_bytes: number | null, created_at: string }[]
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
    "invoice_id": "1d2e…",
    "attachments": [
      {
        "document_id": "4f1c…",
        "file_name": "tidrapport-oktober.pdf",
        "mime_type": "application/pdf",
        "file_size_bytes": 48210,
        "created_at": "2026-11-06T13:05:10Z"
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

### `DELETE /api/v1/companies/{companyId}/invoices/{id}/attachments/{documentId}`

**Take one attached file off a draft customer invoice before it is sent.**
`scope:invoices:draft|invoices:write · risk:low · idempotent · dry-run · reversible`

Removes only the attachment: the document stays in the archive like any other upload. Only a draft that has never been emailed takes changes: on any other invoice the call is 409 INVOICE_ATTACHMENTS_FIXED and nothing changes. Dry-runnable.

**Use when:** A wrong file was attached to a draft.
**Do not use for:** Deleting the document (DELETE /documents/{id}) or removing underlag (DELETE /invoices/{id}/underlag/{documentId}).

**Pitfalls:**
- Only a draft that has never been emailed takes changes: on any other invoice the call is 409 INVOICE_ATTACHMENTS_FIXED and nothing changes.
- A document that is not attached to the invoice is 404 INVOICE_ATTACHMENT_NOT_FOUND.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `documentId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: { invoice_id: string, document_id: string, removed: true },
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
    "invoice_id": "1d2e…",
    "document_id": "4f1c…",
    "removed": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/book`

**Book a sent customer invoice that was issued without a verifikat (the deferred Bokför step).**
`scope:invoices:write · risk:high · idempotent · dry-run`

For companies with defer_invoice_booking=true (Registrera men bokför inte): :send and :mark-sent issue the invoice without posting anything, and this step posts the revenue verifikat afterwards (Debit 1510 Kundfordringar / Credit revenue per VAT rate + utgående moms; ROT/RUT share on 1513; periodiserade lines on 29xx or 17xx with their schedules). Dated on the invoice date. An upplupen intäkt (17xx line, months before the invoice month) books each month of its period on the last day of that month right after; a month that cannot take the entry refuses the booking with INVOICE_ACCRUED_INCOME_PERIOD_LOCKED before anything is posted. The invoice is claimed with a compare-and-set, so a concurrent book, payment or credit cancels this entry instead of double-posting. The delivered PDF, if archived at send, is linked to the verifikat. Idempotent. Dry-runnable: the dry run previews the exact lines and writes nothing.

**Use when:** A customer invoice is sent or overdue, has no journal_entry_id, and the company books invoices in a separate step (defer_invoice_booking), typically after someone has checked the kontering.
**Do not use for:** Drafts (issue them with :send or :mark-sent first), paid or partially paid invoices (a payment books the sale first through this step; a kontantmetoden payment books the whole sale), credit notes, quotes, proformas or delivery notes, or any invoice under kontantmetoden (booked at payment).

**Pitfalls:**
- An invoice that already has a journal_entry_id answers 400 INVOICE_BOOK_ALREADY_BOOKED.
- Status other than sent or overdue answers 400 INVOICE_BOOK_INVALID_STATUS with details.currentStatus.
- Under kontantmetoden answers 400 INVOICE_BOOK_CASH_METHOD: nothing books before payment.
- A locked or closed period, or an invoice date on or before the company lock date (bookkeeping_locked_through), answers 400 PERIOD_LOCKED with details.reason, details.fiscal_period_id and details.invoice_date. Nothing is generated, so no voucher number is spent: unlock the period (only if the user asked for that correction) and retry.
- An invoice date in the räkenskapsår right after the latest one, at most three months ahead, creates that year with the booking (the dry run names it in journal_entry.opens_fiscal_year), unless the latest is the company's first, is shorter than twelve months and can be extended. Any other date without an open fiscal year answers 400 INVOICE_BOOK_NO_FISCAL_PERIOD: create the räkenskapsår, or extend the first one.
- A posted verifikat is permanent: undo a wrong booking with storno (POST /journal-entries/{id}/reverse), never by editing.
- Settling an unbooked invoice (mark-paid, a bank match, a samlingsbetalning, a link to an existing verifikat) runs this step first and refuses the payment with its code when it refuses: there is no need to call it before recording a payment, and no way to pay around it.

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
    invoice: { id: string, handle?: string, invoice_number: string | null, status: string, invoice_date: string, due_date: string | null, currency: string, total: number, journal_entry_id: string | null },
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
    "invoice": {
      "id": "7d1e…",
      "invoice_number": "F-1042",
      "status": "sent",
      "invoice_date": "2026-09-10",
      "due_date": "2026-10-10",
      "currency": "SEK",
      "total": 12500,
      "journal_entry_id": "9a0b…"
    },
    "journal_entry_id": "9a0b…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/cancel`

**Cancel (makulera) a quote or a proforma invoice.**
`scope:invoices:write · risk:low · idempotent · dry-run`

Sets status cancelled on a quote (document_type=quote) or a proforma (document_type=proforma). The document stays, with its number; neither carries a verifikat, so nothing is booked or reversed. The invoice.cancelled event records who cancelled it. A sales invoice is refused: delete a draft (DELETE /invoices/{id}) and credit an issued one (POST /invoices/{id}/credit). Cancelling an already cancelled document answers it unchanged with already_cancelled=true. Idempotent. Dry-runnable.

**Use when:** A quote will not go ahead (withdrawn, replaced by a new quote) or a proforma will never become an invoice, and the user wants it out of the open documents.
**Do not use for:** Recording that the customer declined a quote (POST /invoices/{id}/quote-status with declined keeps it as a decided quote), deleting a draft invoice, or crediting an issued invoice.

**Pitfalls:**
- Only quotes and proformas: any other document answers 400 INVOICE_CANCEL_NOT_QUOTE_OR_PROFORMA with details.documentType.
- A quote with live invoices converted from it can still be cancelled: those invoices stay as they are (credit them separately if needed), and a part not yet invoiced can no longer be invoiced from the quote (converting a cancelled quote answers INVOICE_CONVERT_SOURCE_CANCELLED).
- A cancelled quote cannot be decided again (quote-status answers INVOICE_QUOTE_NOT_DECIDABLE): create a new quote instead.
- A dry run of an already cancelled document answers 409 INVOICE_ALREADY_CANCELLED: there is nothing left to stage.
- 409 INVOICE_CANCEL_RACE means the document changed between the read and the write (a conversion or another cancel): re-read it before retrying.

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
    invoice_number: string | null,
    document_type: "quote" | "proforma",
    status: "cancelled",
    quote_status: "open" | "accepted" | "declined" | null,
    already_cancelled: boolean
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
    "invoice_number": "OF-007",
    "document_type": "quote",
    "status": "cancelled",
    "quote_status": "open",
    "already_cancelled": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/invoices/{id}/collection`

**Read an invoice's collection case: stage, what the provider waits for, the actions it offers, amounts and timeline.**
`scope:invoices:read · risk:low · idempotent`

The invoice's open case, or its latest closed or refused one, re-read from the provider when it was last read more than a minute ago. Works whatever the company's plan or switches say: an open case is always readable.

**Use when:** Following up an invoice handed over to collection, or before accounted_collection_case_action to see which actions the case offers.
**Do not use for:** Finding invoices to hand over (accounted_list_collection_candidates).

**Pitfalls:**
- case=null means the invoice was never handed over.
- submission_status=submitted means the handover is still being registered; it is retried automatically.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    case: { case_id: string, invoice_id: string, origin: string, start_step: string, submission_status: string, case_number: string | null, merged: boolean, stage: string, decision_kind: string | null, is_open: boolean, close_reason: string | null, provider_state_label: string | null, next_action_date: string | null, next_action_label: string | null, actions: string[], claim_amount: number, outstanding_principal: number | null, outstanding_total: number | null, paused_by_sweep: boolean, opened_at: string, closed_at: string | null, last_synced_at: string | null, sync_error: string | null, events: { event_id: string, occurred_at: string, kind: string, stage_from: string | null, stage_to: string | null, direction: string | null, label: string, amount: number | null }[] } | null,
    withdraw_fee: { may_apply: boolean, free_days: number | null, free_until: string | null } | null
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
    "case": {
      "case_id": "2b9c…",
      "stage": "reminder",
      "is_open": true,
      "actions": [
        "pause",
        "withdraw",
        "dispute"
      ]
    },
    "withdraw_fee": {
      "may_apply": false,
      "free_days": 14,
      "free_until": "2026-10-20T09:00:00.000Z"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/collection`

**Hand an overdue customer invoice over to the company's collections provider.**
`scope:invoices:write · risk:high · idempotent · dry-run`

Runs every handover check again (eligibility, the bank check for unbooked payments that may be this invoice, the amount still owed), then registers the claim with the provider, which starts with a reminder or a collection notice. The invoice PDF goes with it. The invoice's status does not change; payments recorded later are reported to the provider. The dry run checks everything as reads and contacts no provider.

**Use when:** accounted_list_collection_candidates lists the invoice as eligible and the customer has not paid.
**Do not use for:** Invoices that need a person's attestation (imported, no delivery record, a customer answer to a reminder, a bank not synced in 24 hours): only a person can hand those over in the web UI.

**Pitfalls:**
- expected_remaining must equal what is still owed: a payment that arrived meanwhile answers 409 COLLECTION_REMAINING_CHANGED.
- 409 COLLECTION_BANK_CANDIDATES: an unbooked incoming payment may be this invoice; book it or let a person dismiss it.
- 409 COLLECTION_BANK_STALE: the account the customer pays to was not synced in 24 hours.
- 409 COLLECTION_REMINDER_FEE_NOT_AGREED: a reminder needs a reminder fee agreed by the invoice date; omit start_step to start at the inkassokrav.
- Approval is web-only: a person approves the staged operation in Accounted.
- Over REST, send it with ?stage=true: a direct call answers 400 STAGE_REQUIRED and hands nothing over.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for a person to approve in Accounted: 202 with the pending operation. Absent or false answers 400 STAGE_REQUIRED and does nothing (a dry run still previews); other values are 400. No key approves it: POST /pending-operations/{id}/approve refuses it. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  expected_remaining: number,
  start_step?: "reminder" | "collection" | null,
  bank_attested?: boolean,
  delivery_attested?: boolean,
  imported_attested?: boolean,
  response_attested?: boolean
}
```

Example request:
```json
{
  "expected_remaining": 12500,
  "start_step": "collection"
}
```

Response `200`:
```ts
{
  data: {
    case: { case_id: string, invoice_id: string, origin: string, start_step: string, submission_status: string, case_number: string | null, merged: boolean, stage: string, decision_kind: string | null, is_open: boolean, close_reason: string | null, provider_state_label: string | null, next_action_date: string | null, next_action_label: string | null, actions: string[], claim_amount: number, outstanding_principal: number | null, outstanding_total: number | null, paused_by_sweep: boolean, opened_at: string, closed_at: string | null, last_synced_at: string | null, sync_error: string | null, events: { event_id: string, occurred_at: string, kind: string, stage_from: string | null, stage_to: string | null, direction: string | null, label: string, amount: number | null }[] },
    registered: boolean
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
    "case": {
      "case_id": "2b9c…",
      "stage": "registered",
      "submission_status": "registered"
    },
    "registered": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/collection/actions`

**Act on an invoice's open collection case: pause, resume, withdraw, mark disputed, or answer what the provider waits for.**
`scope:invoices:write · risk:high · idempotent · dry-run`

Only the actions the case offers right now are accepted (accounted_get_collection_case lists them). Pausing, resuming, withdrawing and disputing serve the open case and always run. Approving the next step, contesting a dispute, overriding the customer's "already paid" and approving legal action escalate against the customer: they re-run the bank check and only a person can approve them in Accounted.

**Use when:** The case waits for a decision (stage awaiting_decision), the customer disputes the claim, or the company wants to pause or withdraw it.
**Do not use for:** Recording a payment (mark the invoice paid; it is reported to the provider).

**Pitfalls:**
- dispute and confirm_not_paid need a message of at least ten characters.
- withdraw can cost a fee at the provider once its free period has passed (accounted_get_collection_case withdraw_fee.may_apply): show the user, then pass fee_acknowledged=true.
- already_paid is never sent: record the payment on the invoice instead (409 COLLECTION_REGISTER_PAYMENT); it is reported to the provider.
- start is not taken here: starting a delivered invoice is a handover, through accounted_send_invoice_to_collection (409 COLLECTION_START_VIA_HANDOVER).
- 409 CONNECTOR_COLLECTIONS_ACTION_UNAVAILABLE: the case does not offer that action in its current stage.
- Over REST, an escalation (approve_step, contest_dispute, confirm_not_paid, approve_legal_action) is sent with ?stage=true: a direct call answers 400 STAGE_REQUIRED. pause, resume, withdraw and dispute also commit directly.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  action: "start" | "pause" | "resume" | "withdraw" | "dispute" | "contest_dispute" | "approve_step" | "already_paid" | "confirm_not_paid" | "approve_legal_action" | "decline_legal_action",
  step?: "reminder" | "collection" | null,
  message?: string | null,
  until?: string | null,
  fee_acknowledged?: boolean
}
```

Example request:
```json
{
  "action": "pause",
  "until": "2026-11-01"
}
```

Response `200`:
```ts
{
  data: {
    case: { case_id: string, invoice_id: string, origin: string, start_step: string, submission_status: string, case_number: string | null, merged: boolean, stage: string, decision_kind: string | null, is_open: boolean, close_reason: string | null, provider_state_label: string | null, next_action_date: string | null, next_action_label: string | null, actions: string[], claim_amount: number, outstanding_principal: number | null, outstanding_total: number | null, paused_by_sweep: boolean, opened_at: string, closed_at: string | null, last_synced_at: string | null, sync_error: string | null, events: { event_id: string, occurred_at: string, kind: string, stage_from: string | null, stage_to: string | null, direction: string | null, label: string, amount: number | null }[] }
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
    "case": {
      "case_id": "2b9c…",
      "stage": "paused"
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/credit`

**Issue a credit note (kreditfaktura) against an invoice.**
`scope:invoices:write · risk:high · idempotent · dry-run`

Creates and issues a credit note referencing the original invoice. The credit note mirrors the original line for line with reversed-sign amounts (the same VAT, revenue accounts, ROT/RUT and periodisering fields, and payee) and gets invoice_number=KR-<original> (a self-billed original: KR-<its external number>). Posts a reversing journal entry (Debit revenue + Debit output VAT / Credit AR 1510; on ROT/RUT Credit 1513 for Skatteverket's share and 1510 for the customer's; Debit 29xx where revenue is still deferred, and the accrual schedule stops) whenever the original sale reached the ledger: always under faktureringsmetoden, and under kontantmetoden once the original was paid or otherwise booked (status paid, a linked verifikat, a payment date, or a non-zero paid amount). Only a kontantmetod invoice carrying none of those signals is credited without an entry, because nothing has been recognised yet. Under deferred booking (defer_invoice_booking) an original that was never booked is booked first on its own invoice date, exactly as POST /invoices/{id}/book does (original_journal_entry_id), then credited; when that booking is refused the credit is refused before anything is written (400 INVOICE_CREDIT_ORIGINAL_PERIOD_LOCKED or INVOICE_CREDIT_ORIGINAL_BOOK_FAILED). The original transitions to status=credited once the entry exists. Partial credit: send lines=[{line_id, quantity}] (line_id is a row id of the original: items[].id from GET /invoices/{id}?expand=items) to credit only those rows for those quantities. Each credited row keeps the original row's price, discount, VAT rate and revenue account; its net and VAT are computed for the credited quantity by the same rules as any invoice row, and a quantity that takes all that is left of a row credits exactly what is left of it. The credit note is numbered KR-<original>-<n> (n counts the original's credit notes) and books its own reversing entry from its own rows. The original keeps its payment status and its remaining_amount drops to total - paid - every issued credit note (a draft does not count); payments and matching then take that open amount. The credit that makes the credit notes cover the whole total moves the original to status=credited. A quantity above what earlier credits left of a row returns 400 INVOICE_CREDIT_QUANTITY_EXCEEDS_REMAINING; a full credit (no lines) of a partly credited invoice returns 400 INVOICE_CREDIT_PARTIALLY_CREDITED. This first version refuses partial credit (400 INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED, details.reason) of a foreign-currency invoice (foreign_currency), a ROT/RUT invoice (rot_rut), one with periodisering (accrual), an unpaid invoice under kontantmetoden (cash_method_unpaid), one whose rows do not add up to its totals (lines_not_header), one with a negative row such as a rabatt (negative_rows) and one already carrying a full or unlinked credit note (unlinked_credit_note): credit those in full. A retry of a partial credit whose issue stopped (500 INVOICE_CREDIT_ISSUE_INCOMPLETE or INVOICE_CREDIT_REPAIR_REQUIRED) with the same lines finishes that same credit note; any other partial credit of the invoice meanwhile returns 409 INVOICE_CREDIT_PARTIAL_UNFINISHED naming it. Two partial credits of the same rows at the same moment cannot both be kept: the one that no longer fits returns 409 INVOICE_CREDIT_PARTIAL_CONCURRENT and keeps nothing. The credit note keeps the credited invoice's öresavrundning choice (ore_rounding), so its amount_to_pay and ore_rounding_amount mirror the original's with the opposite sign whatever the company setting is today. A paid SEK invoice without a ROT/RUT deduction is credited with what was paid instead: 999.75 that asked for 1000 gives amount_to_pay -1000 when 1000 was paid and -999.75 when 999.75 was (credited_ore_rounding -0.25 and 0). When the payment does not settle it (credited_ore_rounding null), the original's amount_to_pay is mirrored. The credit note is dated today (Europe/Stockholm). When the credit posts a reversing entry, that date is checked before anything is written: a locked or closed period returns 400 INVOICE_CREDIT_PERIOD_LOCKED, and a day no fiscal year covers 400 INVOICE_BOOK_NO_FISCAL_PERIOD (details.invoiceDate), as POST /invoices/{id}/book answers that date: create the fiscal year (POST /fiscal-periods) and send the request again with a new Idempotency-Key. A credit without an entry (an unpaid kontantmetod original) needs no open period. Idempotent and dry-runnable. Emits credit_note.created. It delivers nothing and records no delivery: every response carries warning CREDIT_NOTE_NOT_DELIVERED, so fetch GET /invoices/{id}/pdf and send it to the customer yourself. When a ROT, RUT or grön teknik begäran om utbetalning carries the invoice, a second warning (Swedish message) says what the credit means there: ROT_RUT_PAYOUT_DECIDED (Skatteverket decided a payout on it: an amount paid back to the buyer must be reported to Skatteverket without delay, lag 2009:194 13 § and for grön teknik lag 2020:1066 12 §, in the same year most simply with form SKV 4533), ROT_RUT_PAYOUT_SUBMITTED (the begäran is marked as uploaded but not decided: Skatteverket takes corrections through Ställ en fråga eller lämna ett svar) or ROT_RUT_PAYOUT_NOT_UPLOADED (its file is not marked as uploaded: the begäran can be cancelled before it is).

**Use when:** You need to legally cancel an issued invoice (ML 17 kap 22-23§). The original invoice cannot be edited once issued: credit it and reissue corrected.
**Do not use for:** Cancelling a draft (DELETE the draft instead). Crediting an amount that is not a row of the invoice (a discount after the fact): not supported yet. Refunding a payment without crediting a sale (book the refund via the journal-entries API).

**Pitfalls:**
- Idempotency-Key is mandatory. Retried credits with the same key replay the cached response: no duplicate credit note is created.
- The original invoice must be in sent / paid / overdue status. Drafts, cancelled invoices, and already-credited invoices are rejected with specific error codes. A credit note cannot itself be credited (400 INVOICE_CREDIT_NOT_INVOICE).
- Fails closed: when the reversing entry cannot be posted the request fails (500 INVOICE_CREDIT_ISSUE_INCOMPLETE with details.failure_steps), the credit note stays a draft and the original is untouched; retry once the cause is fixed and the same credit note is issued. A retry checks a draft kept from an earlier day on its own date first (400 INVOICE_CREDIT_PERIOD_LOCKED or INVOICE_BOOK_NO_FISCAL_PERIOD). When the entry itself finds no open fiscal year on the credit note's date (the year closed or missing after that check, or a retry of a partial credit made the same day), the answer is 400 INVOICE_BOOK_NO_FISCAL_PERIOD, or PERIOD_LOCKED for a closed year, once the credit note is a draft again; a credit note that could not be put back to draft answers 500 INVOICE_CREDIT_ISSUE_INCOMPLETE as above. 500 INVOICE_CREDIT_REPAIR_REQUIRED means the entry posted but a later step did not finish: retrying completes it.
- Without lines the credit-note items mirror the original's lines with negated values. With lines, only those rows are credited, for the quantities given; read the row ids from GET /invoices/{id}?expand=items (items[].id). A partial credit leaves the original in its payment status with a lower remaining_amount, and only the credit that covers the rest moves it to credited.
- A partial credit note has ore_rounding=false: it prints and books its exact amounts, and its VAT is that of the credited rows. The öresavrundning of the invoice stays with what is left of it: with 299.93 of 999.75 invoiced as 1000 credited, remaining_amount is 699.82 and 1510 carries 700.07, and a payment of 699.82 clears both, with 0.25 on 3740. When the rest is credited instead, the partial credit that credits the last of the invoice (less than 1 krona is left) takes back the öre a payment has not, as a row of its own on 3740 without VAT (credited_ore_rounding, ore_rounding_amount): total -699.82, amount_to_pay -700.07.
- Under kontantmetoden a journal entry is posted only when the original carries a booking signal (status paid, a linked verifikat, a payment date, or a non-zero paid amount): crediting an invoice with none of those creates the row without an entry (the deferral is correct, not a failure). Use the dry run to read `would_create_journal_entry` before committing.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ reason?: string, lines?: { line_id: string, quantity: number }[] }
```

Example request:
```json
{
  "reason": "Felaktig kund"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    invoice_number: string,
    credited_invoice_id: string,
    status: "sent",
    total: number,
    amount_to_pay: number,
    ore_rounding_amount: number,
    ore_rounding: boolean | null,
    credited_ore_rounding?: number | null,
    journal_entry_id: string | null,
    original_journal_entry_id?: string,
    warnings?: { code: string, message: string }[]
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
    "id": "ccccccc-c…",
    "invoice_number": "KR-2026-0042",
    "credited_invoice_id": "0e9c…",
    "status": "sent",
    "total": -12500,
    "amount_to_pay": -12500,
    "ore_rounding_amount": 0,
    "ore_rounding": true,
    "journal_entry_id": "8b4b…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/link-credit-note`

**Link an existing credit note to the existing invoice it credits.**
`scope:invoices:write · risk:medium · idempotent · dry-run`

For a credit note (kreditfaktura) that exists without a link to its original, typically one imported at a system change whose reference was only free text: sets the credit note's credited_invoice_id, leaves it at status sent (where an issued credit note rests) and moves the invoice to status credited, exactly what POST /invoices/{id}/credit leaves behind in the kundreskontra. The two then net there and the invoice is no longer open or overdue. It never books a verifikat and creates no document. Allowed only where an ordinary credit would not have booked either: kontantmetoden, the invoice issued and unpaid with no verifikat, the credit note with no verifikat, the same customer, the same currency (and rate), and the credit note crediting the whole open amount. One case already in the books is allowed too: under kontantmetoden, an invoice paid in full whose credit was refunded by an existing verifikat that booked the credit as well (Dr 30xx/26xx, Cr 19xx, or Cr 1686/1580 when the card acquirer refunded the card; typically imported at a system change). Name that verifikat as journal_entry_id: the credit note (status sent, or a numbered draft) then also carries it as its own verifikat and as its refund, dated as the verifikat, and nothing new is booked. Everything else is refused with a code that names the reason. Idempotency: a second call answers 409 INVOICE_CREDIT_LINK_ALREADY_LINKED. Dry-runnable. Emits credit_note.created.

**Use when:** A fully credited invoice still shows as open or overdue in the kundreskontra because its credit note already exists as a separate document with no link to it (credited_invoice_id is null), and neither document has a verifikat. With journal_entry_id: a kontantmetod invoice that is paid, whose imported credit note sits unlinked (often as a draft) while the refund verifikat that took the sale back is already posted.
**Do not use for:** Crediting an invoice that has no credit note yet (POST /invoices/{id}/credit creates and books it), recording a payment, or settling booked invoices against each other.

**Pitfalls:**
- Never use POST /invoices/{id}/credit for this: it creates a second credit note next to the existing one.
- 409 INVOICE_CREDIT_LINK_BOOKING_REQUIRED (details.reason) means an ordinary credit would have booked a verifikat that does not exist: accrual_method (faktureringsmetoden), original_paid_or_booked, credit_note_booked, rot_rut or customer_loss_decision. Nothing is booked for you. For original_paid_or_booked under kontantmetoden: when a posted verifikat already refunded the credit and took the sale back, resend with that verifikat as journal_entry_id. Never credit the invoice again to get the link: that books a second reversal.
- 409 INVOICE_CREDIT_LINK_VOUCHER_UNSUITABLE (details.reason): journal_entry_id cannot be this credit's verifikat. not_found, not_posted (cancelled, reversed, a storno or an ingående balans), future_date, other_fiscal_year (the credit note is dated in another räkenskapsår: a credit owed back over a year end is booked at the year end), accrual_method (only kontantmetoden), original_not_paid (link without journal_entry_id instead), foreign_currency, in_use (another document's payment or verifikat), not_a_refund (what left 19xx, 1686 or 1580 is not the whole credit, or it touches 151x) or no_sale_reversal (it does more than take back the sale: every other debit must be on revenue, utgående moms or the invoice's own line accounts, the only other credit the öresavrundning, and a card claim (1686/1580) is not paid back from 19xx or 2013 in the same verifikat).
- No call undoes the link. With journal_entry_id, read the verifikat first (its description and date): it must be the refund of this credit note, not of another one with the same amount.
- 400 INVOICE_CREDIT_LINK_AMOUNT_MISMATCH: details.reason exceeds_open_amount (the credit is larger than what the invoice still asks for) or partial_credit (it is smaller; a partial credit cannot be linked yet). details carries credit_amount and open_amount; with journal_entry_id the credit must equal the invoice total, which open_amount then reports.
- 409 INVOICE_CREDIT_LINK_ORIGINAL_NOT_OPEN: the invoice is a draft, cancelled, already credited (details.status), itself a credit note, or already has a credit note (details.reason).
- 400 INVOICE_CREDIT_LINK_NOT_A_CREDIT_NOTE: credit_note_id is not an issued document with a total below zero and nothing refunded on it.
- The invoice and the credit note must belong to the same customer and carry the same currency: 400 INVOICE_CREDIT_LINK_CUSTOMER_MISMATCH and INVOICE_CREDIT_LINK_CURRENCY_MISMATCH.
- 409 INVOICE_CREDIT_LINK_RACE means one of the two changed between the read and the write: re-read both before retrying.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ credit_note_id: string, journal_entry_id?: string }
```

Example request:
```json
{
  "credit_note_id": "7b1d…"
}
```

Response `200`:
```ts
{
  data: {
    invoice: { id: string, handle?: string, invoice_number: string | null, status: "credited" },
    credit_note: { id: string, invoice_number: string | null, status: "sent", credited_invoice_id: string },
    credited_amount: number,
    currency: string,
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
    "invoice": {
      "id": "0e9c…",
      "invoice_number": "207",
      "status": "credited"
    },
    "credit_note": {
      "id": "7b1d…",
      "invoice_number": "208",
      "status": "sent",
      "credited_invoice_id": "0e9c…"
    },
    "credited_amount": 12500,
    "currency": "SEK",
    "journal_entry_id": null
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/mark-paid`

**Record a payment against an invoice.**
`scope:invoices:write · risk:medium · idempotent · dry-run`

Marks a sent / overdue / partially_paid invoice as paid (or partially_paid). Books the payment via Debit the bank account (`payment_account` when the body names one, else the one the invoice asked to be paid to, else the company's primary bank account) / Credit 1510 under faktureringsmetoden, or Debit the bank account / Credit revenue + Credit output VAT under kontantmetoden. Optional body supports partial payments via custom balanced journal lines and exchange-rate adjustments for foreign-currency invoices. On a credit note (kreditfaktura) it records the refund paid back to the customer instead: Debit 1510 / Credit the bank account, for what the customer has tillgodo. Idempotent and dry-runnable. Emits invoice.paid (not for a refund).

**Use when:** A customer paid an invoice via a channel other than the synced bank account (cash, manual transfer, separate processor). Use dry-run to confirm the booking before committing.
**Do not use for:** Reverting a payment: the public API does not expose unmark-paid. Issue a credit note via POST /:id/credit to cancel the underlying invoice instead. Bank-matched payments: those flow through the transactions endpoints.

**Pitfalls:**
- Idempotency-Key is mandatory. Retried marks with the same key replay the cached response.
- Not payable: a quote (400 INVOICE_QUOTE_NOT_PAYABLE), a delivery note, a document outside sent/overdue/partially_paid, or an invoice its active credit notes, a draft included, credit in full (400 INVOICE_PAID_NOT_PAYABLE; details.reason says which). After a partial credit the rest, remaining_amount, stays payable. A payment_date after today (Swedish calendar day) returns 400 PAYMENT_DATE_IN_FUTURE. All of these fire under dry-run too.
- `payment_account` is the 19xx account the money landed on, for a company that receives customer payments on another bank account than the invoice names or the primary. It must be the ledger account of one of the company's own enabled cash accounts (GET /cash-accounts): anything else returns 400 INVOICE_PAID_PAYMENT_ACCOUNT_INVALID with details.available_payment_accounts and books nothing, under dry-run too. It is not sent together with `lines` (400 VALIDATION_ERROR). The dry run answers the resolved account as payment_account.
- Custom `lines` must balance (sum of debits = sum of credits, both > 0). Otherwise returns 400 INVOICE_PAID_LINES_UNBALANCED.
- For foreign-currency invoices, supply `exchange_rate_difference` (SEK delta vs the invoice's booked rate) to book the FX adjustment correctly: the bank takes that figure plus the delta, 1510 clears what it carries and the gap lands on 3960/7960. Omitting it on a non-SEK invoice books the bank at what 1510 carries, with no FX gain/loss.
- Custom `lines` are journal lines and therefore SEK, while `total` / `paid_amount` / `remaining_amount` are stored in the invoice currency. A line total equal to what 1510 carries pays the whole remainder, any other its share of that (at `invoice.exchange_rate` when the ledger cannot say); a non-SEK invoice with no exchange_rate on file returns 400 MATCH_INVOICE_BOOKING_RATE_MISSING rather than silently treating the SEK amount as invoice currency. When a SEK invoice's own verifikat booked its öresavrundning, lines that settle it in full credit 1510 what it carries for it: lines that would leave öre on 1510 return 400 INVOICE_PAID_ORE_LEFT with details.carried, the figure to credit.
- Cash basis (kontantmetoden) recognizes revenue HERE, not at :mark-sent. The dashboard tracks this via company_settings.accounting_method.
- Without custom `lines` the bank account takes the "Att betala" the invoice prints: a SEK total with öre is rounded to whole kronor and 3740 takes the öre (687.50 is booked as 688), unless öresavrundning is off (`ore_rounding` on the invoice, else the company setting), account 3740 is inactive or rounding would leave nothing to pay (0.40). An invoice whose own verifikat booked the rounding is paid at what 1510 carries for it. Any other is rounded only when Accounted has it on record as sent (from there, or marked as sent there, since 2026-07-24): one brought over from another system or registered from the books is booked at its exact total, as is a self-billed invoice. The rest of a part-paid invoice is paid the same way, with what is left of its "Att betala": of 999.75 asked for as 1000 with 500 paid, the bank account takes 500 (`remaining_amount` is 499.75), 1510 is credited with what it still carries for the invoice and 3740 takes any öre between them. Of an invoice credited in part the bank account takes `remaining_amount`. When another amount arrived, send it as `lines`, or match the bank transaction.
- Faktureringsmetoden with defer_invoice_booking (Registrera men bokför inte): an invoice sent without its verifikat is booked first by the :book step (Debit 1510 / Credit revenue + output VAT, dated on the invoice date), then the payment clears that 1510. sale_journal_entry_id in the response names it, and the dry run returns it as sale_entry. When the book step refuses (invoice date in a locked period PERIOD_LOCKED, no fiscal year INVOICE_BOOK_NO_FISCAL_PERIOD, a partially paid invoice INVOICE_BOOK_INVALID_STATUS), or the payment date is locked (PERIOD_LOCKED with details.payment_date), the payment is refused with that code, details.sale_first is true, and nothing is booked.
- Credit notes: the refund is recorded for an issued SEK credit note with its verifikat and no ROT/RUT, up to what the customer has tillgodo (409 CREDIT_NOTE_REFUND_UNSUPPORTED or CREDIT_NOTE_REFUND_NOTHING_OWED otherwise). Custom `lines` must debit 1510 only. When the credit note's verifikat booked its öresavrundning, the refund that settles it pays back what 1510 carries for it, so refunded_amount can differ from the total by the öre; custom `lines` that would leave öre on 1510 return 400 CREDIT_NOTE_REFUND_ORE_LEFT with details.owed, the figure to send. 409 CREDIT_NOTE_REFUND_LIKELY_BOOKED when a manual verifikat already debits 1510 with the amount; `force: true` (fresh Idempotency-Key) books it anyway.
- 409 VOUCHER_POSTED_NOT_LINKED: the books already hold a payment or refund verifikat for the document that it does not name (details.journal_entry_id, details.voucher). Nothing more is booked, under dry-run and with `force: true` too: link or reverse that verifikat first.
- 409 PAYMENT_ALREADY_RECORDED: custom `lines` for the same amount and payment_date as a payment (or refund) already on the document. Two equal part payments in one day can both be real, so it is a question: details names the payment on file (journal_entry_id, voucher, amount, recorded_at). When an earlier call got no answer, that is the payment it booked, so stop there. When this is another payment, resend with `expected_journal_entry_id` set to details.journal_entry_id and a fresh Idempotency-Key; `force: true` does not answer it. Also evaluated under dry-run. A payment booked beside another this way is recorded in behandlingshistorik.
- Duplicate-payment guard: if an unlinked inbound bank transaction looks like this payment, returns 409 INVOICE_PAID_LIKELY_DUPLICATE with candidate transactions. Retry with `force: true` to bypass, but the retry MUST use a fresh Idempotency-Key (the original is body-hash bound; reusing it returns 400 IDEMPOTENCY_KEY_REUSE). The guard is also evaluated under dry-run, so a successful dry-run does not guarantee a successful commit.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  payment_date?: string,
  exchange_rate_difference?: number,
  notes?: string,
  lines?: { account_number: string, debit_amount?: number, credit_amount?: number, line_description?: string, dimensions?: Record<string, string> }[],
  force?: boolean,
  expected_journal_entry_id?: string,
  payment_account?: string
}
```

Example request:
```json
{
  "payment_date": "2026-05-12"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    invoice_number: string,
    status: "paid" | "partially_paid" | "sent" | "overdue",
    total: number,
    paid_amount: number,
    remaining_amount: number,
    paid_at: string | null,
    journal_entry_id: string | null,
    sale_journal_entry_id?: string,
    refunded_amount?: number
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
    "invoice_number": "2026-0042",
    "status": "paid",
    "total": 12500,
    "paid_amount": 12500,
    "remaining_amount": 0,
    "paid_at": "2026-05-12",
    "journal_entry_id": "7b3a…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/mark-sent`

**Transition a draft invoice to sent (without emailing).**
`scope:invoices:write · risk:medium · idempotent · dry-run`

Marks a draft invoice as sent: for invoices delivered outside Accounted (an external e-invoice provider, postal, manual email). Not needed after a successful Peppol send (POST /invoices/{id}/send-peppol, accounted_send_invoice_peppol or the dashboard): that flow issues the invoice itself. If a Peppol send reports that the invoice was sent but could not be marked as sent (issuance.ok=false with warning PEPPOL_SENT_NOT_ISSUED, invoice still in draft), :mark-sent is the documented recovery and completes the issuance; a number already allocated is reused, never consumed twice. Peppol sending needs a per-company access grant (POST /peppol/access-request, or Inställningar > Källor > E-faktura via Peppol (Settings > Sources > E-invoicing via Peppol) in the dashboard; check an invoice with GET /invoices/{id}/peppol): senders whose org number is not a personnummer (every legal form except enskild firma), standard invoices only, Swedish org-number buyers whose org number is not a personnummer, SEK with taxable Swedish VAT at 6/12/25 % only, no ROT/RUT deductions. Allocates the F-series invoice_number atomically (ML 17 kap 24§ p.2). When the invoice books at issue (faktureringsmetoden without defer_invoice_booking; under kontantmetoden only a sale to a business in another EU country, vat_treatment reverse_charge, which the VAT return and the EC Sales List report for the period of the invoice, ML 7 kap. 29-30 §§), also posts the invoice journal entry (Debit AR 1510 / Credit revenue + output VAT); under defer_invoice_booking the invoice is marked sent without a verifikat and is booked afterwards with POST /invoices/{id}/book. With body paid_at_issue: { account_number } (a 19xx kassa, bank or Swish account; 1686 when a card acquirer or payment provider such as Klarna owes the money until its payout; or an account a webshop store books a payment method to) the invoice is issued already paid, a kontantfaktura: one verifikat on the invoice date, Debit that account / Credit revenue + output VAT, no 1510 leg, in either accounting method, and status ends paid (no :mark-paid afterwards). Emits invoice.sent. Idempotent and dry-runnable. The companion :send action (PR-B-2b-3) adds PDF rendering and email delivery on top of this same flow.

**Use when:** You delivered the invoice through a channel other than Accounted's email or Peppol send (an external e-invoice provider, postal, your own SMTP) and need to record it as sent so the F-series number is allocated and the journal entry is posted; or a Peppol send was accepted by the network but reported that the invoice could not be marked as sent. With paid_at_issue: the customer paid when the invoice was issued (Swish, card, cash at the counter) and the invoice is also the receipt.
**Do not use for:** Sending the invoice via Accounted email: use :send (PR-B-2b-3) for that. Marking an already-sent invoice as paid: use :mark-paid (PR-B-2b-2).

**Pitfalls:**
- Only invoices in `status=draft` can be marked sent. Other states return 409 INVOICE_UPDATE_NOT_DRAFT (re-used; the action is structurally an update).
- Allocation is atomic. If a concurrent transition beats the agent's request to the same draft, the runner-up gets 409 INVOICE_UPDATE_NOT_DRAFT and no number is consumed.
- A draft that is changed while it is being issued is refused with 409 INVOICE_CHANGED_DURING_ISSUE: nothing is booked and it stays a draft. Read it again, then retry with a new Idempotency-Key. A PATCH in that moment of nothing but the references, notes, delivery_address or qr_mode is not refused.
- A delivery note (document_type=delivery_note) keeps its own D-series number: mark-sent books nothing and takes no F-number. It is never emailed, so this is its only way to sent.
- A momsfri sale (a company outside the VAT register, vat_treatment=exempt, vat_amount=0) states no moms_ruta. Any other invoice without one, an imported draft, returns 400 VALIDATION_ERROR (details.field moms_ruta): send its items again with PATCH /invoices/{id}, or re-create it.
- A faktura states the seller's and the buyer's name and address (ML 17 kap 24 §) on a sale to a business or another legal person, and to a private person only for construction work (a ROT or grön teknik line). A domestic sale without VAT from a VAT-registered company is an exempt supply that needs no invoice (ML 17 kap 12 §) and is not asked either. A förenklad faktura may leave them out (ML 17 kap 26-28 §§): at most 4 000 kr including VAT, or any amount from a seller outside the VAT register, but never where the buyer in another EU country pays the VAT (reverse charge, or an EU business buying from a seller outside the VAT register). Otherwise a missing company name or address (company settings) returns 400 INVOICE_SEND_SELLER_ADDRESS_MISSING and a missing customer name or address (a street plus a postal code or town, or a postal code and town) 400 INVOICE_SEND_BUYER_ADDRESS_MISSING, both before a number is allocated. A förenklad faktura without them is issued with warning SELLER_ADDRESS_MISSING or BUYER_ADDRESS_MISSING, but it must still identify the seller (its name, organisationsnummer or VAT number): without any of them it returns 400 INVOICE_SEND_SELLER_ADDRESS_MISSING.
- An invoice in a foreign currency states its Swedish VAT in SEK too (ML 17 kap 29 §). A draft that holds no exchange rate and none can be read returns 503 INVOICE_SEND_RATE_MISSING before a number is allocated, and stays a draft. When Riksbanken does not answer, retry shortly. A delivery or invoice date more than seven days ahead has no rate until at most seven days remain: wait, or change the date.
- Idempotency-Key is mandatory. A retried mark-sent with the same key replays the cached response.
- Fails closed: when the invoice's verifikat cannot be posted (no open or a locked period, a required dimension, an account outside the chart) the invoice stays a draft, keeps any number already allocated, and the request fails with the engine's code or 500 INVOICE_MARK_SENT_BOOK_FAILED (details.reason in Swedish). Two exceptions: 409 INVOICE_MARK_SENT_BOOKING_UNREAD, the booking failed and the books could not be read, so the invoice stays sent; book it with POST /invoices/{id}/book, which links the verifikat if it was posted (a paid_at_issue one with :mark-paid). And 409 VOUCHER_POSTED_NOT_LINKED, the books already hold a verifikat for it that the invoice does not name (details.journal_entry_id): nothing more is booked, the dry run answers it too, link or reverse that verifikat first. An invoice date in the fiscal year right after the latest one, at most three months ahead, creates that year with the booking, unless the latest is the company's first, is shorter than twelve months and can be extended. Any other date that no fiscal year covers is 400 INVOICE_BOOK_NO_FISCAL_PERIOD (details.invoiceDate): create the fiscal year (POST /fiscal-periods), extend the first one (PATCH /fiscal-periods/{id}) or change the invoice date. A date in a closed year is PERIOD_LOCKED (details.reason period_is_closed, details.invoice_date). Fix the cause and retry with a new Idempotency-Key (a 4xx is cached under the old one).
- paid_at_issue is only for a plain faktura: a proforma or quote (details.reason not_invoice), a självfaktura (self_billed) or an invoice with periodised lines (periodisering) returns 400 INVOICE_PAID_AT_ISSUE_NOT_ALLOWED before anything changes; issue it without paid_at_issue and record the payment with :mark-paid. account_number must be a 19xx account, 1686, or an account a webshop store books a payment method to (400 INVOICE_PAID_AT_ISSUE_ACCOUNT_NOT_ALLOWED otherwise, details.provider_accounts lists the store accounts), and exist in the chart. It always settles the invoice in full on the invoice date, at the "Att betala" it prints, öresavrundning on 3740 included. The exact total is booked when account 3740 is inactive, though the invoice then still prints whole kronor, and when rounding would leave nothing to pay (0.40). For a partial or later payment, issue without it and use :mark-paid.
- A key whose membership in the company has the Invoicing role (invoicer) cannot issue an invoice paid: paid_at_issue returns 403 FORBIDDEN (details.code INVOICER_PAID_AT_ISSUE_NOT_ALLOWED) before the invoice is read, as in the dashboard. Issue it without paid_at_issue.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ paid_at_issue?: { account_number: string } }
```

Example request:
```json
{
  "paid_at_issue": {
    "account_number": "1930"
  }
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    invoice_number: string,
    status: "sent" | "paid",
    total: number,
    journal_entry_id: string | null,
    warnings?: { code: string, message: string }[]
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
    "invoice_number": "2026-0042",
    "status": "sent",
    "total": 12500,
    "journal_entry_id": "7b3a…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/invoices/{id}/pdf`

**Download the rendered invoice PDF.**
`scope:invoices:read · risk:low · idempotent`

Returns the invoice as application/pdf. The descriptive filename contains company, customer, document type, invoice number or draft identifier, and invoice date. This endpoint is byte-equivalent to the dashboard download.

**Use when:** You need to fetch an invoice PDF for archival, forwarding to a customer outside the Accounted send flow, or attaching to an external workflow.
**Do not use for:** Sending the invoice to the customer: use POST /invoices/{id}/send, which renders the PDF, emails it, and archives it as a verifikationsunderlag in one atomic step.

**Pitfalls:**
- Drafts (no invoice_number yet) render with an "utkast" filename. The PDF carries no F-series number: do not treat it as a finalized invoice.
- PDF rendering can take several hundred milliseconds for invoices with many line items. Cache on the client if requesting repeatedly.
- Credit notes embed the original invoice's löpnummer per ML 17 kap 22-23§: if the original was hard-deleted (not possible via Accounted but theoretically via a manual DB edit), the reference is omitted.
- An invoice without a customer (customer_id null, e.g. its customer was deleted) has no buyer to print: 409 INVOICE_CUSTOMER_MISSING. Set customer_id on the draft or delete it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200` (`application/pdf`).

---

### `GET /api/v1/companies/{companyId}/invoices/{id}/peppol`

**Check whether a customer invoice can be sent over Peppol, to which participant, and what is missing.**
`scope:invoices:read · risk:low · idempotent`

Runs every gate the Peppol send applies, as reads, and lists each failing one: the access point is configured, the company is not the demo company, the company has Peppol access and sends remain, the invoice is a plain invoice in draft/sent/overdue, a draft can be issued (payee account), and the BIS Billing 3 document builds (EN 16931 + Sweden CIUS preflight). Answers the sender and recipient participant ids (0007 + org number; the recipient is the peppol_id on the customer card when it has one). The recipient's registration in the Peppol network is not looked up here: the send does that on commit.

**Use when:** Before POST /invoices/{id}/send-peppol, to fix what is missing (a buyer reference, a Bankgiro, the org number) instead of learning it from a refused send.
**Do not use for:** Downloading the UBL XML (the dashboard export) or reading past transmissions (GET /invoices/{id}/peppol/deliveries).

**Pitfalls:**
- ready=true means nothing on Accounted's side stops the send; the buyer can still be unregistered in Peppol, which the send answers as 422 PEPPOL_RECIPIENT_NOT_REACHABLE.
- A draft without a number is validated with a placeholder number: the real F-series number is allocated only when the send commits.
- PEPPOL_ACCESS_REQUIRED means the company has not been granted Peppol: request it with POST /peppol/access-request.
- Peppol here is BIS Billing 3: senders whose org number is not a personnummer, or a sole trader (enskild firma) with its own GLN in peppol_gln, which it then sends as (scheme 0088); standard invoices only (no credit notes, quotes, proformas or self-billing), Swedish org-number buyers whose org number is not a personnummer, SEK with taxable Swedish VAT at 6/12/25 %, no ROT/RUT deductions. Anything else is listed as a blocker.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    invoice_id: string,
    invoice_number: string | null,
    invoice_status: string,
    ready: boolean,
    will_issue_invoice: boolean,
    sender: { scheme: string, identifier: string } | null,
    recipient: { scheme: string, identifier: string } | null,
    transport: { available: boolean, provider: string | null, reason: string | null },
    access: { status: "none" | "requested" | "enabled" | "disabled", send_enabled: boolean, receive_enabled?: boolean, max_sends: number | null, sent_count: number, remaining_sends: number | null },
    blockers: { code: string, field: string | null, message_sv: string, message_en: string }[]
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
    "invoice_id": "7d1e…",
    "invoice_number": "F-1042",
    "invoice_status": "sent",
    "ready": false,
    "will_issue_invoice": false,
    "sender": {
      "scheme": "0007",
      "identifier": "5560160680"
    },
    "recipient": {
      "scheme": "0007",
      "identifier": "5566778899"
    },
    "transport": {
      "available": true,
      "provider": "qvalia",
      "reason": null
    },
    "access": {
      "status": "enabled",
      "send_enabled": true,
      "max_sends": 50,
      "sent_count": 3,
      "remaining_sends": 47
    },
    "blockers": [
      {
        "code": "BUYER_REFERENCE_REQUIRED",
        "field": "invoice.your_reference",
        "message_sv": "Märkning eller Er referens krävs för Peppol när inköpsordernummer saknas.",
        "message_en": "A marking or buyer reference is required for Peppol when no purchase order reference is available."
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

### `GET /api/v1/companies/{companyId}/invoices/{id}/peppol/deliveries`

**List an invoice's Peppol deliveries and their network status.**
`scope:invoices:read · risk:low · idempotent`

Every document staged for the Peppol network for this invoice, newest first, with its lifecycle status (staged through submission_accepted, transport_succeeded and the buyer's business response), the access point's submission id and the SHA-256 of the exact XML. Also answers whether sending is available in this environment and the company's access grant. Status updates arrive asynchronously from the access point.

**Use when:** After a send, to follow the delivery, or before resending, to see whether the invoice already went out.
**Do not use for:** Checking whether an invoice can be sent (GET /invoices/{id}/peppol) or email deliveries.

**Pitfalls:**
- submission_accepted means the access point took the document, not that the buyer received it; transport_succeeded and business_accepted come later.
- outcome_unreported=true (submission_accepted for over 24 hours) means the access point has not reported an outcome back. It is not a failed delivery: do not resend, and ask the buyer when certainty is needed.
- A delivery in retryable_failure, failed or no_route can be resent with POST /invoices/{id}/send-peppol (a failed one as a new delivery that replaces its submission); a business_rejected one cannot: the buyer refused the invoice.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    invoice_id: string,
    deliveries: { delivery_id: string, idempotency_key: string, recipient_scheme: string, recipient_identifier: string, xml_sha256: string, provider: string | null, provider_submission_id: string | null, status: string, status_at: string, status_detail: string | null, submitted_at: string | null, terminal_at: string | null, outcome_unreported?: true, outcome_hint?: string }[],
    transport: { available: boolean, provider: string | null, reason: string | null },
    access: { status: "none" | "requested" | "enabled" | "disabled", send_enabled: boolean, receive_enabled?: boolean, max_sends: number | null, sent_count: number, remaining_sends: number | null }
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
    "invoice_id": "7d1e…",
    "deliveries": [
      {
        "delivery_id": "2b9c…",
        "idempotency_key": "5e3f…",
        "recipient_scheme": "0007",
        "recipient_identifier": "5566778899",
        "xml_sha256": "a3f1…",
        "provider": "qvalia",
        "provider_submission_id": "int-1",
        "status": "transport_succeeded",
        "status_at": "2026-09-26T10:01:00Z",
        "status_detail": null,
        "submitted_at": "2026-09-26T10:00:02Z",
        "terminal_at": null
      }
    ],
    "transport": {
      "available": true,
      "provider": "qvalia",
      "reason": null
    },
    "access": {
      "status": "enabled",
      "send_enabled": true,
      "receive_enabled": false,
      "max_sends": 50,
      "sent_count": 3,
      "remaining_sends": 47
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/quote-status`

**Record the customer decision on a quote (offert).**
`scope:invoices:write · risk:low · idempotent · dry-run · reversible`

Sets quote_status on a quote (document_type=quote) to open, accepted or declined. Any transition between the three is allowed until the quote has been converted to an invoice; after that the decision is locked (409 INVOICE_QUOTE_ALREADY_INVOICED). "expired" is never written: it is derived from valid_until and reported as effective_quote_status. Accepting a quote past valid_until is allowed (pass valid_until here to extend an expired quote so it reads as open again). No journal entry, number allocation or event is involved. Idempotent and dry-runnable.

**Use when:** The customer answered a quote and you want Accounted to reflect it (accepted / declined), or you want to reopen a decision that was recorded by mistake.
**Do not use for:** Creating the invoice from an accepted quote (convert it in the dashboard; the conversion marks the quote accepted itself). Regular invoices, proformas or delivery notes: they return 400 INVOICE_NOT_A_QUOTE.

**Pitfalls:**
- Only document_type=quote rows are decidable; anything else returns 400 INVOICE_NOT_A_QUOTE.
- A cancelled quote returns 400 INVOICE_QUOTE_NOT_DECIDABLE.
- Once an active invoice exists with converted_from_id = this quote, the decision is locked: 409 INVOICE_QUOTE_ALREADY_INVOICED. Cancelling that invoice frees the quote again.
- Setting status=open clears quote_decided_at; accepted/declined stamp it with the request time.
- Idempotency-Key is mandatory. A retried call with the same key replays the cached response.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ status: "open" | "accepted" | "declined", valid_until?: string | "" }
```

Example request:
```json
{
  "status": "accepted"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    invoice_number: string | null,
    document_type: "quote",
    status: string,
    quote_status: "open" | "accepted" | "declined",
    effective_quote_status: "open" | "accepted" | "declined" | "expired",
    quote_decided_at: string | null,
    valid_until: string | null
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
    "invoice_number": "OF-007",
    "document_type": "quote",
    "status": "sent",
    "quote_status": "accepted",
    "effective_quote_status": "accepted",
    "quote_decided_at": "2026-09-02T09:14:33Z",
    "valid_until": "2026-09-30"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/send`

**Send a draft invoice to the customer by email.**
`scope:invoices:write · risk:high · idempotent · dry-run`

The full send pipeline: preflight PDF render → allocate F-series number atomically → final PDF render → issue: flip status to sent and post the journal entry (real invoice, unless defer_invoice_booking or kontantmetoden, where only an EU sale with vat_treatment reverse_charge books at issue; a deferred invoice is booked afterwards with POST /invoices/{id}/book) BEFORE the email, fail closed → email via the email extension (Resend or SMTP; the PDF, then the invoice's own attachments, copy to company) → archive PDF as underlag → emit invoice.sent. A refused journal entry returns the engine's error and nothing is sent; post-email failures surface as warnings.

**Use when:** You want Accounted to deliver the invoice to the customer via email. Kivra and Billo go through POST /invoices/{id}/send-digital-mailbox. Peppol e-invoices go through POST /invoices/{id}/send-peppol (check readiness first with GET /invoices/{id}/peppol; per-company access grant requested with POST /peppol/access-request or under Inställningar > Källor > E-faktura via Peppol (Settings > Sources > E-invoicing via Peppol); senders whose org number is not a personnummer (every legal form except enskild firma), standard invoices only, Swedish org-number buyers whose org number is not a personnummer, SEK with taxable Swedish VAT at 6/12/25 % only, no ROT/RUT deductions). A successful Peppol send issues the invoice itself, so do not call :mark-sent after it; only if it reports that the invoice was sent via Peppol but could not be marked as sent (issuance.ok=false) does :mark-sent complete the issuance. For invoices delivered through another channel (an external e-invoice provider, postal, own SMTP) use :mark-sent instead.
**Do not use for:** Re-sending an already-sent invoice (returns 409 INVOICE_UPDATE_NOT_DRAFT). Sending a delivery note (400 INVOICE_SEND_DELIVERY_NOTE: it is marked sent with :mark-sent, never emailed). Sending a credit note (use the :credit endpoint to issue the kreditfaktura, then deliver its PDF yourself).

**Pitfalls:**
- Idempotency-Key is mandatory.
- Email service must be configured: without RESEND_API_KEY + RESEND_FROM_EMAIL (or an SMTP relay via EMAIL_PROVIDER=smtp) the endpoint returns 503 INVOICE_SEND_EMAIL_NOT_CONFIGURED.
- Customer must have an email address. 400 INVOICE_SEND_NO_CUSTOMER_EMAIL otherwise.
- warnings holds RECIPIENT_DOMAIN_NO_MAIL when the domain of the customer or of a CC address receives no email by DNS, a mistyped one for example. The invoice was sent anyway: check the address. The dry run says it before the send. A DNS lookup that is slow or fails adds nothing.
- A faktura states the seller's and the buyer's name and address (ML 17 kap 24 §): 400 INVOICE_SEND_SELLER_ADDRESS_MISSING or INVOICE_SEND_BUYER_ADDRESS_MISSING before a number is allocated, on the same rule as :mark-sent. A förenklad faktura (at most 4 000 kr including VAT, or any amount from a seller outside the VAT register; never where the buyer in another EU country pays the VAT) may leave them out and is sent with warning SELLER_ADDRESS_MISSING or BUYER_ADDRESS_MISSING, but it must still identify the seller (name, organisationsnummer or VAT number), or it is refused with INVOICE_SEND_SELLER_ADDRESS_MISSING. An invoice to a private person needs neither unless it is construction work (a ROT or grön teknik line), and neither does a domestic sale without VAT from a VAT-registered company (an exempt supply, ML 17 kap 12 §).
- An invoice in a foreign currency states its Swedish VAT in SEK too (ML 17 kap 29 §). A draft that holds no exchange rate and none can be read returns 503 INVOICE_SEND_RATE_MISSING before a number is allocated, and stays a draft. When Riksbanken does not answer, retry shortly. A delivery or invoice date more than seven days ahead has no rate until at most seven days remain: wait, or change the date.
- An invoice without a customer (customer_id null, e.g. its customer was deleted) is refused with 409 INVOICE_CUSTOMER_MISSING before anything changes. Set customer_id on the draft or delete it.
- A draft that is changed while it is being issued is refused with 409 INVOICE_CHANGED_DURING_ISSUE: nothing is booked or sent and it stays a draft. Read it again, then retry with a new Idempotency-Key. A PATCH in that moment of nothing but the references, notes, delivery_address or qr_mode is not refused.
- A cancelled invoice is rejected (400 INVOICE_SEND_CANCELLED): its F-series number is preserved for compliance but the document is not a valid faktura.
- The journal entry is posted before the email leaves: a refusal (400 MANDATORY_DIMENSION_MISSING or DIMENSION_VALIDATION_FAILED, a locked period, ...) returns the engine's error, the invoice stays in `draft` and no email is sent. A verifikat the books already hold for the draft that it does not name is 409 VOUCHER_POSTED_NOT_LINKED (details.journal_entry_id): nothing is booked or sent, the dry run answers it too, link or reverse that verifikat first. An invoice date in the fiscal year right after the latest one, at most three months ahead, creates that year with the booking, unless the latest is the company's first, is shorter than twelve months and can be extended. Any other date that no fiscal year covers is 400 INVOICE_BOOK_NO_FISCAL_PERIOD (details.invoiceDate): create the fiscal year (POST /fiscal-periods), extend the first one (PATCH /fiscal-periods/{id}) or change the invoice date. Fix the cause and send again with a new Idempotency-Key (a 4xx is cached under the old one).
- Email failure with nothing booked (kontantmetoden, deferred booking, proforma) returns 502 INVOICE_SEND_PROVIDER_FAILED with the invoice back in `draft`; the F-series number stays consumed (same orphan window as :mark-sent). Email failure after the journal entry posted returns 502 INVOICE_SEND_ISSUED_NOT_DELIVERED: the invoice stays issued (`sent`, booked, PDF archived) and must be delivered another way; do not call :send again.
- Both of those mean that no email went out. 502 INVOICE_SEND_UNCONFIRMED means that the provider gave no clear answer, so the customer may already have the invoice: it stays issued (`sent`, details.journal_entry_id when booked), :send refuses it from then on. Ask the customer; if it did not arrive, deliver the PDF another way.
- After the email succeeds, archive-link/event failures become warnings on the response.
- additional_cc and additional_bcc require the API key user to be an owner or admin of the company.
- The deprecated cc response field contains only the first address. Use cc_addresses for the complete CC list.
- BCC recipients are retained only in the restricted delivery archive and are omitted from normal and dry-run responses.
- email_subject and email_body replace the subject and the message of this one email (the greeting and sign-off stay) and take the same placeholders as the company email texts; they are not stored on the invoice. Left out, the text written for the invoice in the app is used, when there is one. Empty or whitespace-only means the company or stock text.
- attachment_document_ids attaches existing documents of the same company (404 INVOICE_ATTACHMENT_DOCUMENT_NOT_FOUND for an unknown or foreign id); there is no upload here. At most 10 files and 25 MB together (400 INVOICE_ATTACHMENTS_TOO_MANY / INVOICE_ATTACHMENTS_TOO_LARGE). Once the invoice is sent its attachments are fixed and their documents can no longer be deleted (BFL retention).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  additional_cc?: string[],
  additional_bcc?: string[],
  email_subject?: string | null,
  email_body?: string | null,
  attachment_document_ids?: string[]
}
```

Example request:
```json
{
  "additional_cc": [
    "case-owner@company.test"
  ],
  "additional_bcc": [
    "invoice-archive@company.test"
  ]
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    invoice_number: string,
    status: "sent",
    total: number,
    message_id: string | null,
    sent_to: string,
    cc: string | null,
    cc_addresses: string[],
    journal_entry_id: string | null,
    warnings?: { code: string, message: string }[]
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
    "invoice_number": "2026-0042",
    "status": "sent",
    "total": 12500,
    "message_id": "re_abc123",
    "sent_to": "finance@acme.test",
    "cc": "billing@gnubok-user.test",
    "cc_addresses": [
      "billing@gnubok-user.test"
    ],
    "journal_entry_id": "7b3a…"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/send-digital-mailbox`

**Send a customer invoice to the customer's Kivra or Billo mailbox.**
`scope:invoices:write · risk:high · idempotent · dry-run`

The send the invoice page makes when Kivra or Billo is chosen. Every check runs first and changes nothing: the company's sending through the provider is active, the usage gate, the invoice can go to a mailbox, the customer is identified (organisationsnummer for a Swedish company, personnummer for a private person or a sole trader) and the provider finds the customer's mailbox. Then a draft is numbered, issued and booked (status sent, the verifikat under faktureringsmetoden, the PDF archived as underlag), and only then is the invoice PDF delivered, with the payment details (bankgiro or plusgiro and the OCR or invoice number) when the PDF prints them. An invoice already issued and unpaid is delivered as it is. The dry run runs the checks, the provider's mailbox match included, and issues and sends nothing.

**Use when:** The customer receives invoices in Kivra or Billo, typically a customer whose invoice_send_way is kivra or billo (GET /customers/{id}), and the company has switched sending on for that provider in the app.
**Do not use for:** Emailing the invoice (POST /invoices/{id}/send), a Peppol e-invoice (POST /invoices/{id}/send-peppol), recording one delivered another way (:mark-sent), credit notes, quotes, proformas, självfakturor or invoices in a currency other than SEK.

**Pitfalls:**
- A company admin switches sending on for the provider in the app (Inställningar › Källor); until it is active, or while the provider has not yet accepted the request, the send answers 409 DIGITAL_MAILBOX_SENDING_NOT_ACTIVE, with what to do in remediation.
- The customer must be identifiable at the provider: a swedish_business customer by org_number (a sole trader, whose org_number is the owner's personnummer, reaches the owner's own mailbox), an individual by personal_number. Without one: 422 DIGITAL_MAILBOX_RECIPIENT_UNIDENTIFIED. A customer the provider has no mailbox for: 422 DIGITAL_MAILBOX_RECIPIENT_NOT_REACHABLE, and nothing is issued, so email a draft instead (POST /invoices/{id}/send, which takes drafts only). A failed lookup at the provider answers 502 DIGITAL_MAILBOX_PROVIDER_FAILED and is safe to retry.
- Only an invoice (document_type invoice, not a credit note or självfaktura) that is a draft or issued and unpaid can go: otherwise 409 DIGITAL_MAILBOX_INVOICE_NOT_SENDABLE. Kivra and Billo take kronor only: 422 DIGITAL_MAILBOX_CURRENCY_UNSUPPORTED for any other currency.
- Each delivered send counts toward what the month includes (a refusal or a failed delivery does not); past it the send answers 409 USAGE_SUBSCRIPTION_REQUIRED or USAGE_SUBSCRIPTION_STARTING without a subscription, or USAGE_LIMIT_REACHED for a paying company until the charge for more is open, whose remediation says what a person does in the app; an API key cannot open more.
- A draft is issued before delivery, fail closed: a refused issue (a missing seller or buyer address, a payment account, a locked period, an invoice date no fiscal year covers) returns that error with the invoice still a draft and nothing sent. The dry run does not run the issue checks.
- A delivery that fails after the issue answers 502 DIGITAL_MAILBOX_SEND_FAILED (413 DIGITAL_MAILBOX_DOCUMENT_TOO_LARGE for a PDF the provider refuses as too large) with details.issued (true when this call issued the draft) and details.journal_entry_id. The invoice stays issued (a posted verifikat is never undone). After a 502, sending again, with the same Idempotency-Key or a new one (a 5xx is never cached), delivers the issued invoice and issues nothing twice; a 502 can also follow a provider that timed out after taking the document, so a second send can reach the customer twice and count twice. After a 413 the invoice is issued and not delivered: POST /invoices/{id}/send takes drafts only, so email it from the invoice page in the app (Skicka igen) or deliver the PDF from GET /invoices/{id}/pdf yourself.
- Two calls on the same draft at once: one issues and delivers, the other answers 409 INVOICE_MARK_SENT_RACE. Read the invoice (GET /invoices/{id}) before sending again: it is issued now, and a new send delivers it a second time.
- Files attached to the invoice travel by email only: Kivra and Billo get the invoice PDF alone.
- A new call (a new Idempotency-Key) on an invoice already delivered delivers it again, and counts as another send.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ provider: "kivra" | "billo" }
```

Example request:
```json
{
  "provider": "kivra"
}
```

Response `200`:
```ts
{
  data: {
    invoice_id: string,
    invoice_number: string | null,
    invoice_status: string | null,
    provider: "kivra" | "billo",
    recipient_kind: "company" | "person",
    issued: boolean,
    journal_entry_id: string | null,
    dispatch_id: string | null,
    provider_ref: string | null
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
    "invoice_id": "7d1e…",
    "invoice_number": "F-1042",
    "invoice_status": "sent",
    "provider": "kivra",
    "recipient_kind": "person",
    "issued": true,
    "journal_entry_id": "9a0b…",
    "dispatch_id": "3c4d…",
    "provider_ref": "kivra-content-1"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/send-payment-confirmation`

**Email a paid invoice to the customer as a payment confirmation (betalningsbekräftelse).**
`scope:invoices:write · risk:medium · idempotent · dry-run`

Emails the customer the paid copy of the invoice (stamped BETALD, nothing left to pay, no payment QR code) with a short confirmation text, to the same recipients and with the same sender and branding as POST /invoices/{id}/send. This is how a kontantfaktura reaches the customer by email: issue it already paid with POST /invoices/{id}/mark-sent and paid_at_issue, then call this. Nothing is written: the invoice status, its journal entries and its delivery history stay as they are, so it can be sent again. Dry-runnable: the dry run makes every check up to the send (the sandbox, the month's free emails, the invoice, the recipients and the payment account) and neither renders the PDF nor claims a free email, so the send itself can still fail on the PDF render or on the claim.

**Use when:** An invoice is fully paid (status paid) and the customer should get it as a receipt: a kontantfaktura issued with paid_at_issue, or an invoice paid after it was sent.
**Do not use for:** Sending an unpaid invoice (POST /invoices/{id}/send) or a credit note. Partly paid invoices are refused: the customer still owes money.

**Pitfalls:**
- Only a faktura with status paid: anything else is 409 INVOICE_PAYMENT_CONFIRMATION_NOT_PAID with details.currentStatus.
- Idempotency-Key is mandatory; each new key sends one more email.
- A failed send says whether the email may have gone out: 502 INVOICE_SEND_PROVIDER_FAILED is a refusal (nothing was sent, safe to retry); 502 INVOICE_PAYMENT_CONFIRMATION_UNCONFIRMED is a send with no clear answer from the provider, so the customer may already have it: check with them before sending again.
- The customer needs an email address (400 INVOICE_SEND_NO_CUSTOMER_EMAIL), and the email service must be configured (503 INVOICE_SEND_EMAIL_NOT_CONFIGURED).
- warnings holds RECIPIENT_DOMAIN_NO_MAIL when the domain of the customer or of a CC address receives no email by DNS, a mistyped one for example. The confirmation was sent anyway: check the address. A DNS lookup that is slow or fails adds nothing.
- There are no per-request recipients: the customer, plus the CC and BCC configured on the company and the customer card. Addresses an earlier send added with additional_cc or additional_bcc do not get the confirmation.
- Refused with 403 from the sandbox company (INVOICE_PAYMENT_CONFIRMATION_SANDBOX). Without a subscription a company sends 25 emails a month, every kind together (invoices, credit notes, copies, reminders, payment confirmations, payslips): past that it is refused, dry run too (409 EMAIL_FREE_LIMIT_REACHED, details.left).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: {
    invoice_id: string,
    invoice_number: string | null,
    sent_to: string,
    message_id: string | null,
    recipient_counts: { to: number, cc: number },
    warnings?: { code: string, message: string }[]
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
    "invoice_id": "0e9c…",
    "invoice_number": "2026-0042",
    "sent_to": "finance@acme.test",
    "message_id": "re_abc123",
    "recipient_counts": {
      "to": 1,
      "cc": 0
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/{id}/send-peppol`

**Send a customer invoice as a Peppol e-invoice (BIS Billing 3) through the access point.**
`scope:invoices:write · risk:high · idempotent · dry-run`

Builds the BIS Billing 3 UBL document, stages it as a delivery (retained with the invoice's fiscal year), looks the buyer up in the Peppol network and submits it. A draft is numbered first (the number is in the document) and issued before the network gets it (status sent, verifikat under faktureringsmetoden); once the network accepted it the PDF is archived as underlag, as :mark-sent does. Resending the exact same document while its delivery is live replays the first submission instead of transmitting twice; after a failed delivery it is sent again as a new delivery that replaces the failed submission at the access point, and counts as a send. The dry run validates everything as reads and contacts no network.

**Use when:** The buyer receives e-invoices over Peppol (typically public sector, where Lag 2018:1277 requires it, or a company that asks for it) and GET /invoices/{id}/peppol shows no blockers.
**Do not use for:** Emailing the invoice (POST /invoices/{id}/send), recording one delivered another way (:mark-sent), credit notes, quotes or proformas.

**Pitfalls:**
- Needs the company's Peppol access: 403 PEPPOL_ACCESS_REQUIRED until it is switched on (POST /peppol/access-request; immediate for a company on a paid plan), 409 PEPPOL_SEND_LIMIT_REACHED once the monthly sending cap is used.
- A buyer not registered in Peppol answers 422 PEPPOL_RECIPIENT_NOT_REACHABLE and nothing is transmitted; a failed lookup answers 502 PEPPOL_LOOKUP_FAILED and is safe to retry.
- 422 PEPPOL_SUBMISSION_REJECTED is the access point's verdict on the document and ends the delivery (failed): fix what the reason names and send again, which stages a new delivery; once issued, a correction of the invoice itself is a credit note plus a new invoice.
- 502 PEPPOL_SUBMISSION_FAILED and 409 PEPPOL_SEND_PRECONDITION_FAILED leave the delivery resendable: retry later or fix the Peppol settings.
- When the invoice stays issued after the failure (issued before this send, or a draft booked on issue) the codes are 422 PEPPOL_SUBMISSION_REJECTED_AFTER_ISSUE and 502 PEPPOL_SUBMISSION_FAILED_AFTER_ISSUE, with details.invoice_status and details.journal_entry_id: the invoice is issued, so resend it or deliver the PDF another way.
- 409 PEPPOL_DUPLICATE_INVOICE_NUMBER: the access point already holds an invoice with this number for this recipient (ends the delivery). 409 PEPPOL_BUSINESS_REJECTED: the buyer refused the invoice via Peppol; it is not sent again, credit it and create a new invoice. 409 CONNECTOR_PEPPOL_RESEND_NOT_FAILED: a resend was refused because the access point has not reported the earlier delivery as failed (nothing is sent).
- A draft whose verifikat the engine refuses (400 MANDATORY_DIMENSION_MISSING or DIMENSION_VALIDATION_FAILED, a locked period, ...) is not transmitted: the engine's error comes back and the invoice stays in draft. If the network then fails to take a draft that was booked on issue, the invoice stays issued (details.invoice_status sent) and can be resent.
- An invoice date outside every fiscal year answers 422 PEPPOL_FISCAL_PERIOD_MISSING (the delivery needs its retention basis).
- Files attached to the invoice in Accounted travel inside the e-faktura as embedded PDFs (AdditionalDocumentReference; the dry run lists them under preview.attachments). A file that is not a PDF, or more than 5 MB together, answers 400 VALIDATION_ERROR naming it (details.issues: PEPPOL_ATTACHMENT_NOT_PDF, PEPPOL_ATTACHMENTS_TOO_LARGE) before anything is issued or sent.
- Peppol here is BIS Billing 3: senders whose org number is not a personnummer, or a sole trader (enskild firma) with its own GLN in peppol_gln, which it then sends as (scheme 0088); standard invoices only (no credit notes, quotes, proformas or self-billing), Swedish org-number buyers whose org number is not a personnummer, SEK with taxable Swedish VAT at 6/12/25 %, no ROT/RUT deductions. Anything else is listed as a blocker.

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
    invoice_id: string,
    invoice_number: string | null,
    invoice_status: string,
    network_submitted: true,
    already_submitted: boolean,
    delivery: { delivery_id: string, idempotency_key: string, recipient_scheme: string, recipient_identifier: string, xml_sha256: string, provider: string | null, provider_submission_id: string | null, status: string, status_at: string, status_detail: string | null, submitted_at: string | null, terminal_at: string | null, outcome_unreported?: true, outcome_hint?: string },
    recipient: { scheme: string, identifier: string } | null,
    journal_entry_id: string | null,
    issuance: { ok: true, partial_failures: unknown[] } | { ok: false, error_code: string } | null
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
    "invoice_id": "7d1e…",
    "invoice_number": "F-1042",
    "invoice_status": "sent",
    "network_submitted": true,
    "already_submitted": false,
    "delivery": {
      "delivery_id": "2b9c…",
      "idempotency_key": "5e3f…",
      "recipient_scheme": "0007",
      "recipient_identifier": "5566778899",
      "xml_sha256": "a3f1…",
      "provider": "qvalia",
      "provider_submission_id": "int-1",
      "status": "submission_accepted",
      "status_at": "2026-09-26T10:00:02Z",
      "status_detail": null,
      "submitted_at": "2026-09-26T10:00:02Z",
      "terminal_at": null
    },
    "recipient": {
      "scheme": "0007",
      "identifier": "5566778899"
    },
    "journal_entry_id": "9a0b…",
    "issuance": {
      "ok": true,
      "partial_failures": []
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/invoices/{id}/underlag`

**List the archived documents a customer invoice rests on (its underlag).**
`scope:invoices:read · risk:low · idempotent`

Each row names the document, its own verifikat (journal_entry_id, voucher) when it has one, and when it was linked, oldest link first. A received self-billed invoice (is_self_billed) also lists, first, what sits on the verifikat its registration posted (on_registration_voucher true): put the customer's PDF there and it is the invoice's underlag, with no link needed. Underlag is internal: it is never sent with the invoice. Files that go out with the invoice are its Bilagor (attachment_document_ids on the send endpoints).

**Use when:** The end customer asks what an invoiced line rests on, or you need the documents filed behind an invoice.
**Do not use for:** The files emailed with the invoice (attachment_document_ids on POST /invoices/{id}/send) or a verifikat's own underlag (GET /documents?journal_entry_id=).

**Pitfalls:**
- Works in every state of the invoice, drafts included.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |

Response `200`:
```ts
{
  data: {
    invoice_id: string,
    underlag: { document_id: string, file_name: string, mime_type: string | null, file_size_bytes: number | null, journal_entry_id: string | null, voucher: string | null, document_created_at: string | null, attached_at: string, on_registration_voucher: boolean }[]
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
    "invoice_id": "1d2e…",
    "underlag": [
      {
        "document_id": "4f1c…",
        "file_name": "dahl-faktura-88412.pdf",
        "mime_type": "application/pdf",
        "file_size_bytes": 61204,
        "journal_entry_id": "9a7e…",
        "voucher": "B14",
        "document_created_at": "2026-10-02T08:12:44Z",
        "attached_at": "2026-11-06T13:05:10Z",
        "on_registration_voucher": false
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

### `POST /api/v1/companies/{companyId}/invoices/{id}/underlag`

**Link archived documents to a customer invoice as its underlag.**
`scope:invoices:write · risk:low · idempotent · dry-run · reversible`

Links each document by reference, in any state of the invoice (sent and paid included). The document keeps its own verifikat link: a supplier invoice's underlag stays on the supplier invoice's verifikat. A document already linked stays linked once, so a repeat is harmless. Answers the invoice's whole underlag list. Underlag is internal: it is never sent with the invoice. Files that go out with the invoice are its Bilagor (attachment_document_ids on the send endpoints). Dry-runnable.

**Use when:** An invoice rests on documents already in the archive: the wholesaler invoices behind invoiced material, a time report, a delivery note. Upload a new file first (POST /documents) and link its id.
**Do not use for:** Sending files with the invoice (attachment_document_ids on the send endpoints) or making a document a verifikat's underlag (POST /documents/{id}/link).

**Pitfalls:**
- Every document must be a current version in the same company: anything else is 404 INVOICE_ATTACHMENT_DOCUMENT_NOT_FOUND with the ids in details.document_ids, and nothing is linked.
- At most 25 documents per call and 100 per invoice (400 INVOICE_UNDERLAG_TOO_MANY).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ document_ids: string[] }
```

Example request:
```json
{
  "document_ids": [
    "4f1c…"
  ]
}
```

Response `200`:
```ts
{
  data: {
    invoice_id: string,
    attached_document_ids: string[],
    underlag: { document_id: string, file_name: string, mime_type: string | null, file_size_bytes: number | null, journal_entry_id: string | null, voucher: string | null, document_created_at: string | null, attached_at: string, on_registration_voucher: boolean }[]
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
    "invoice_id": "1d2e…",
    "attached_document_ids": [
      "4f1c…"
    ],
    "underlag": [
      {
        "document_id": "4f1c…",
        "file_name": "dahl-faktura-88412.pdf",
        "mime_type": "application/pdf",
        "file_size_bytes": 61204,
        "journal_entry_id": "9a7e…",
        "voucher": "B14",
        "document_created_at": "2026-10-02T08:12:44Z",
        "attached_at": "2026-11-06T13:05:10Z",
        "on_registration_voucher": false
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

### `DELETE /api/v1/companies/{companyId}/invoices/{id}/underlag/{documentId}`

**Remove one document from a customer invoice's underlag.**
`scope:invoices:write · risk:low · idempotent · dry-run · reversible`

Removes only the link, in any state of the invoice: the document stays in the archive and keeps its own verifikat link. A document on the verifikat a received self-billed invoice was registered with (on_registration_voucher true) is still listed afterwards, since it stays on that verifikat. Dry-runnable.

**Use when:** A document was linked to the wrong invoice.
**Do not use for:** Deleting the document (DELETE /documents/{id}) or removing a file the invoice was sent with (fixed once sent).

**Pitfalls:**
- A document that is not underlag of the invoice is 404 INVOICE_UNDERLAG_NOT_FOUND.
- So is one listed only because it sits on the self-billed invoice's own verifikat: there is no link to remove.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `documentId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Response `200`:
```ts
{
  data: { invoice_id: string, document_id: string, detached: true },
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
    "invoice_id": "1d2e…",
    "document_id": "4f1c…",
    "detached": true
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/bulk-book`

**Book many customer invoices in one call, each with its own outcome.**
`scope:invoices:write · risk:high · idempotent · dry-run`

The bulk Bokför of the invoice list. Per invoice id (at most 200, duplicates processed once): a sent or overdue invoice without a verifikat gets the same revenue verifikat as POST /invoices/{id}/book; a draft is issued and booked like :mark-sent (a foreign currency's rate read again, F-series number allocated, marked sent WITHOUT email, verifikat posted, PDF archived, invoice.sent emitted), but only when the company books at issue: under defer_invoice_booking a draft fails with INVOICE_BOOK_DEFERRED_DRAFT and is not touched. Partial success: items are booked one by one in order, a failed item never stops the others and never undoes the ones before it, and the answer is 200 with one result per unique id plus a summary. Only whole-batch preconditions fail the request (kontantmetoden, unreadable settings). Idempotent. Dry-runnable: the dry run answers per item what would happen, with the lines, and writes nothing.

**Use when:** Several invoices are waiting to be booked (the unbooked list, or MCP-created drafts in a company that books at issue) and the user wants them booked together.
**Do not use for:** Sending invoices to customers (no email is sent here: use :send), paid invoices, credit notes, or kontantmetoden companies.

**Pitfalls:**
- Check data.summary.failed and each data.results[].error_code: a 200 does not mean every invoice was booked.
- Under kontantmetoden the whole request answers 400 INVOICE_BOOK_CASH_METHOD.
- Per-item codes mirror POST /invoices/{id}/book (INVOICE_NOT_FOUND, INVOICE_BOOK_ALREADY_BOOKED, INVOICE_BOOK_INVALID_STATUS, INVOICE_BOOK_NOT_BOOKABLE, INVOICE_BOOK_DEFERRED_DRAFT, PERIOD_LOCKED, INVOICE_BOOK_NO_FISCAL_PERIOD, INVOICE_BOOK_CONFLICT, VOUCHER_POSTED_NOT_LINKED) plus the issuance codes for drafts (INVOICE_SEND_PAYMENT_ACCOUNT_MISSING, INVOICE_SEND_VAT_NUMBER_MISSING, INVOICE_SEND_SELLER_ADDRESS_MISSING, INVOICE_SEND_BUYER_ADDRESS_MISSING, INVOICE_SEND_RATE_MISSING, INVOICE_MARK_SENT_*).
- A draft that is issued consumes its F-number even if a later step fails; a locked period is checked first, so a lock never costs a number.
- A retried call with a new Idempotency-Key is safe: booked invoices answer INVOICE_BOOK_ALREADY_BOOKED per item.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ invoice_ids: string[] }
```

Example request:
```json
{
  "invoice_ids": [
    "7d1e…",
    "8e2f…"
  ]
}
```

Response `200`:
```ts
{
  data: {
    results: { id: string, handle?: string, status: "booked" | "failed", journal_entry_id?: string | null, error_code?: string, error?: string }[],
    summary: { total: number, booked: number, failed: number }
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
        "id": "7d1e…",
        "status": "booked",
        "journal_entry_id": "9a0b…"
      },
      {
        "id": "8e2f…",
        "status": "failed",
        "error_code": "INVOICE_BOOK_INVALID_STATUS",
        "error": "Endast skickade eller förfallna fakturor kan bokföras i efterhand."
      }
    ],
    "summary": {
      "total": 2,
      "booked": 1,
      "failed": 1
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/invoices/bulk-create`

**Create up to 50 draft invoices in one call (partial-success).**
`scope:invoices:draft|invoices:write · risk:medium · idempotent · dry-run · reversible`

Bulk-creation endpoint. Each invoice in the request array is validated and inserted independently. By default, individual failures do not roll back successes: the response carries a per-item results array with ok/error markers and a summary. Idempotent (the whole batch is keyed by the single Idempotency-Key). Dry-runnable.

**Use when:** You're importing a batch of invoices from another system, or producing many invoices programmatically (e.g. monthly subscription billing). Use dry-run first to validate the whole batch before committing.
**Do not use for:** Sending the same invoice to multiple customers: POST /invoices once per customer. Long-running imports of > 50 invoices: split into pages. Transactional all-or-nothing imports: not yet supported (passing all_or_nothing: true returns 501 NOT_IMPLEMENTED; the flag is reserved for a future RPC).

**Pitfalls:**
- Idempotency-Key is mandatory and covers the WHOLE batch. A retried bulk-create returns the cached full response: it does not retry only the failed items.
- Passing all_or_nothing: true returns 501 NOT_IMPLEMENTED. Today only partial-success batches exist; omit the flag (or pass false).
- Each item is built exactly like POST /invoices: the same fields (line discounts, text rows, articles, posting accounts, periodisering, ROT/RUT, per-invoice VAT treatment, payee account) and the same validation and error codes. A failing item is a per-item failure, not a whole-batch failure.
- Currency conversion is best-effort PER ITEM. A failed Riksbanken fetch leaves that item's SEK columns null but does NOT fail the item.
- Quotes (document_type: quote) are refused per item as VALIDATION_ERROR: a quote carries its own OF-number, valid_until and quote_status. Create quotes one at a time with POST /invoices.
- Self-billing invoices (is_self_billed: true) are refused per item as VALIDATION_ERROR: they are booked at once, not drafted. Register them one at a time with POST /invoices.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  invoices: { customer_id: string, invoice_date: string, due_date: string, delivery_date?: string | "", currency: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD", document_type?: "invoice" | "proforma" | "delivery_note" | "quote", valid_until?: string | "", your_reference?: string, our_reference?: string, invoice_marking?: string, delivery_address?: { name?: string | null, address_line1?: string | null, address_line2?: string | null, postal_code?: string | null, city?: string | null, country?: string | "" | null } | null, notes?: string, payment_link_url?: string | "", payment_link_auto?: boolean, qr_mode?: "auto" | "bank_app" | "swish" | "payment_link" | "none" | null, invoice_design_id?: string | "" | null, deduction_personnummer?: string, deduction_buyers?: { id?: string, name?: string, personnummer?: string, share_percent?: number | null }[], deduction_amount?: number | null, deduction_housing_designation?: string, deduction_apartment_number?: string, deduction_brf_org_number?: string | "", save_as_draft?: boolean, ore_rounding?: boolean, default_dimensions?: Record<string, string>, is_self_billed?: boolean, external_invoice_number?: string | "", self_billing_agreement_ref?: string, received_date?: string | "", vat_breakdown?: { vat_rate: 0 | 6 | 12 | 25, vat_amount: number }[], payment_cash_account_id?: string | "" | null, vat_treatment?: "standard" | "export" | "reverse_charge" | "reverse_charge_domestic" | "outside_scope" | null, delivery_country?: string | null, vat_registration_id?: string | null, items: { line_type?: "product" | "text", description: string, quantity: number, unit: string, unit_price: number, discount_percent?: number | null, amount_only?: boolean, vat_rate?: number, article_id?: string | null, revenue_account?: string | null, sales_order_item_id?: string | null, deduction_type?: "rot" | "rut" | "gron_teknik" | null, labor_hours?: number | null, work_type?: string | null, housing_designation?: string | null, apartment_number?: string | null, brf_org_number?: string | "" | null, accrual_period_start?: string | null, accrual_period_end?: string | null, accrual_balance_account?: string | null, dimensions?: Record<string, string> }[] }[],
  all_or_nothing?: boolean
}
```

Example request:
```json
{
  "invoices": [
    {
      "customer_id": "a8f1…",
      "invoice_date": "2026-05-12",
      "due_date": "2026-06-11",
      "currency": "SEK",
      "items": [
        {
          "description": "A",
          "quantity": 1,
          "unit": "st",
          "unit_price": 1000
        }
      ]
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    results: { ok: boolean, request_index: number, data?: unknown, error?: { code: string, message: string, details?: unknown } }[],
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
          "invoice_number": null,
          "status": "draft",
          "total": 1250
        }
      }
    ],
    "summary": {
      "total": 1,
      "succeeded": 1,
      "failed": 0
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/invoices/late-payment-interest`

**Dröjsmålsränta per customer invoice: interest earned by invoices paid late, and interest accrued on overdue unpaid ones.**
`scope:invoices:read · risk:low · idempotent`

Statutory late-payment interest (Räntelagen 6 §): Riksbankens referensränta for each half-year plus eight percentage points, or the company's own rate when it set one, on 365 days. Each payment that arrived after the due date earns interest on its own amount from the due date to its payment date; an open invoice accrues on its remaining amount up to as_of. Only payments booked in Accounted count: payment dates that came with an import, payments linked to imported verifikat, credit notes, customer losses and collection-provider payments are left out. A räntefaktura is never listed: it earns no interest itself. Each late-paid invoice names the räntefaktura that already charges its interest. Amounts are in each invoice's currency. Nothing is booked or sent.

**Use when:** Preparing a räntefaktura (interest invoice) after late payments, or checking what an overdue customer owes in interest.
**Do not use for:** Listing unpaid invoices without interest (GET /invoices) or invoices that could go to collection (GET /collections/candidates).

**Pitfalls:**
- An invoice paid late before the company moved to Accounted is not listed: its payment date came with the import.
- The interest is per invoice currency; totals are grouped by currency, never converted.
- Charge a row only once: one with interest_invoice set is already on a räntefaktura.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `as_of` | query | `string` | no | Compute up to this date (YYYY-MM-DD): payments after it are ignored and open invoices accrue to it. Default today, Europe/Stockholm. |

Response `200`:
```ts
{
  data: {
    as_of: string,
    rate: number,
    rate_is_override: boolean,
    consumer_rate_ceiling: number | null,
    paid_late: { invoice_id: string, invoice_number: string, customer_id: string | null, customer_name: string | null, currency: string, due_date: string, paid_late_amount: number, last_payment_date: string, days_late: number, interest: number, fully_paid: boolean, interest_invoice: { id: string, invoice_number: string, status: string } | null }[],
    overdue_open: { invoice_id: string, invoice_number: string, customer_name: string | null, currency: string, due_date: string, remaining_amount: number, days_overdue: number, interest: number }[],
    totals: { currency: string, paid_late_interest: number, overdue_interest: number }[]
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
    "as_of": "2026-10-26",
    "rate": 0.1,
    "rate_is_override": false,
    "paid_late": [
      {
        "invoice_id": "7d1e…",
        "invoice_number": "F-1042",
        "customer_id": "2b9c…",
        "customer_name": "Kund AB",
        "currency": "SEK",
        "due_date": "2026-09-01",
        "paid_late_amount": 12500,
        "last_payment_date": "2026-09-21",
        "days_late": 20,
        "interest": 68.49,
        "fully_paid": true,
        "interest_invoice": null
      }
    ],
    "overdue_open": [],
    "totals": [
      {
        "currency": "SEK",
        "paid_late_interest": 68.49,
        "overdue_interest": 0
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

### `GET /api/v1/companies/{companyId}/recurring-invoice-schedules`

**List the company's recurring invoice schedules, newest first.**
`scope:invoices:read · risk:low · idempotent`

Each schedule creates a customer invoice on day_of_month (clamped to the last day in shorter months) every interval_months months at send_hour, Europe/Stockholm, from its template lines. Answers status, auto_send, next_run_date, end_date, the last run and its invoice, the lines in their order and what one run bills excl. VAT. Filter by status. Paged with limit and offset: total_count, has_more and next_offset say what is left.

**Use when:** Before changing a schedule (its recurring_schedule_id and lines), or to see what will be invoiced and when.
**Do not use for:** The invoices a schedule created (GET /invoices), or a schedule's run history in detail.

**Pitfalls:**
- Send a line back with its article_id and accrue_to_period when you replace the lines: a line without them loses the link to its article and its periodisering.
- next_run_date is a day in Europe/Stockholm; the run happens at send_hour that day.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `status` | query | `"active" \| "paused"` | no | Only active or only paused schedules. Default both. |
| `limit` | query | `number` | no | Schedules per page, 1-100. Default 50. |
| `offset` | query | `number` | no | Schedules to skip: next_offset of the previous page. Default 0. |

Response `200`:
```ts
{
  data: {
    schedules: { recurring_schedule_id: string, name: string, status: "active" | "paused", customer_id: string, customer_name: string | null, day_of_month: number, interval_months: number, send_hour: number, payment_terms_days: number, currency: string, auto_send: boolean, invoice_design_id: string | null, next_run_date: string, end_date: string | null, period_start: string | null, last_run_at: string | null, last_invoice_id: string | null, last_run_warning: string | null, generated_count: number, monthly_total_excl_vat: number, default_dimensions: Record<string, string>, items: { line_type: string, description: string, quantity: number, unit: string, unit_price: number, vat_rate: number | null, dimensions: Record<string, string>, article_id: string | null, accrue_to_period: boolean }[], one_off_items: { line_type: string, description: string, quantity: number, unit: string, unit_price: number, vat_rate: number | null, dimensions: Record<string, string>, article_id: string | null, accrue_to_period: boolean }[], one_off_revision: string }[],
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
    "schedules": [
      {
        "recurring_schedule_id": "5c2d…",
        "name": "Månadsavgift support",
        "status": "active",
        "customer_id": "0a1b…",
        "customer_name": "Kunden AB",
        "day_of_month": 25,
        "interval_months": 1,
        "send_hour": 8,
        "payment_terms_days": 30,
        "currency": "SEK",
        "auto_send": false,
        "invoice_design_id": null,
        "next_run_date": "2026-12-25",
        "end_date": null,
        "period_start": null,
        "last_run_at": "2026-11-25T07:00:12Z",
        "last_invoice_id": "9e8f…",
        "last_run_warning": null,
        "generated_count": 4,
        "monthly_total_excl_vat": 5000,
        "default_dimensions": {},
        "items": [
          {
            "line_type": "product",
            "description": "Support {månad}",
            "quantity": 1,
            "unit": "st",
            "unit_price": 5000,
            "vat_rate": null,
            "dimensions": {},
            "article_id": null,
            "accrue_to_period": false
          }
        ],
        "one_off_items": [],
        "one_off_revision": "cbe5cfdf7c2118a9-SEK"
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

### `POST /api/v1/companies/{companyId}/recurring-invoice-schedules`

**Create a recurring invoice schedule: a customer invoice from the same lines every interval_months months.**
`scope:invoices:write · risk:medium · idempotent · dry-run · reversible`

The schedule creates a customer invoice on day_of_month (29-31 clamp to the last day in shorter months) every interval_months months at send_hour, Europe/Stockholm, from its template lines, first on start_date or the next occurrence of day_of_month, last on or before end_date when one is given (the schedule then pauses itself). With auto_send false (the default) each invoice is a draft for a person to send; with auto_send true each one is numbered, issued and sent to the customer with no further approval, the customer's way (invoice_send_way, then the company's send order) or by email. ?stage=true proposes the schedule for a person to approve instead of creating it. Dry-runnable: the preview names the first run and what one run bills.

**Use when:** The customer is invoiced the same thing on a fixed rhythm: a subscription, a retainer, rent or a support agreement.
**Do not use for:** A single invoice (POST /invoices), or changing a schedule that exists (PATCH /recurring-invoice-schedules/{id}).

**Pitfalls:**
- auto_send true needs a customer with an email address, else 400 VALIDATION_ERROR (details.field auto_send). Its proposal is high risk: approving it lets every run send an invoice.
- start_date off the grid (not on day_of_month, clamped) or in the past answers 400 VALIDATION_ERROR (details.field start_date).
- A line's article_id must be one of the company's articles (400, details.field items); {periodstart}, {periodslut}, {nästa periodstart} and accrue_to_period need period_start.
- An end_date before the first run answers 400 VALIDATION_ERROR (details.field end_date).
- Over MCP the schedule is always staged: nothing exists until a person approves it.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  customer_id: string,
  name: string,
  day_of_month: number,
  interval_months?: number,
  send_hour?: number,
  payment_terms_days?: number,
  currency?: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD",
  your_reference?: string,
  our_reference?: string,
  notes?: string,
  auto_send?: boolean,
  default_dimensions?: Record<string, string>,
  invoice_design_id?: string | "" | null,
  start_date?: string,
  period_start?: string | null,
  end_date?: string | null,
  items: { line_type?: "product" | "text", description: string, quantity: number, unit?: string, unit_price: number, vat_rate?: 0 | 6 | 12 | 25 | null, dimensions?: Record<string, string>, article_id?: string | null, accrue_to_period?: boolean }[]
}
```

Example request:
```json
{
  "customer_id": "0a1b…",
  "name": "Månadsavgift support",
  "day_of_month": 25,
  "items": [
    {
      "description": "Support {månad}",
      "quantity": 1,
      "unit": "st",
      "unit_price": 5000
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    recurring_schedule_id: string,
    name: string,
    customer_id: string,
    day_of_month: number,
    interval_months: number,
    send_hour: number,
    currency: string,
    auto_send: boolean,
    status: "active",
    next_run_date: string,
    end_date: string | null,
    item_count: number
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
    "recurring_schedule_id": "5c2d…",
    "name": "Månadsavgift support",
    "customer_id": "0a1b…",
    "day_of_month": 25,
    "interval_months": 1,
    "send_hour": 8,
    "currency": "SEK",
    "auto_send": false,
    "status": "active",
    "next_run_date": "2026-12-25",
    "end_date": null,
    "item_count": 1
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/recurring-invoice-schedules/{id}`

**Change a recurring invoice schedule: its fields, its status (pause or resume) or all of its lines.**
`scope:invoices:write · risk:medium · idempotent · dry-run · reversible`

Changes only the fields given; items replaces every line, one_off_items the lines for the next invoice only. status paused stops the schedule, active resumes it. A new day_of_month, or resuming a schedule whose next_run_date has passed, moves next_run_date to the next run strictly after today (never today, so no edit sends an invoice the same hour); next_run_date given re-phases the schedule and wins. Any other change leaves next_run_date alone. ?stage=true proposes the change for a person to approve instead of making it. Dry-runnable: the preview shows the schedule as it is (current), the changes and the schedule as it would be (proposed).

**Use when:** A price, a line, the rhythm or the customer of a schedule changes, its next invoice needs a line of its own (one_off_items), or the schedule should pause or resume.
**Do not use for:** Creating a schedule (POST /recurring-invoice-schedules), or changing an invoice a schedule already created (PATCH /invoices/{id}).

**Pitfalls:**
- An unknown schedule_id answers 404 RECURRING_SCHEDULE_NOT_FOUND.
- next_run_date off the grid of the day_of_month in effect, or not after today, answers 400 VALIDATION_ERROR (details.field next_run_date). A proposal approved after its next_run_date passed rolls it forward on the same grid.
- Turning auto_send on, or moving an auto-sending schedule to another customer, needs that customer's email address (400, details.field auto_send). Only a proposal that sets auto_send true is high risk; a customer move alone stays medium.
- items replaces every line: send the ones to keep too, each with its article_id and accrue_to_period.
- one_off_items sent again after the invoice they were for was created puts them on the next invoice too. Send expected_generated_count with them (the generated_count you read): 400 (details.field expected_generated_count) when an invoice was created since.
- one_off_items replaces the lines waiting: send those too. expected_one_off_revision (the one_off_revision you read) answers 400 when other lines wait now or the currency is another.
- Another currency answers 400 VALIDATION_ERROR (details.field currency) while a one-off line with a price is on no issued invoice: send one_off_items with the new prices in the same change, and first send or remove a draft that has one.
- An active schedule whose next run would fall after end_date answers 400 VALIDATION_ERROR (details.field end_date): move end_date later, set it to null, or pause the schedule.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  customer_id?: string,
  name?: string,
  day_of_month?: number,
  interval_months?: number,
  send_hour?: number,
  payment_terms_days?: number,
  currency?: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD",
  your_reference?: string | null,
  our_reference?: string | null,
  notes?: string | null,
  auto_send?: boolean,
  status?: "active" | "paused",
  next_run_date?: string,
  default_dimensions?: Record<string, string>,
  invoice_design_id?: string | "" | null,
  period_start?: string | null,
  end_date?: string | null,
  items?: { line_type?: "product" | "text", description: string, quantity: number, unit?: string, unit_price: number, vat_rate?: 0 | 6 | 12 | 25 | null, dimensions?: Record<string, string>, article_id?: string | null, accrue_to_period?: boolean }[],
  one_off_items?: { line_type?: "product" | "text", description: string, quantity: number, unit?: string, unit_price: number, vat_rate?: 0 | 6 | 12 | 25 | null, dimensions?: Record<string, string>, article_id?: string | null, accrue_to_period?: boolean }[],
  expected_generated_count?: number,
  expected_one_off_revision?: string
}
```

Example request:
```json
{
  "status": "paused"
}
```

Response `200`:
```ts
{
  data: {
    recurring_schedule_id: string,
    status: "active" | "paused",
    updated_fields: string[],
    items_replaced: boolean,
    item_count?: number,
    one_off_item_count?: number,
    next_run_date?: string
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
    "recurring_schedule_id": "5c2d…",
    "status": "paused",
    "updated_fields": [
      "status"
    ],
    "items_replaced": false
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/setoffs`

**Set off (kvitta) an open customer invoice against an open supplier invoice of the same counterparty: one verifikat, both invoices lowered, the net left to pay or receive.**
`scope:invoices:write · risk:high · idempotent · dry-run · reversible`

Books Dr accounts payable / Cr accounts receivable (the accounts the invoices' own vouchers booked) for amount, at most the smaller remaining amount (the default). An amount within a krona of the customer invoice's remaining amount (its rounded Att betala) settles it in full, the öresavrundning on 3740. VAT is untouched. Both invoices get a payment row dated setoff_date and their remaining amounts go down; the net is then matched to the bank line like any part payment. A kvittningsavräkning is archived on the verifikat as underlag. SEK only; refused for credit notes, ROT/RUT invoices, invoices not booked as receivable or payable (kontantmetoden), an open collection case, or a supplier invoice with a payment on its way.

**Use when:** A company sells to and buys from the same legal person and settles the two against each other instead of paying both in full.
**Do not use for:** Settling a credit note against its invoice (credit the invoice), or recording a payment received or made (mark the invoice paid or match the bank line).

**Pitfalls:**
- Both cards must belong to the same counterparty (same organisation number, or merged in Motparter): 422 SETOFF_PARTY_MISMATCH / SETOFF_NO_PARTY.
- A supplier invoice entered at the bank, in a payment file or in an open payment order is refused (409 SETOFF_PAYMENT_IN_FLIGHT): the bank would pay the full amount.
- A setoff_date in the räkenskapsår right after the latest one, at most three months ahead, creates that year with the booking (the dry run names it in opens_fiscal_year), unless the latest is the company's first, is shorter than twelve months and can be extended. Any other date without an open fiscal year answers 422 SETOFF_NO_FISCAL_PERIOD.
- A mistake is undone by reversing (storno) the set-off verifikat; it is never corrected in place.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{
  invoice_id: string,
  supplier_invoice_id: string,
  amount?: number,
  setoff_date?: string,
  note?: string,
  party_id?: string
}
```

Example request:
```json
{
  "invoice_id": "2a9c…",
  "supplier_invoice_id": "79f1…",
  "setoff_date": "2026-09-30",
  "note": "Kvittning enligt flexavtal"
}
```

Response `200`:
```ts
{
  data: {
    setoff_id: string,
    journal_entry_id: string,
    voucher_series: string | null,
    voucher_number: number | null,
    party_id: string,
    amount: number,
    setoff_date: string,
    invoice: { invoice_id: string, status: string, remaining_amount: number },
    supplier_invoice: { supplier_invoice_id: string, status: string, remaining_amount: number },
    net: { direction: "we_pay" | "they_pay" | "settled", amount: number },
    underlag_document_id: string | null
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
    "setoff_id": "5d1e…",
    "journal_entry_id": "c41d…",
    "amount": 1388,
    "invoice": {
      "invoice_id": "2a9c…",
      "status": "paid",
      "remaining_amount": 0
    },
    "supplier_invoice": {
      "supplier_invoice_id": "79f1…",
      "status": "partially_paid",
      "remaining_amount": 3116
    },
    "net": {
      "direction": "we_pay",
      "amount": 3116
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/setoffs/counterparty`

**A counterparty that is both customer and supplier, as one relation: its open customer and supplier invoices, the net per currency and its set-offs.**
`scope:reports:read · risk:low · idempotent`

Name the counterparty by exactly one of party_id, customer_id or supplier_id. Every customer and supplier card of the same legal person (one party, linked by organisation number) is included. Each open invoice says whether it can be set off now and why not (ineligible_reason). The net is receivable minus payable: above zero they pay us, below zero we pay them. Credit notes are not included.

**Use when:** Deciding what to set off between a customer that is also a supplier, or checking what is left to pay or receive after a set-off.
**Do not use for:** The full kund- or leverantörsreskontra (use the ledger reports).

**Pitfalls:**
- A card without an organisation number has no party until it is merged in Motparter (404 SETOFF_PARTY_NOT_FOUND).
- Totals are per currency; only SEK invoices can be set off.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `party_id` | query | `string` | no | The counterparty (Motparter). |
| `customer_id` | query | `string` | no | A customer card of the counterparty. |
| `supplier_id` | query | `string` | no | A supplier card of the counterparty. |

Response `200`:
```ts
{
  data: {
    party: { party_id: string, name: string, org_number: string | null },
    customers: { customer_id: string, name: string }[],
    suppliers: { supplier_id: string, name: string }[],
    receivables: { invoice_id: string, customer_id: string | null, number: string | null, invoice_date: string, due_date: string | null, currency: string, total: number, remaining_amount: number, status: string, setoff_eligible: boolean, ineligible_reason: "credit_note" | "not_open" | "currency" | "deduction" | "not_booked" | "no_party" | "collection_open" | "payment_in_flight" | null }[],
    payables: { supplier_invoice_id: string, supplier_id: string | null, number: string | null, arrival_number: number | null, invoice_date: string, due_date: string | null, currency: string, total: number, remaining_amount: number, status: string, setoff_eligible: boolean, ineligible_reason: "credit_note" | "not_open" | "currency" | "deduction" | "not_booked" | "no_party" | "collection_open" | "payment_in_flight" | null }[],
    totals: { currency: string, receivable: number, payable: number, net: number, direction: "they_pay" | "we_pay" | "settled" }[],
    setoffs: { setoff_id: string, setoff_date: string, amount: number, status: "booked" | "reversed", invoice_id: string, supplier_invoice_id: string, journal_entry_id: string, note: string | null }[]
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
    "party": {
      "party_id": "7fc2…",
      "name": "Exempel Energi AB",
      "org_number": "5599887766"
    },
    "totals": [
      {
        "currency": "SEK",
        "receivable": 1388,
        "payable": 4504,
        "net": -3116,
        "direction": "we_pay"
      }
    ]
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```
