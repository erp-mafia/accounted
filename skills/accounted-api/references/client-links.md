<!-- GENERATED FILE, do not edit. Source: lib/api/v1 registry + scripts/api-skill/overlays. Regenerate with `npm run apiskill:generate`. -->

# Client links endpoints

An accounting firm's link to a client company's representative, as Skicka länk on Klienter: one link where the person, without an Accounted account, identifies with BankID, answers the firm's question about politically exposed positions and connects the bank, Skatteverket and Kivra. For the firm's own portal or system; the email cannot be taken back.

Conventions (auth, envelope, pagination, dry-run, idempotency, standard errors)
are in SKILL.md and are not repeated per endpoint.

### `POST /api/v1/companies/{companyId}/client-links`

**Send the client company's representative one link that connects the company without an Accounted account.**
`scope:companies:write · risk:medium · idempotent · dry-run`

Makes a link, valid 30 days, to /anslut/<token> for the client company in the path and mails it to email, as Skicka länk on Klienter does. The person identifies once with BankID, answers the firm's question about politically exposed positions, and connects the bank, appoints the app as ombud at Skatteverket and activates Kivra, each signed with BankID at the bank, Skatteverket and Kivra. steps says what the link asks for; left out, every step the company still needs. A newer link to the company ends the earlier ones. Reminders follow 3 and 7 days after sending, and the sender gets an email when everything is done. The URL is answered for the firm to pass on when the mail did not go out. Dry-runnable: the dry run answers the steps a link would ask for and makes none.

**Use when:** A firm's own portal or system onboards a client and wants the client's representative to connect the company in one go.
**Do not use for:** Connecting the bank alone for a company you are an admin of (POST /bank-feed/invites gives a bank link without the rest), or a company that is not a client of your firm (FORBIDDEN).

**Pitfalls:**
- The company in the path is the client: the key's user must be in the firm's team the client belongs to and may not only read it (FORBIDDEN otherwise).
- bank and kivra are asked for only when the key's user is an owner or admin of the client company; otherwise they are left out of the link, chosen or not.
- A step that cannot be offered for the company here (the bank feed not switched on, an enskild firma for Kivra) is left out. Nothing left: 409 CLIENT_LINK_NOTHING_TO_ASK.
- The URL carries the credential: hand it to the client's representative only. Like every write's answer, it is kept with the Idempotency-Key for 24 hours so a retry gets the same link.
- At most 10 links per client company in 24 hours, from every door together (429 RATE_LIMITED).

| Parameter | In | Type | Required | Notes |
|---|---|---|---|---|
| `companyId` | path | `string` | yes |  |
| `dry_run` | query | `string` | no | true (any case) previews the write without committing it, like the X-Dry-Run: true header. Any other value commits. |

Request body:
```ts
{ email: string, steps?: ("kyc" | "bank" | "skatteverket" | "kivra")[], note?: string | null }
```

Example request:
```json
{
  "email": "anna@exempel.se",
  "steps": [
    "kyc",
    "bank",
    "skatteverket",
    "kivra"
  ]
}
```

Response `200`:
```ts
{
  data: {
    url: string | null,
    expires_at: string | null,
    email_sent: boolean,
    steps: ("kyc" | "bank" | "skatteverket" | "kivra")[]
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
    "url": "https://app.accounted.se/anslut/…",
    "expires_at": "2027-01-15T10:00:00Z",
    "email_sent": true,
    "steps": [
      "kyc",
      "bank",
      "skatteverket",
      "kivra"
    ]
  },
  "meta": {
    "request_id": "req_…",
    "api_version": "2026-05-12"
  }
}
```
