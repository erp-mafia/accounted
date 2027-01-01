# Northmill payment engine development

This is fork-only development. The statement browser's upstream PR is on hold;
this work does not change that policy or activate payments on production.

## Available now

- `northmill-payments.mjs`: immutable giro, own-account and external-account instructions, approval fingerprints,
  durable exclusive create/sign claims, native request verification and BankID
  result interpretation. Its four GraphQL documents were compared with Northmill's
  public `index-CE_8DGZ1.js` on 2026-12-09. Matching ignores GraphQL whitespace and
  optional commas and Apollo's __typename fields. The URL check accepts Northmill's
  single matching `opname` parameter. The private payment connector invokes it through an approved Accounted order.
- `northmill-payment-form.mjs`: a native form driver for giro, internal Northmill
  transfers and domestic bank transfers. It requires an attached transport gate,
  an exact source bank ID and explicit review approval before clicking the bank's
  sign button. Native destination IDs and both mappings are bound into an own
  transfer's approval. It is not connected to the public inspection routes.
- `/northmill-transfers` and `/api/payments/northmill/transfers/preview`: authenticated
  review of own-account and external transfers. Own transfers include mapped
  accounts at other banks. Both own accounts must belong to this company and map
  to distinct active ledger accounts; source must be a fetched Northmill account.
  The backend revalidation helper rejects changed mappings or routing. Connected
  bank accounts' printable payee fields are used only when their canonical routing
  exactly agrees with the physical bank-reported BBAN. Missing routing is refused.
  A reviewed transfer can now be saved as an `account_transfer` draft in the shared
  `payment_orders` lifecycle through POST `/api/payments/northmill/transfers/prepare`.
  The server resolves the plan again; the database locks mapping revisions and active
  chart accounts. Idempotent replays return the original order; another key for an
  identical open transfer is refused. The frozen review is shown when approving in
  Payments. Approval requires its exact digest and checks mappings again. Native
  transfers keep the reviewed date rather than applying Open Payments' date rules.
  Saving or approving a local draft does not contact a bank. The self-hosted native
  initiation adapter is enabled only for exact company IDs in
  `NORTHMILL_PAYMENT_COMPANY_IDS`. Own movements are excluded from company forecast
  outflows. Settlement requires both official bank rows, already linked to the
  same posted transfer voucher with the exact frozen ledger mappings and amounts.
  The settlement operation links evidence; it does not write journal entries.
- `northmill-payment-inspection.mjs`: a separate inspection connector. It uses
  the existing BankID login, verifies the company and selected account through
  the bank's statement export, then opens the native payment form. Payment
  mutations on the bank's BFF are blocked. Its only user actions are read
  navigation before inspection and the login's same-device BankID handoff.
- `/northmill-payment-test`: an authenticated Accounted page for that inspection.
  Its start route resolves the company and account on the server, requires write
  permission and the canonical Origin, and refuses savings accounts. Existing
  session ownership, private Unix transport and ten-minute expiry apply. A payment
  for another order of the same company continues in the owner's open payment
  login, under a new session id and after the account is verified again. It is
  refused while the open payment is being created or signed.

The inspection does not import the statement, change invoices, book entries,
create a bank payment or start payment signing. It optionally writes a DOM outline
(element/test IDs, types, labels and placeholders, without values, API responses
or credentials) to the existing private `BANK_FETCH_DEBUG_DIR` on development.

Verified with the second live login on 2026-12-09: statement/company/account
verification, opening the authenticated payment page and choosing Bankgiro/Plusgiro.
The saved DOM outline confirms giro number, amount, payment date, OCR/message,
note and Save/Sign controls. No values were filled and no payment was created or signed.

## Payment lifecycle requirements

The caller supplies the instruction from an approved Accounted order. It must
verify the bank company/account binding and show the bank-resolved recipient to
the person before calling `approve(digest)`. This internal method is not itself
an authentication or permission check.

`PaymentClaims` requires an existing private persistent root directory, exclusive
file creation and fsync. Every create/sign attempt is claimed before forwarding.
A duplicate, a restart, a failed response or a changed amount for the same order
never creates permission to send again. Claims contain only an instruction hash,
operation and time. BankID tokens remain in memory. An unclear outcome requires
bank inspection and reconciliation; there is deliberately no reset/delete API.

Native signature `Completed` plus batch `Processed` maps to **accepted**. It is
not proof that money left the account. Scheduled payments must remain open until
the bank transaction is matched through Accounted's existing settlement path.
Partial or unclear processing requires review. A failed signature takes priority.

## Native signing and recovery

The signer opens a separate BankID login from the shared Payments dialog.
The worker verifies the company and source through a statement export, resolves
native account IDs through the bank's own account list and observes the payment
page's default-account context. A giro recipient must pass the native number/OCR
lookup. The signer reviews the resolved recipient and explicitly starts the
payment. The worker creates exactly one frozen instruction, then signs exactly
that native transaction. The bank's PNG QR and same-device token stay in memory.

Private order bindings are company-scoped and signer-owned. A private persistent
`NORTHMILL_PAYMENT_CLAIMS_DIR` (mode 0700, writable by the worker) holds exclusive
create/sign/cancel claims and an atomic journal of financial instruction, native
request IDs and status. It never contains authentication or BankID tokens.
After a lost response or restart, read-only status recovery checks the exact
native transaction; it never creates another instruction or starts a duplicate
signature. A missing signing secret may require manual bank review. There is no
claim reset endpoint. Cancellation is confirmed only by an affirmative bank
response, with no automatic retry after ambiguity.

Supplier invoice preparation supports native Northmill business-account sources;
savings withdrawals use mapped own-account transfers. Source revisions and active
ledger mappings are checked at preparation, approval and signing. Salaries and
foreign currency remain outside this feature.

## Live verification still required

The authenticated giro form and login/account binding were observed on
2026-12-09. Native create/sign/status/cancellation documents were obtained from
the bank's public application and tested with fixtures. The full payment
connector, savings payment-page context, bank-provided signing challenge and
cancellation confirmation still need a user-driven authenticated bank test.
Public code and fixture tests do not establish that the bank accepts an actual
instruction. No automated test makes a real payment. The existing statement
connector stays read-only.

## Checks

```sh
node --test --test-isolation=none services/northmill-browser/*.test.mjs
npx vitest run src/app/api/import/northmill-payment-inspection src/app/api/import/northmill src/lib/bank-browser
npx vitest run src/lib/payments/northmill src/app/api/payments/northmill/transfers/preview
```

The Chromium inspection fixture intercepts all native payment traffic. It verifies
that entering a form cannot forward a signing mutation. No real bank payment is
used by the tests.

## Savings withdrawals

A savings source uses the bank's separate `/portal/savings/withdraw` product.
Its exact read and `BankAccounts_private_postTransaction` documents and native
request shape come from the public application bundle. After statement/company
verification, the connector observes the native savings screen for that exact
account ID. The selected destination must be a mapped own account whose entire
clearing/account number matches the bank-registered withdrawal account.

This product submits an immediate withdrawal after bank login. It does not
start another transaction BankID challenge. The review shows both mappings,
amount and date; the final button says Submit withdrawal and explains the bank's
behavior. Future dates and arbitrary external recipients are refused for a
savings source. The bank's registered recipient and available SEK balance are
read again immediately before the single write. A complete matching native
receipt is accepted, never executed. A missing/mismatched receipt remains held;
no automatic resend or unverified cancellation is allowed. A confirmed savings
withdrawal has no cancellation endpoint in the observed product.

## Explicit attempts after cancellation

The shared provider-cancelled event counter supplies the attempt number to both
the bank-session review and payment creation. First-attempt private filenames and
hashes stay compatible. A later attempt has a separate approval digest, request
ID, journal and claims. Before permitting a later create, the worker requires the
previous attempt's durable confirmed-cancelled journal. An unclear previous
attempt never opens another write. The app closes an owned cancelled session
before opening the next reviewed attempt; it never resets claim files.

Savings and the full authenticated bank execution remain user-test items. The
synthetic Chromium fixture verifies savings readiness and refusal of page-driven
mutations without contacting a real bank.

## Payment sync

Payments has one Sync payments button. It opens a login (or continues in the
user's open one) and reads the bank's own payment list, Pending, Scheduled and
Failed, per business account. The document is Northmill's published
`B2b_businessAccount_paymentInfoData`. Nothing is written at the bank, except the
cancel described below.

- A payment sent from here that the bank calls Canceled, or that is neither
  listed nor found before its execution day, is cancelled here too. From its day
  on it may have been paid, so it is only reported as missing. A list that cannot
  be read in full changes nothing.
- A payment made at the bank becomes a `bank_payment` order, or a
  `supplier_invoice` order when it is scheduled and pays exactly one unpaid
  invoice in full (same giro, OCR or number, and amount). It cannot be signed
  here; a change at the bank replaces it.
- Cancelling a payment made at the bank is a sync with `cancel`: after the list is
  read, the worker deletes that one request if it is still Pending or Scheduled with
  the amount and day the person saw. Only an explicit `true` from the bank counts.
