<!-- GENERATED FILE, do not edit. Source: lib/api/v1 registry + scripts/api-skill/overlays. Regenerate with `npm run apiskill:generate`. -->

# Customers and articles endpoints

The customer register (bulk-create supported, archive via DELETE) and the article register used for invoice line linkage (find by number, EAN or text, read what changed, create and change, bulk-create and bulk-update supported).

Conventions (auth, envelope, pagination, dry-run, idempotency, standard errors)
are in SKILL.md and are not repeated per endpoint.

### `GET /api/v1/companies/{companyId}/articles`

**List the article register (artikelregister), or find articles in it.**
`scope:articles:read|invoices:read · risk:low · idempotent`

Returns the company's articles. Without parameters: every active article, ordered by name, in one answer. article_number, ean and search find articles, updated_since returns the ones changed since a time, and include_inactive=true adds the inactive ones; everything you send must match. Send limit (or cursor) to read the register in pages: the answer then has at most limit articles, and meta.next_cursor when there are more. Use the returned id as items[].article_id when creating invoices; housework_type carries the ROT/RUT arbetstypskod for service articles, or a grön teknik installation type (INSTALLATION_SOLCELLER, INSTALLATION_LAGRING, INSTALLATION_LADDPUNKT, also on goods), and revenue_account the optional BAS class-3 override.

**Use when:** You need an article before composing invoice lines (its article_id, its price and VAT defaults, whether it is a ROT/RUT service), want to look one up by its number or EAN, or keep another system's articles in step with this register.
**Do not use for:** Reading one article whose id you have (GET …/articles/{id}). Creating articles (POST …/articles or …/articles/bulk-create) or changing them (PATCH …/articles/{id} or POST …/articles/bulk-update). Invoice line creation itself (POST …/invoices with items[].article_id).

**Pitfalls:**
- Linking article_id does NOT auto-fill the invoice line: send description, unit_price, vat_rate etc. explicitly on the item (copy them from this response).
- price_excl_vat always excludes VAT.
- price_excl_vat is denominated in the article's own currency, which is NOT always SEK. Check currency before copying the price onto an invoice line: the invoice carries a single currency for all its lines and there is no FX conversion here.
- housework_type is an arbetstypskod hint (e.g. BYGG, STAD, INSTALLATION_SOLCELLER); the invoice line still needs deduction_type + labor_hours + work_type set explicitly for ROT/RUT and grön teknik.
- Inactive articles (active=false) are hidden by default but remain linkable for historical reads.
- That holds for every filter too: an inactive article is found by its number, and deactivating one shows in ?updated_since, only with include_inactive=true. Send it when you keep a copy of the register.
- Pages come in the order the articles were created, or oldest change first with updated_since; only the whole register in one answer is ordered by name.
- An article that was deleted in the app (possible only while no invoice line uses it) leaves the register and is not in ?updated_since. Read the whole register now and then to find such articles.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `article_number` | query | `string` | no | Only the article with exactly this number. Upper and lower case are told apart. |
| `ean` | query | `string` | no | Only articles with exactly this EAN. |
| `search` | query | `string` | no | Case-insensitive match anywhere in the name, the article number or the EAN, 1-200 characters. |
| `include_inactive` | query | `"true" \| "false"` | no | true also returns inactive articles. Default: active only. |
| `updated_since` | query | `string` | no | ISO 8601 timestamp. Return only rows created or changed at or after it, ordered by updated_at then id (oldest change first) instead of the default order. Store the updated_at of the last row you received and pass it back minus a safety margin of a few minutes, and replace the copy you hold of each returned row by its id: a row returned again inside the margin can carry the same updated_at with newer embedded data, such as invoice lines written just after the invoice. |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100. Larger values are clamped to 100. Without limit and cursor every article that matches comes in one answer. |

Response `200`:
```ts
{
  data: {
    articles: { id: string, handle?: string, article_number: string | null, name: string, name_en: string | null, type: "vara" | "tjanst", unit: string, price_excl_vat: number, currency: string, vat_rate: number, revenue_account: string | null, cost_price: number | null, ean: string | null, housework_type: string | null, notes: string | null, active: boolean, created_at: string, updated_at: string }[]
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
    "articles": [
      {
        "id": "0e9c…",
        "article_number": "A-0001",
        "name": "Takarbete",
        "name_en": null,
        "type": "tjanst",
        "unit": "tim",
        "price_excl_vat": 850,
        "currency": "SEK",
        "vat_rate": 25,
        "revenue_account": null,
        "cost_price": null,
        "ean": null,
        "housework_type": "BYGG",
        "notes": null,
        "active": true,
        "created_at": "2026-05-01T09:14:33Z",
        "updated_at": "2026-05-01T09:14:33Z"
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

### `POST /api/v1/companies/{companyId}/articles`

**Create an article (artikel).**
`scope:articles:write · risk:low · idempotent · dry-run`

Adds one article to the article register. Requires Idempotency-Key (UUID). Supports ?dry_run=true for input validation without committing: the preview is the would-be article with id and timestamps null, and article_number null unless you send one. Only name and price_excl_vat are required; the rest defaults to type tjanst, unit st, vat_rate 25 and currency SEK, and the article number is assigned when you send none. If assigning it fails, the article is still created and answers article_number null.

**Use when:** A connected system sells something that is not in the article register yet and needs an article_id to put on invoice lines.
**Do not use for:** Creating many at once (POST …/articles/bulk-create). Changing or deactivating an article (PATCH …/articles/{id}). Putting an article on an invoice (POST …/invoices with items[].article_id).

**Pitfalls:**
- Idempotency-Key is mandatory: calls without it return 400 VALIDATION_ERROR.
- Look for the article first (GET …/articles?article_number=…&include_inactive=true): two articles may share a name, only article_number is unique. A number already taken answers 409 ARTICLE_DUPLICATE_NUMBER on the create; the dry run does not check it.
- price_excl_vat always excludes VAT, and is in the article's own currency.
- revenue_account is optional: without it the account follows the VAT treatment of the invoice. An account of class 1-3 that is not active in the chart answers 400 ACCOUNTS_NOT_IN_CHART; a number of class 1-3 that is neither in the chart nor in BAS answers 400 ARTICLE_REVENUE_ACCOUNT_INVALID; anything that is not a four-digit account of class 1-3 is a 400 VALIDATION_ERROR.
- housework_type takes a ROT/RUT arbetstypskod (e.g. BYGG, STAD), a grön teknik installation type, or bare ROT or RUT; any other value is a 400.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  name: string,
  type?: "vara" | "tjanst",
  unit?: string,
  price_excl_vat: number,
  vat_rate?: 0 | 6 | 12 | 25,
  currency?: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD",
  revenue_account?: string | null,
  cost_price?: number | null,
  ean?: string | null,
  housework_type?: string | null,
  name_en?: string | null,
  notes?: string | null,
  article_number?: string | null
}
```

Example request:
```json
{
  "name": "Hemstädning",
  "type": "tjanst",
  "unit": "tim",
  "price_excl_vat": 400,
  "vat_rate": 25,
  "housework_type": "STAD"
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    article_number: string | null,
    name: string,
    name_en: string | null,
    type: "vara" | "tjanst",
    unit: string,
    price_excl_vat: number,
    currency: string,
    vat_rate: number,
    revenue_account: string | null,
    cost_price: number | null,
    ean: string | null,
    housework_type: string | null,
    notes: string | null,
    active: boolean,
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
    "article_number": "2",
    "name": "Hemstädning",
    "name_en": null,
    "type": "tjanst",
    "unit": "tim",
    "price_excl_vat": 400,
    "currency": "SEK",
    "vat_rate": 25,
    "revenue_account": null,
    "cost_price": null,
    "ean": null,
    "housework_type": "STAD",
    "notes": null,
    "active": true,
    "created_at": "2026-05-12T16:00:00Z",
    "updated_at": "2026-05-12T16:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/articles/{id}`

**Retrieve a single article by id.**
`scope:articles:read|invoices:read · risk:low · idempotent`

Returns one article with every field the list returns, whether it is active or not. An id the company has no article for answers 404 ARTICLE_NOT_FOUND.

**Use when:** You stored an article id and want its price, VAT rate or whether it is still active.
**Do not use for:** Finding an article by its number, EAN or name (GET …/articles with article_number, ean or search).

**Pitfalls:**
- price_excl_vat always excludes VAT, and is in the article's own currency.
- active: false means the article is out of use. The list hides it, this endpoint does not.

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
    article_number: string | null,
    name: string,
    name_en: string | null,
    type: "vara" | "tjanst",
    unit: string,
    price_excl_vat: number,
    currency: string,
    vat_rate: number,
    revenue_account: string | null,
    cost_price: number | null,
    ean: string | null,
    housework_type: string | null,
    notes: string | null,
    active: boolean,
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
    "article_number": "A-0001",
    "name": "Takarbete",
    "name_en": null,
    "type": "tjanst",
    "unit": "tim",
    "price_excl_vat": 850,
    "currency": "SEK",
    "vat_rate": 25,
    "revenue_account": null,
    "cost_price": null,
    "ean": null,
    "housework_type": "BYGG",
    "notes": null,
    "active": true,
    "created_at": "2026-05-01T09:14:33Z",
    "updated_at": "2026-05-01T09:14:33Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/articles/{id}`

**Change an article: its price, texts, VAT rate, number, or whether it is in use.**
`scope:articles:write · risk:low · idempotent · dry-run · reversible`

Changes the fields you send and leaves the others as they are. active: false takes the article out of use and active: true brings it back. Answers the whole article as the list returns it. Requires Idempotency-Key (UUID). Supports ?dry_run=true: the preview is the article as it would be, with `changes` naming each field that would get another value (from and to).

**Use when:** Something about an article changed in the system it comes from: a new price, a new name, or it is no longer sold.
**Do not use for:** Changing many articles (POST …/articles/bulk-update takes 50 a call). Changing an invoice line: it holds its own copy of the price and the text.

**Pitfalls:**
- Idempotency-Key is mandatory: calls without it return 400 VALIDATION_ERROR.
- A body with no field to change returns 400 VALIDATION_ERROR. A field name we do not know is ignored, so a misspelled one alone ends there too.
- null (or "") clears article_number, ean, name_en and notes, and null clears cost_price, revenue_account and housework_type. name and price_excl_vat cannot be cleared.
- Another article already has the number: 409 ARTICLE_DUPLICATE_NUMBER. The dry run does not check it.
- Invoices already created keep their lines as they are: the new price applies where the article is used from now on.
- currency only says which currency the price is in. Changing it does not convert price_excl_vat: send both.
- revenue_account follows the rules of the create: 400 ACCOUNTS_NOT_IN_CHART for an account that is not active in the chart, 400 ARTICLE_REVENUE_ACCOUNT_INVALID for a number that is no revenue account.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  name?: string,
  type?: "vara" | "tjanst",
  unit?: string,
  price_excl_vat?: number,
  vat_rate?: 0 | 6 | 12 | 25,
  currency?: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD",
  revenue_account?: string | null,
  cost_price?: number | null,
  ean?: string | null,
  housework_type?: string | null,
  name_en?: string | null,
  notes?: string | null,
  article_number?: string | null,
  active?: boolean
}
```

Example request:
```json
{
  "price_excl_vat": 895
}
```

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    article_number: string | null,
    name: string,
    name_en: string | null,
    type: "vara" | "tjanst",
    unit: string,
    price_excl_vat: number,
    currency: string,
    vat_rate: number,
    revenue_account: string | null,
    cost_price: number | null,
    ean: string | null,
    housework_type: string | null,
    notes: string | null,
    active: boolean,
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
    "article_number": "A-0001",
    "name": "Takarbete",
    "name_en": null,
    "type": "tjanst",
    "unit": "tim",
    "price_excl_vat": 895,
    "currency": "SEK",
    "vat_rate": 25,
    "revenue_account": null,
    "cost_price": null,
    "ean": null,
    "housework_type": "BYGG",
    "notes": null,
    "active": true,
    "created_at": "2026-05-01T09:14:33Z",
    "updated_at": "2026-05-12T16:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/articles/bulk-create`

**Create up to 50 articles in one call (partial success).**
`scope:articles:write · risk:low · idempotent · dry-run`

Creates each article as POST …/articles does, in the order you send them. One that is refused does not undo or stop the others. The answer has one result per article (request_index is its place in your list, counted from 0) and a summary. A result is ok with the article in data, or not ok with the code, message and details that POST …/articles answers. Requires one Idempotency-Key (UUID) for the whole batch. Supports ?dry_run=true: nothing is written and each result holds data.preview.

**Use when:** You move a whole product register over, or a connected system adds several articles at once.
**Do not use for:** Changing articles that exist (POST …/articles/bulk-update). More than 50 articles in one call: send them in batches of 50.

**Pitfalls:**
- The call answers 200 also when articles in it were refused: read summary.failed and the ok of each result.
- An article that breaks the schema (no name, a negative price) refuses the whole call with 400 VALIDATION_ERROR, before anything is created. Its issues name the article, counted from 0: articles.3.name.
- Idempotency-Key covers the WHOLE batch: a retry with the same key answers the stored result again and creates nothing. Send the refused articles, corrected, in a new call with a new key.
- An article_number that is already taken, also by an earlier article in the same call, fails alone with ARTICLE_DUPLICATE_NUMBER. The dry run does not check numbers.
- Send an article_number with every article if you can. When a call is cut off before it answers, sending it again then creates only the articles that are missing; one without a number could be created twice.
- Passing all_or_nothing: true returns 501 NOT_IMPLEMENTED.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  articles: { name: string, type?: "vara" | "tjanst", unit?: string, price_excl_vat: number, vat_rate?: 0 | 6 | 12 | 25, currency?: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD", revenue_account?: string | null, cost_price?: number | null, ean?: string | null, housework_type?: string | null, name_en?: string | null, notes?: string | null, article_number?: string | null }[],
  all_or_nothing?: boolean
}
```

Example request:
```json
{
  "articles": [
    {
      "name": "Takarbete",
      "article_number": "A-0001",
      "type": "tjanst",
      "unit": "tim",
      "price_excl_vat": 850,
      "housework_type": "BYGG"
    },
    {
      "name": "Skruv 5 mm",
      "article_number": "A-0001",
      "type": "vara",
      "price_excl_vat": 1.2
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    results: { request_index: number, ok: boolean, data?: { id: string, article_number: string | null, name: string, name_en: string | null, type: "vara" | "tjanst", unit: string, price_excl_vat: number, currency: string, vat_rate: number, revenue_account: string | null, cost_price: number | null, ean: string | null, housework_type: string | null, notes: string | null, active: boolean, created_at: string, updated_at: string }, error?: { code: string, message: string, details?: unknown } }[],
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
          "article_number": "A-0001",
          "name": "Takarbete",
          "name_en": null,
          "type": "tjanst",
          "unit": "tim",
          "price_excl_vat": 850,
          "currency": "SEK",
          "vat_rate": 25,
          "revenue_account": null,
          "cost_price": null,
          "ean": null,
          "housework_type": "BYGG",
          "notes": null,
          "active": true,
          "created_at": "2026-05-01T09:14:33Z",
          "updated_at": "2026-05-01T09:14:33Z"
        }
      },
      {
        "ok": false,
        "request_index": 1,
        "error": {
          "code": "ARTICLE_DUPLICATE_NUMBER",
          "message": "An article with that article number already exists.",
          "details": {
            "articleNumber": "A-0001"
          }
        }
      }
    ],
    "summary": {
      "total": 2,
      "succeeded": 1,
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

### `POST /api/v1/companies/{companyId}/articles/bulk-update`

**Change up to 50 articles in one call (partial success).**
`scope:articles:write · risk:low · idempotent · dry-run · reversible`

Changes each article as PATCH …/articles/{id} does, in the order you send them. Name the article with article_id, or with article_number if that is what your system knows, and send only the fields to change. One that is refused does not undo or stop the others. The answer has one result per article (request_index is its place in your list, counted from 0) and a summary. A result is ok with the whole article in data, or not ok with the code, message and details that PATCH answers. Requires one Idempotency-Key (UUID) for the whole batch. Supports ?dry_run=true: nothing is written and each result holds data.preview, with `changes` naming what would change.

**Use when:** Many articles change at once: a price campaign, a new price list, or articles that are no longer sold.
**Do not use for:** Articles that are not in the register yet: an unknown number is refused, never created (POST …/articles/bulk-create). More than 50 articles in one call: send them in batches of 50.

**Pitfalls:**
- The call answers 200 also when articles in it were refused: read summary.failed and the ok of each result.
- Without article_id, article_number says which article you mean, exactly as the register has it (upper and lower case are told apart, inactive articles are found too). To give an article another number, send its article_id and the new article_number.
- An article the company does not have fails alone with ARTICLE_NOT_FOUND.
- The field for the id is article_id, as in every request body, not id.
- An article that breaks the schema (a negative price, neither article_id nor article_number) refuses the whole call with 400 VALIDATION_ERROR, before anything is changed. Its issues name the article, counted from 0: articles.3.price_excl_vat.
- Idempotency-Key covers the WHOLE batch: a retry with the same key answers the stored result again and changes nothing. Send the refused articles, corrected, in a new call with a new key.
- The dry run judges each article as it is now: it does not see what an earlier article in the same call would change, and does not check whether a new number is taken.
- Passing all_or_nothing: true returns 501 NOT_IMPLEMENTED.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  articles: { name?: string, type?: "vara" | "tjanst", unit?: string, price_excl_vat?: number, vat_rate?: 0 | 6 | 12 | 25, currency?: "SEK" | "EUR" | "USD" | "GBP" | "NOK" | "DKK" | "CHF" | "CAD" | "AUD", revenue_account?: string | null, cost_price?: number | null, ean?: string | null, housework_type?: string | null, name_en?: string | null, notes?: string | null, article_number?: string | null, active?: boolean, article_id?: string }[],
  all_or_nothing?: boolean
}
```

Example request:
```json
{
  "articles": [
    {
      "article_number": "A-0001",
      "price_excl_vat": 895
    },
    {
      "article_number": "A-0999",
      "active": false
    }
  ]
}
```

Response `200`:
```ts
{
  data: {
    results: { request_index: number, ok: boolean, data?: { id: string, article_number: string | null, name: string, name_en: string | null, type: "vara" | "tjanst", unit: string, price_excl_vat: number, currency: string, vat_rate: number, revenue_account: string | null, cost_price: number | null, ean: string | null, housework_type: string | null, notes: string | null, active: boolean, created_at: string, updated_at: string }, error?: { code: string, message: string, details?: unknown } }[],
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
          "article_number": "A-0001",
          "name": "Takarbete",
          "name_en": null,
          "type": "tjanst",
          "unit": "tim",
          "price_excl_vat": 895,
          "currency": "SEK",
          "vat_rate": 25,
          "revenue_account": null,
          "cost_price": null,
          "ean": null,
          "housework_type": "BYGG",
          "notes": null,
          "active": true,
          "created_at": "2026-05-01T09:14:33Z",
          "updated_at": "2026-05-12T16:00:00Z"
        }
      },
      {
        "ok": false,
        "request_index": 1,
        "error": {
          "code": "ARTICLE_NOT_FOUND",
          "message": "Article not found."
        }
      }
    ],
    "summary": {
      "total": 2,
      "succeeded": 1,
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

### `GET /api/v1/companies/{companyId}/customers`

**List customers for a company.**
`scope:customers:read · risk:low · idempotent`

Returns active customers in created-first order. Pass ?include_archived=true to include archived rows. Use ?search to match against name or org_number.

**Use when:** You need a customer roster: for building a UI picker, syncing a CRM, or resolving a customer_id before creating an invoice.
**Do not use for:** Fetching a single customer you already know the id of: use GET /api/v1/companies/{companyId}/customers/{id}. Suppliers are a separate resource.

**Pitfalls:**
- ?updated_since includes archived customers only with include_archived=true: archiving is a change to the row (archived_at set), and the default filter hides archived rows from the feed too.
- Archived customers are hidden by default; the dashboard makes the same choice.
- org_number is included so callers can match against external CRM identifiers, except where it is a natural person's identity number: a sole trader (enskild firma) has no org number of its own, so its org_number and vat_number come back null in the list. Read the record with GET /customers/{id} for the full value.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `customer_type` | query | `"individual" \| "swedish_business" \| "eu_business" \| "non_eu_business"` | no | Only customers of this type. |
| `search` | query | `string` | no | Case-insensitive match on the name (anywhere) or the org number (prefix), 1-200 characters. |
| `include_archived` | query | `"true" \| "false"` | no | true also returns archived customers. Default: false. |
| `cursor` | query | `string` | no | Opaque cursor from the previous page's meta.next_cursor. Omit for the first page. |
| `limit` | query | `number` | no | Page size, 1-100 (default 50). Larger values are clamped to 100. |
| `updated_since` | query | `string` | no | ISO 8601 timestamp. Return only rows created or changed at or after it, ordered by updated_at then id (oldest change first) instead of the default order. Store the updated_at of the last row you received and pass it back minus a safety margin of a few minutes, and replace the copy you hold of each returned row by its id: a row returned again inside the margin can carry the same updated_at with newer embedded data, such as invoice lines written just after the invoice. |

Response `200`:
```ts
{
  data: { id: string, handle?: string, name: string, customer_type: "individual" | "swedish_business" | "eu_business" | "non_eu_business", email: string | null, org_number: string | null, vat_number: string | null, default_payment_terms: number, party_id?: string | null, archived_at: string | null, created_at: string, updated_at: string }[],
  meta: {
    request_id: string,
    api_version: string,
    next_cursor?: string | null,
    audit?: { voucher_number?: string, voucher_url?: string, audit_trail_url?: string, immutable_at?: string },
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
      "name": "Acme AB",
      "customer_type": "swedish_business",
      "email": "finance@acme.example",
      "org_number": "556677-8899",
      "vat_number": "SE556677889901",
      "default_payment_terms": 30,
      "archived_at": null,
      "created_at": "2025-04-12T08:30:00Z"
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

### `POST /api/v1/companies/{companyId}/customers`

**Create a customer.**
`scope:customers:write · risk:low · idempotent · dry-run · reversible`

Creates a new customer for the company. Requires Idempotency-Key (UUID). Supports ?dry_run=true for input validation without committing: the dry-run response shows the would-be record minus id and timestamps. EU-business customers with a VAT number are auto-validated against VIES on commit.

**Use when:** You need to register a new customer before invoicing them. Use dry-run first to catch validation errors before committing.
**Do not use for:** Updating an existing customer (PATCH instead). Creating suppliers (different resource).

**Pitfalls:**
- Idempotency-Key is mandatory: calls without it return 400 VALIDATION_ERROR.
- org_number is not unique. A number another customer already has still creates a second customer, with no warning. Look first: GET …/customers?search=556677 (the first six digits) finds the number with or without its hyphen, since it is kept as it was sent. Compare the digits; a sole trader's number is masked there, so compare the name.
- A personnummer-shaped org_number on customer_type=individual is treated as the personnummer submitted in the wrong field: it is stored encrypted as personal_number, returned masked (********-1234), and org_number is left empty. Prefer passing it as personal_number. Next to a different personal_number in the same body it is a 400.
- An org_number shaped like a Swedish personnummer is accepted on customer_type=swedish_business: a sole trader (enskild firma) has no separate org number, so its owner's personnummer is the firm's identifier, and the list endpoint masks it. It is rejected for eu_business and non_eu_business, which cannot have one.
- personal_number is accepted only for customer_type=individual, stored encrypted, and returned in the masked form ********-1234.
- An individual has no org number: an org_number on customer_type=individual that is not a personnummer is a 400. Leave it empty, or use customer_type=swedish_business for a business.
- If default_payment_terms is omitted, it defaults to the company setting invoice_default_days, falling back to 30.
- VIES validation runs only on commit. Dry-run skips the external call and leaves vat_number_validated=false in the preview.
- services_supplied_abroad (ML 6 kap. 58-59 §§) is accepted only on customer_type=individual with a country outside the EU (Monaco counts as the EU; the Isle of Man, treated as the United Kingdom, does not); anything else is a 400. Set it only for services ML 6 kap. 59 § lists that are not used in Sweden: invoices to the customer then default service lines to 0 % without Swedish VAT (ruta 40), while a goods article line or a ROT/RUT line takes the domestic rate.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  name: string,
  customer_type: "individual" | "swedish_business" | "eu_business" | "non_eu_business",
  customer_number?: string | null,
  contact_person?: string | null,
  email?: string,
  phone?: string,
  invoice_email_cc_addresses?: string[] | null,
  invoice_email_bcc_addresses?: string[] | null,
  address_line1?: string,
  address_line2?: string,
  postal_code?: string,
  city?: string,
  address_state?: string,
  country?: string,
  org_number?: string,
  vat_number?: string,
  personal_number?: string | null,
  language?: "sv" | "en",
  default_payment_terms?: number,
  invoice_reference?: string | null,
  invoice_marking?: string | null,
  invoice_send_way?: "peppol" | "kivra" | "billo" | "email" | null,
  peppol_id?: string | null,
  services_supplied_abroad?: boolean,
  notes?: string
}
```

Example request:
```json
{
  "name": "Acme AB",
  "customer_type": "swedish_business",
  "email": "finance@acme.test",
  "org_number": "556677-8899",
  "default_payment_terms": 30
}
```

Response `200`:
```ts
{
  data: {
    id: string | null,
    handle?: string,
    name: string,
    customer_type: "individual" | "swedish_business" | "eu_business" | "non_eu_business",
    customer_number: string | null,
    contact_person: string | null,
    email: string | null,
    phone: string | null,
    invoice_email_cc_addresses: string[] | null,
    invoice_email_bcc_addresses: string[] | null,
    address_line1: string | null,
    address_line2: string | null,
    postal_code: string | null,
    city: string | null,
    address_state: string | null,
    country: string,
    org_number: string | null,
    vat_number: string | null,
    vat_number_validated: boolean,
    personal_number: string | null,
    language: "sv" | "en",
    default_payment_terms: number,
    invoice_reference: string | null,
    invoice_marking: string | null,
    invoice_send_way: "peppol" | "kivra" | "billo" | "email" | null,
    peppol_id: string | null,
    services_supplied_abroad: boolean,
    notes: string | null,
    party_id: string | null,
    archived_at: string | null,
    created_at: string | null,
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
    "id": "0e9c…",
    "name": "Acme AB",
    "customer_type": "swedish_business",
    "email": "finance@acme.test",
    "org_number": "556677-8899",
    "vat_number_validated": false,
    "default_payment_terms": 30,
    "archived_at": null,
    "created_at": "2026-05-12T16:00:00Z",
    "updated_at": "2026-05-12T16:00:00Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `GET /api/v1/companies/{companyId}/customers/{id}`

**Retrieve a single customer by id.**
`scope:customers:read · risk:low · idempotent`

Returns the full customer record. Pass ?expand=invoices to embed any open invoices (sent / partially_paid / overdue) for the customer in the same response; each carries the status the invoice endpoints report, so a sent invoice past its due_date with remaining_amount > 0 reads overdue. Pass ?expand=party to embed the party (motpart) behind the customer: legal name, org and VAT number, country, the SCB company-register summary and what the ledger has seen for it. Private individuals have no party.

**Use when:** You need the full customer record: address, payment terms, VAT validation status, contact details: before invoicing or syncing to another system.
**Do not use for:** Listing customers (use the list endpoint). Looking up arbitrary supplier or employee records (different resources).

**Pitfalls:**
- archived_at is non-null when the customer has been soft-deleted; the customer is still queryable by id but excluded from default lists.
- vat_number_validated reflects the last successful VIES check; it can become stale if the EU registry revokes a number.
- personal_number is always returned in the masked form ********-1234; the stored value is encrypted and never leaves the API.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `expand` | query | `string` | no | Comma-separated related records to embed: invoices, party. An unknown key returns 400 VALIDATION_ERROR. |

Response `200`:
```ts
{
  data: {
    id: string,
    handle?: string,
    name: string,
    customer_type: string,
    customer_number: string | null,
    contact_person: string | null,
    email: string | null,
    phone: string | null,
    invoice_email_cc_addresses: string[] | null,
    invoice_email_bcc_addresses: string[] | null,
    address_line1: string | null,
    address_line2: string | null,
    postal_code: string | null,
    city: string | null,
    address_state: string | null,
    country: string,
    org_number: string | null,
    vat_number: string | null,
    vat_number_validated: boolean,
    personal_number: string | null,
    language: "sv" | "en",
    default_payment_terms: number,
    invoice_reference: string | null,
    invoice_marking: string | null,
    invoice_send_way: "peppol" | "kivra" | "billo" | "email" | null,
    peppol_id: string | null,
    services_supplied_abroad: boolean,
    notes: string | null,
    party_id: string | null,
    archived_at: string | null,
    created_at: string,
    updated_at: string,
    invoices?: { id: string, invoice_number: string | null, invoice_date: string, due_date: string, status: string, currency: string | null, total: number | null, remaining_amount: number, amount_to_pay: number, ore_rounding_amount: number }[],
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
    "name": "Acme AB",
    "customer_type": "business",
    "email": "finance@acme.example",
    "org_number": "556677-8899",
    "vat_number": "SE556677889901",
    "vat_number_validated": true,
    "country": "SE",
    "default_payment_terms": 30,
    "archived_at": null,
    "created_at": "2025-04-12T08:30:00Z",
    "updated_at": "2026-04-30T11:22:09Z"
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `PATCH /api/v1/companies/{companyId}/customers/{id}`

**Partially update a customer.**
`scope:customers:write · risk:low · idempotent · dry-run · reversible`

Patches the customer with the supplied fields. All fields optional. Idempotent (mandatory Idempotency-Key). Dry-runnable: the dry run answers the would-be record with `changes` (each changed field, from and to). When vat_number changes on an eu_business customer, VIES re-validation runs on commit (best-effort).

**Use when:** You need to change a customer's contact details, payment terms, address, or VAT registration. Use dry-run first to confirm the merged record before committing.
**Do not use for:** Archiving a customer (use DELETE: sets archived_at). Replacing the entire record (no PUT verb is exposed; PATCH is partial).

**Pitfalls:**
- Idempotency-Key is mandatory; calls without it return 400.
- An empty body returns 400 VALIDATION_ERROR; an unknown id returns 404 CUSTOMER_NOT_FOUND.
- org_number is not unique. A number another customer already has is saved, with no warning, and both customers have it.
- VIES re-validation is best-effort and runs only on commit. A VIES timeout does not fail the update.
- personal_number: a plaintext value is stored encrypted (individual customers only); the masked form a read returned (********-1234) means "leave unchanged" and is never stored; null clears it. Changing customer_type away from individual clears any stored personal_number.
- An org_number shaped like a Swedish personnummer is accepted on customer_type=swedish_business: an enskild firma has no separate org number, so it is the firm's identifier, and the list endpoint masks it. It is rejected for eu_business and non_eu_business (400 CUSTOMER_ORG_NUMBER_IS_PERSONAL). On an individual it is the personnummer in the wrong field: it is stored encrypted as personal_number and org_number is cleared; next to a different personal_number in the same body it is 400 CUSTOMER_PERSONAL_NUMBER_CONFLICT.
- An individual has no org number: any other non-empty org_number on customer_type=individual, including one the row would keep through a type change, is 400 CUSTOMER_ORG_NUMBER_ON_INDIVIDUAL. Send org_number "" with the type change to clear it.
- services_supplied_abroad: true on a row that will not be an individual with a country outside the EU is 400 CUSTOMER_SERVICES_ABROAD_NOT_ALLOWED. A change of customer_type or country that takes a customer holding it out of that case clears it (false), as a type change clears the personnummer.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  name?: string,
  customer_type?: "individual" | "swedish_business" | "eu_business" | "non_eu_business",
  customer_number?: string | null,
  contact_person?: string | null,
  email?: string | null,
  phone?: string,
  invoice_email_cc_addresses?: string[] | null,
  invoice_email_bcc_addresses?: string[] | null,
  address_line1?: string,
  address_line2?: string,
  postal_code?: string,
  city?: string,
  address_state?: string,
  country?: string,
  org_number?: string,
  vat_number?: string,
  personal_number?: string | null,
  language?: "sv" | "en",
  default_payment_terms?: number,
  invoice_reference?: string | null,
  invoice_marking?: string | null,
  invoice_send_way?: "peppol" | "kivra" | "billo" | "email" | null,
  peppol_id?: string | null,
  services_supplied_abroad?: boolean,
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
    customer_type: string,
    customer_number: string | null,
    contact_person: string | null,
    email: string | null,
    phone: string | null,
    invoice_email_cc_addresses: string[] | null,
    invoice_email_bcc_addresses: string[] | null,
    address_line1: string | null,
    address_line2: string | null,
    postal_code: string | null,
    city: string | null,
    address_state: string | null,
    country: string,
    org_number: string | null,
    vat_number: string | null,
    vat_number_validated: boolean,
    personal_number: string | null,
    language: "sv" | "en",
    default_payment_terms: number,
    invoice_reference: string | null,
    invoice_marking: string | null,
    invoice_send_way: "peppol" | "kivra" | "billo" | "email" | null,
    peppol_id: string | null,
    services_supplied_abroad: boolean,
    notes: string | null,
    party_id: string | null,
    archived_at: string | null,
    created_at: string,
    updated_at: string,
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
    "id": "0e9c…",
    "name": "Acme AB",
    "default_payment_terms": 14,
    "notes": "New payment terms agreed 2026-05-12."
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `DELETE /api/v1/companies/{companyId}/customers/{id}`

**Archive a customer (soft-delete).**
`scope:customers:write · risk:medium · idempotent · dry-run · reversible`

Sets archived_at on the customer; the record is preserved (invoices and audit history remain intact) but excluded from default list responses. To un-archive, PATCH archived_at back to null. Idempotent: archiving an already-archived customer is a no-op. Dry-runnable.

**Use when:** You want to remove a customer from active rosters without losing their history. Idempotent: re-archiving is safe.
**Do not use for:** Permanently deleting a customer with all history: the public API does not expose hard-delete. GDPR erasure requests go through a dedicated workflow.

**Pitfalls:**
- Idempotency-Key is mandatory.
- A customer who still owes on an invoice (sent / partially_paid / overdue with an amount remaining) cannot be archived: returns 409 CUSTOMER_HAS_INVOICES. Credit notes and fully credited invoices do not count. Issue a kreditfaktura first if you need to close the relationship cleanly. This protects ML 17 kap 24§: the customer record is the canonical source of buyer name/address for invoice reissuance.
- A customer still billed on its own cannot be archived either: an active recurring invoice schedule returns 409 CUSTOMER_HAS_ACTIVE_RECURRING_INVOICES (pause it first), an active autogiro mandate 409 CUSTOMER_HAS_ACTIVE_AUTOGIRO_MANDATE (cancel it first).
- 204 No Content is returned on success: there is no response body to parse.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `id` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `204`.

---

### `POST /api/v1/companies/{companyId}/customers/bulk-create`

**Create up to 50 customers in one call (partial-success).**
`scope:customers:write · risk:low · idempotent · dry-run · reversible`

Bulk-create endpoint mirroring /invoices/bulk-create. Each customer is validated and inserted independently: per-item failures do not roll back items that succeeded. Returns a results array plus a summary. Idempotent over the whole batch. Dry-runnable.

**Use when:** You're importing a roster of customers from another CRM, or seeding a fresh company with its existing client list. Use dry-run first to validate the batch.
**Do not use for:** Updating existing customers: PATCH /customers/{id} once per customer. Bulk uploads of > 50 customers: split into pages of 50. Transactional all-or-nothing imports: passing all_or_nothing: true returns 501 NOT_IMPLEMENTED.

**Pitfalls:**
- Idempotency-Key is mandatory and covers the WHOLE batch. A retried bulk-create returns the cached full response: it does not retry only the failed items.
- Passing all_or_nothing: true returns 501 NOT_IMPLEMENTED. Today only partial-success batches exist; omit the flag or pass false.
- org_number is not unique. An item whose number another customer, or another item in the batch, already has is still created, with no warning. To find the ones that exist, see POST /customers.
- VIES validation for eu_business customers is best-effort per item; a VIES timeout leaves vat_number_validated=false but does NOT fail the item.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{
  customers: { name: string, customer_type: "individual" | "swedish_business" | "eu_business" | "non_eu_business", customer_number?: string | null, contact_person?: string | null, email?: string, phone?: string, invoice_email_cc_addresses?: string[] | null, invoice_email_bcc_addresses?: string[] | null, address_line1?: string, address_line2?: string, postal_code?: string, city?: string, address_state?: string, country?: string, org_number?: string, vat_number?: string, personal_number?: string | null, language?: "sv" | "en", default_payment_terms?: number, invoice_reference?: string | null, invoice_marking?: string | null, invoice_send_way?: "peppol" | "kivra" | "billo" | "email" | null, peppol_id?: string | null, services_supplied_abroad?: boolean, notes?: string }[],
  all_or_nothing?: boolean
}
```

Example request:
```json
{
  "customers": [
    {
      "name": "Acme AB",
      "customer_type": "swedish_business",
      "org_number": "556677-8899"
    },
    {
      "name": "Foo OY",
      "customer_type": "eu_business",
      "vat_number": "FI12345678"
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
          "name": "Acme AB"
        }
      },
      {
        "ok": true,
        "request_index": 1,
        "data": {
          "id": "4d2a…",
          "name": "Foo OY"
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

---

### `POST /api/v1/companies/{companyId}/customers/merge`

**Merge duplicate customers into one.**
`scope:customers:write · risk:medium · idempotent · dry-run · reversible`

Moves every invoice (quotes, proformas and credit notes included), sales order, recurring invoice, deadline and import source mapping of the merged customers to the survivor in one transaction, then archives the merged customers (kept, never deleted: issued invoices named them). Nothing on the survivor changes and no verifikat is touched. Refuses customers that state different org numbers, VAT numbers or personal numbers. The dry run answers the same counts and writes nothing. Requires Idempotency-Key.

**Use when:** One buyer has two or more customer cards, e.g. a card created by hand before an import from Fortnox or Visma, and its invoice history is split between them. Dry-run first and check the counts.
**Do not use for:** Two different buyers that share an org number (departments of one authority): those are separate customers. Merging counterparties (Motparter), which have their own merge in the dashboard. Correcting a customer's details (PATCH the customer).

**Pitfalls:**
- Idempotency-Key is mandatory.
- The survivor must be an active customer; a merged customer may already be archived.
- Issued invoices show the survivor's name and address from now on: pick the card whose details are right, or correct it first.
- Archived merged customers stay in the register for the retention period and cannot be hard-deleted.
- Undo is in the dashboard for 30 days (the toast after the merge).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |
| `stage` | query | `string` | no | true stages the write for approval instead of committing it: 202 with the pending operation to approve via POST /pending-operations/{id}/approve. Absent or false commits; other values are 400. A `reason` in the body (why you propose it, at most 500 characters) is shown to the approver as agent_reason and kept with the decision. |

Request body:
```ts
{ survivor_customer_id: string, merged_customer_ids: string[] }
```

Example request:
```json
{
  "survivor_customer_id": "7c1e…",
  "merged_customer_ids": [
    "9a42…"
  ]
}
```

Response `200`:
```ts
{
  data: {
    survivor: { customer_id: string, name: string, customer_number: string | null },
    merged: { customer_id: string, name: string, customer_number: string | null, merge_id: string | null, was_archived: boolean, invoices: number, sales_orders: number, recurring_invoice_schedules: number, deadlines: number, source_records: number }[],
    totals: { invoices: number, sales_orders: number, recurring_invoice_schedules: number, deadlines: number }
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
    "survivor": {
      "customer_id": "7c1e…",
      "name": "Exempel AB",
      "customer_number": "120"
    },
    "merged": [
      {
        "customer_id": "9a42…",
        "name": "Exempel AB",
        "customer_number": "120",
        "merge_id": "3f0d…",
        "was_archived": false,
        "invoices": 1,
        "sales_orders": 0,
        "recurring_invoice_schedules": 0,
        "deadlines": 0,
        "source_records": 0
      }
    ],
    "totals": {
      "invoices": 1,
      "sales_orders": 0,
      "recurring_invoice_schedules": 0,
      "deadlines": 0
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```

---

### `POST /api/v1/companies/{companyId}/customers/merges/{mergeId}/undo`

**Undo a customer merge.**
`scope:customers:write · risk:medium · idempotent · dry-run · reversible`

Within 30 days of a merge: moves the invoices, sales orders, recurring invoices, deadlines and import source mappings the merge moved back to the merged customer, where they still point at the survivor, and restores the merged customer's archived state. Rows written to the survivor after the merge stay. The dry run checks the merge exists and can be undone. Requires Idempotency-Key.

**Use when:** A merge joined two customers that are not the same buyer.
**Do not use for:** Splitting rows that were on the survivor before the merge: only what the merge moved comes back.

**Pitfalls:**
- merge_id is merged[].merge_id from the merge's answer.
- Refused with CUSTOMER_MERGE_UNDO_BLOCKED while the survivor has since been merged into another customer: undo that merge first.
- After 30 days: CUSTOMER_MERGE_UNDO_EXPIRED.

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `mergeId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Response `200`:
```ts
{
  data: {
    merge_id: string,
    survivor_customer_id: string,
    restored_customer_id: string,
    restored: { invoices: number, sales_orders: number, recurring_invoice_schedules: number, deadlines: number, source_records: number }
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
    "merge_id": "3f0d…",
    "survivor_customer_id": "7c1e…",
    "restored_customer_id": "9a42…",
    "restored": {
      "invoices": 1,
      "sales_orders": 0,
      "recurring_invoice_schedules": 0,
      "deadlines": 0,
      "source_records": 0
    }
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```
