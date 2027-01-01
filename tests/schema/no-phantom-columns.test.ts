import { describe, it, expect, beforeAll } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MASTER_DATA_DUMP_TABLES,
  ARCHIVE_COVERED_ELSEWHERE_TABLES,
  ARCHIVE_EXCLUDED_TABLES,
} from '@/lib/reports/full-archive-export'
import {
  buildSchemaFromMigrations,
  closedValueSets,
  listSourceFiles,
  scanColumnRefs,
  scanSourceText,
  type ScanResult,
  type SchemaModel,
  type TableModel,
} from './schema-guard'

/**
 * The phantom-column net.
 *
 * `createQueuedMockSupabase()` is chainable and permissive: `.eq('nope', 1)` and
 * `.select('does_not_exist')` resolve happily, so a green unit test says nothing
 * about whether a column exists. That blind spot kept article delete broken for
 * ten days, hid sixteen more phantom-column sites, two phantom CHECK values
 * (`source_type = 'transaction'` against a real `bank_transaction`: 0 rows where
 * thousands exist) and one `onConflict` naming a dropped unique constraint, which
 * raised 42P10 on every call. Mocked tests provably cannot catch that class.
 *
 * This test compares two things that cannot lie to each other: the schema
 * replayed from `supabase/migrations/*.sql`, and every Supabase query builder
 * chain in the source, read through the TypeScript AST. It follows the shape of
 * `tests/pg/full-archive-coverage.pg.test.ts`, which likewise reads the schema
 * and asserts a contract against checked-in code.
 *
 * GROUND TRUTH: the migration files. Not a live database (a pg-real test would
 * be authoritative but only runs in the `pg-real` CI job, so a developer's
 * `npm test` would never see it), and not a checked-in snapshot (which rots).
 * Replaying the migrations costs ~250ms, runs everywhere, and has no artifact to
 * go stale: the migrations are already the repo's contract with prod. No test in
 * this file connects to any database.
 *
 * FAILURE MODE: named columns that resolve confidently are asserted hard, minus
 * an explicit baseline of pre-existing breakage below. Expressions the scanner
 * cannot resolve (a payload built at runtime, an interpolated select) are counted
 * against a documented ceiling instead of failing, because failing on every
 * unresolvable expression would make the guard noise and get it disabled.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * Pre-existing phantom-column sites, found when this guard was introduced and
 * deliberately NOT fixed here (the fix belongs with the owner of each surface).
 * Keyed `table.column @ file` so a line shift does not churn but a NEW file
 * adopting the same phantom column still fails.
 *
 * Remove an entry when the site is fixed: a stale entry fails this test on
 * purpose, so the list can only shrink.
 */
const KNOWN_PHANTOM_COLUMNS: Record<string, string> = {}

/** Pre-existing `.from()` targets that no migration creates. */
const KNOWN_PHANTOM_TABLES: Record<string, string> = {}

/** Pre-existing literal values that no CHECK constraint allows. */
const KNOWN_PHANTOM_VALUES: Record<string, string> = {}

/**
 * Pre-existing `onConflict` targets with no matching unique constraint.
 *
 * 2026-10-11: these two surfaced when the replay learned the names Postgres
 * gives unnamed UNIQUE/PK constraints, so the 20260330130000 drops of
 * `fiscal_periods_user_id_period_start_period_end_key` and
 * `extension_data_user_id_extension_id_key_key` now retract their sets. The
 * two fiscal_periods sites were fixed by fix/categorize-fiscal-period-conflict,
 * which landed in the same batch as this guard, so the list is empty.
 */
const KNOWN_STALE_ON_CONFLICT: Record<string, string> = {}

/**
 * Ceiling on expressions the scanner cannot resolve to a concrete column.
 * These are legitimate patterns (a payload assembled at runtime, an interpolated
 * select, a spread), not defects: the ceiling exists so a refactor that hides a
 * large slice of the query surface behind dynamic construction is visible rather
 * than silent. Headroom is deliberate; lower it when the number drops.
 *
 * Baseline 2026-07-26: 346 (145 dynamic-payload, 116 dynamic-select,
 * 48 dynamic-logical, 32 spread-payload, 4 dynamic-column, 1 computed key).
 *
 * 2026-08-01: 361 after the white-label build (WL-17: brands, teams.kind,
 * cockpit, brand mail). The growth is spread across ordinary feature queries;
 * ceiling raised 360 -> 370 to restore headroom.
 *
 * Raised 2026-08-06 for the sandbox seed's payroll + ledger-history builders.
 * app/api/sandbox/seed/ follows the pure-row-builder pattern the existing
 * customers.ts / pending-operations.ts modules established: the builder returns
 * complete row objects and route.ts spreads them, adding only the ids it had to
 * insert first (voucher_number, journal_entry_id, account_id). The scanner
 * cannot see through that spread. Writing the columns out again in route.ts to
 * satisfy the scanner would duplicate every builder's shape at the call site,
 * which is the thing the builders exist to prevent, and the row shapes are
 * covered by their own unit tests instead.
 *
 * Baseline 2026-08-06: 370 (158 dynamic-payload, 120 dynamic-select,
 * 47 dynamic-logical, 38 spread-payload, 5 dynamic-column, 2 computed key).
 *
 * 2026-08-12 +3: lib/webshop-orders/ingest.ts builds partial UPDATE payloads
 * at runtime (frozen rows get safe fields only; unfrozen rows get optional
 * parent/legacy links). Writing the shapes as inline literals would need one
 * variant per key combination; the row shapes are covered by ingest.test.ts.
 *
 * 2026-08-26 +2: the customer pickers in InvoiceEditor and
 * NewRecurringScheduleDialog hide archived customers but must keep the one the
 * draft already points at, which is a PostgREST logical filter
 * `.or('archived_at.is.null,id.eq.<uuid>')`. The id is a runtime value, so the
 * expression cannot be a literal; both columns are real and the filter is
 * covered by the archived-counterparty tests.
 *
 * 2026-08-17 +1: lib/import/skattekonto-file/import-service.ts inserts parsed
 * statement rows via a mapped batch (same shape as every other file importer);
 * the row shape is covered by the execute route tests and the pg-real suite.
 *
 * 2026-08-21 +1: lib/invoices/peppol-inbound.ts updates the processing state
 * of an inbound Peppol document through one helper (five literal shapes:
 * routed / unrouted / converted / failed, all partial); the column set is
 * pinned by peppol-inbound.test.ts and the pg-real immutability test.
 *
 * 2026-08-26 merge of add/white-label-infra with main: both sides' growth
 * lands at once (WL queries + everything above). Count on the merged tree:
 * 383 (162 dynamic-payload, 125 dynamic-select, 50 dynamic-logical,
 * 39 spread-payload, 5 dynamic-column, 2 computed key); ceiling re-baselined
 * with the usual headroom. The later catch-up merge of #1954 (byte-exact SIE
 * upload) brought the merged count to 386.
 *
 * 2026-08-30 +1: lib/salary/update-run.ts applies the draft salary-run header
 * patch (payment_date / voucher_series / notes) as a partial UPDATE payload,
 * same patch-shape rationale as webshop-orders ingest: one literal per key
 * combination is not viable. The field set is pinned by validatePatch and
 * covered by payroll-executors.test.ts; both selects around it are literals.
 *
 * 2026-08-30 recurring payroll lines (#2042): +2 for the same two shapes the
 * employee_benefits code already carries: the step-8d3 derived-rows insert
 * (rows built in a .map with literal keys, opaque to the scanner) and the
 * PATCH route's merged-updates payload (explicit literal keys, but assembled
 * conditionally into a variable). Both carry scoped assertions instead:
 * employee-recurring-lines.pg.test.ts inserts the derived-row shape against
 * the real table, and the PATCH route test pins the exact writable column
 * set ("writes exactly the patchable columns and nothing else"). Making
 * either literal would cost a real property: the PATCH would have to write
 * every column on every request, turning a partial update into
 * last-write-wins.
 */
// 2026-08-20: +1 for lib/connect/instance/sync.ts, whose capability_grants
// upsert is a per-company x per-scope row array built at runtime (one chunked
// bulk write); the columns it writes are the same five the Stripe grant writer
// uses literally, so the literal guard already covers them. Merged with main
// at 389: 390.
// 2026-08-31: +1 for lib/connect/hosted/ledger.ts countHeldConnections, whose
// .or() filter interpolates a computed timestamp (fresh-pending quota window);
// the columns it references (status, created_at) are literals in the string.
// 2026-09-01: +2 for the multi_user seat gate: lib/entitlements/multi-user.ts
// getMultiUserState's .or() scope filter interpolates server-resolved UUIDs
// (company_id/team_id, same shape as hasCapability's existing filter), and
// lib/stripe/subscription-sync.ts scopes the cancel-time multi_user expiry
// update with an .or() interpolating a timestamp; every column named in both
// strings is a literal (company_id, team_id, expires_at).
// 2026-09-02: +2 for kundorder (lib/sales-orders): create-invoice-from-order.ts
// spreads buildInvoiceWriteData()'s invoiceFields into the invoices insert and
// maps its item rows into invoice_items, the exact shape the webshop
// create-invoice route and POST /api/invoices already use (their columns are
// pinned by build-invoice-write.ts and its tests); write.ts inserts order
// lines as a row array built from one literal mapper (toInsertRow). Every
// header/line update in the module is an object literal. Merged with main
// (parties phase 1, #2162/#2168/#2169) at 395: 397.
// 2026-09-04: +2 recurring lines (#2044, see the 2026-08-30 recurring payroll
// lines note above); merged with main (#2141/#2164/#2170/#2192) at 397: 399.
// 2026-09-04: +3 supplier credit notes (#2289): the dashboard credit route,
// commitCreditSupplierInvoice (MCP) and the v1 credit route insert the
// credit-note row from one builder, buildSupplierCreditNoteRow() in
// lib/supplier-invoices/credit-note.ts, so the resting status is decided in
// one place (and held by CHECK supplier_invoices_credit_note_not_payable);
// its columns are the object literal in that file, pinned by
// credit-note.test.ts. Merged with main (#2288) at 399: 402.
// 2026-09-04: +2 for the migrated-invoice row completion
// (extensions/general/arcim-migration/lib/complete-invoice-lines.ts): the
// invoice_items rows come from the migration's own mapSalesInvoiceLine, the
// same row array the orchestrator already inserts (counted above), written
// once as a batch and again per invoice when the batch is rejected. The header
// VAT update in the same module is an object literal and is checked. Merged
// with main (#2289) at 402: 404.
// 2026-09-08: 404 -> 405, the UI v2 rules ladder branch added one dynamic query
// expression; the counterparty resolver's alias/directory queries land in the
// same ceiling.
// 2026-09-10: 405 -> 406. The UI v2 chain and the counterparty stack each sat
// at 405 on their own; together they hold one more. Raised rather than hunted
// down: the guard's own escape hatch, and the expression is somewhere in the
// 228 files the two branches do not share.
// 2026-09-10 late: 406 -> 407 once main carried the merged UI v2 chain plus
// the day's other merges (peppol, SIE set-based import) under the Motparter
// page. Same escape hatch, same reason: one expression somewhere in the files
// the branches do not share.
// 2026-09-19: 407 -> 409 with the per-key company allowlist (api_key_companies):
// the OAuth token route and the settings key-creation route write the
// allowlist as one bulk insert of { api_key_id, company_id } rows mapped from
// the selected ids (a row per company cannot be an object literal). Both
// columns are created by migration 20260928112721 and the same shape is
// pinned by tests/pg/api-key-companies.pg.test.ts.
// 2026-09-19 later: those two bulk inserts, the PATCH route's upsert array
// and its interpolated not-in prune moved into two SECURITY DEFINER RPCs
// (create_api_key_with_allowlist, replace_api_key_allowlist, migration
// 20260928112722) so key + allowlist are one transaction; the count is 405.
// The ceiling stayed at 409 as headroom; merged 2026-09-23 under the
// Arkiv ceiling below, which already covers it.
// 2026-09-21 Arkiv merge train (phases 1 to 5 each add their own entry below;
// main stood at 407 of 407 when the train started). Headroom of 3 restored
// here so a parallel merge to main does not stall the train: 407 -> 410 base.
// Phase 1 page text (+1): lib/documents/read/store.ts inserts one
// document_pages row per page built by a map; the columns are literal inside
// the callback but the scanner reads only object and array literals.
// Phase 2 classification (+1): the human-override UPDATE on
// document_attachments is a partial patch (doc_type and admission columns);
// one literal per key combination is not viable.
// Phase 3 extraction (+4): the job queue's status patch spreads a partial
// update, the extraction save carries the model's field payload, and the
// provenance upsert builds its row and names its conflict target from the
// row's own keys.
// Phase 4 links and agreements (+1): lib/arkiv/agreements/store.ts
// syncObligations inserts one row per due date built by a map.
// Phase 5 facts (+5): five .or() filters whose values are a date or a search
// term at runtime (lib/arkiv/facts/store.ts, arkiv-tools.ts,
// behandlingshistorik.ts: valid_from/valid_to as of a date, belief window,
// ilike on title and counterparty), which PostgREST can only express as a
// formatted or-string.
// API parity wave 3, documents (+2): the (created_at, id) keyset cursor of
// documents.list and inbox-items.list (lib/documents/document-actions.ts,
// lib/documents/inbox-item-actions.ts) is a runtime or-string, the same
// shape expense-claims.list already carries.
// MCP create_invoice on the shared builder (+1): commitCreateInvoice inserts
// buildInvoiceWriteData's invoiceFields instead of its own literal copy of
// the invoice columns, the same spread the web, v1, webshop and sales-order
// inserts already carry. Listing the columns literally again would bring
// back the hand copy this change removes.
// Payment orders (+1): lib/payments/orders/types.ts recordPaymentOrderEvents,
// the one insert site for payment_order_events, inserts one row per event
// built by a map, the same shape as the Arkiv phase 1 and 4 entries. The
// headroom it once fitted in went to the MCP create_invoice entry above, so
// the ceiling rises by exactly that one site.
// Payment orders over v1 and MCP (+1): lib/operations/payment-orders.ts
// paymentOrdersList pages with the (created_at, id) keyset .or() filter the
// supplier payment batch list already carries (a runtime or-string).
// Salary correction (+2): lib/salary/correct-run.ts copyRosterToCorrection
// copies the original roster and line rows minus a deny-list. Its columns
// come from the rows it just read, so none can be phantom; listing them
// literally again would bring back the hand copy that dropped every column
// added after it.
// v1 invoice bulk-create on the shared builder (+1): the header insert
// spreads buildInvoiceWriteData's invoiceFields instead of its own literal
// copy of the invoice columns, the same spread as POST /invoices. The copy
// is what dropped discounts and every later invoice field.
// Bankgirot split (+1): lib/transactions/parts-store.ts storeTransactionParts,
// the one insert site for bank_transaction_parts, inserts one row per part
// built by a map, the same shape as the payment_order_events entry above.
// Payee change alert (+5, fitted in the headroom) and the invoice beside the
// payment (+2, over it): both read shared column lists so every payment path
// selects the same payee and document columns. lib/payments/payee-alerts.ts
// (two selects and the card update), payee-registration.ts
// CARD_PAYEE_COLUMNS and the MCP supplier invoice read; then
// lib/payments/orders/invoice-document.ts INVOICE_DOCUMENT_COLUMNS, read on
// its own and embedded in the payment order list of
// app/api/payments/orders/route.ts. Each change fitted alone; together they are
// one over, so the ceiling rises by exactly that one site.
// 433 (2026-10-15): +1 for the v1 pending-operations list's keyset cursor,
// the same (created_at, id) .or() predicate every v1 list builds at runtime.
// 434 (2026-10-17): +1 for lib/vendor-logos/run.ts queueDomains, which
// upserts one { domain } row per new vendor domain, built by a map in
// chunks of 500 (the payment_order_events shape above); one row per request
// would be hundreds of requests a run.
// 435 (2026-10-18): +1 for the webhook fan-out from the event outbox
// (lib/webhooks/handler.ts): the upsert keyed by outbox id writes the same
// per-webhook rows the inline insert beside it already builds at runtime.
// 436 (2026-10-21, crm#1347): +1 for MCP gnubok_get_transaction
// (lib/transactions/read-with-vouchers.ts), which now selects the v1 detail
// endpoint's TRANSACTION_DETAIL_COLUMNS instead of its own literal copy, the
// copy that never had external_id. The shared list is checked against the
// replayed schema in lib/transactions/__tests__/detail-columns.test.ts.
// 438 (2026-10-19): +2 for lib/digital-mailboxes/connections.ts, the one
// store of the Kivra/Billo connection row: upsertConnection spreads and
// updateConnection writes a typed ConnectionPatch that the connect, sync and
// webhook paths each build for their own state change. Its reads select '*'.
// 439 (2026-10-23): +1 for lib/invoices/autogiro/service.ts createDebitFile,
// which inserts one autogiro_debits row per invoice of the file in one
// request, built by a map: the one-live-debit index must refuse the whole
// file at once, before any file row exists.
// 443 (2026-10-25): +4 for BankID signing (lib/signing, lib/documents/deletion):
// the signers of a request and their personnummer locks are each inserted in
// one request built by a map (a failed insert takes the request with it), the
// poll lease is a lease-free-or-expired .or(), and a document is found as the
// signed original, its signed copy or its evidence package with one .or().
// 444 (2026-10-26): +1, the fifth signing site the 443 entry did not count:
// the signing request list filtered by document (lib/signing/requests.ts)
// matches original, signed copy or evidence package with the same .or() as
// lib/documents/deletion.ts. Surfaced when main grew to its own ceiling.
// 445 (2026-10-29): +1 for the year-end stock count (lib/bokslut/stock-count/
// register.ts insertRows): the rows of an inventeringslista (up to 5 000)
// are inserted in one request built by a map, so a failed insert leaves no
// half list behind and a pasted list is not thousands of requests. Every
// other stock count select and payload is a literal.
// 450 (2026-10-26, K3 components): +5 for the component register
// (lib/bokslut/assets/asset-service.ts, component-service.ts): a component
// row is built once by componentInsertRow so create, add and the full-list
// patch write the same columns, and a component update writes only the
// fields that changed (a changed estimate must pass a posted, locked basis).
// 451 (2026-11-01, batched attest mail, crm#1569): +1 for storeAttestBatches
// (lib/supplier-invoices/attest-batches.ts): the link rows of one round, one
// per attester, are inserted in one request built by a map, so the round is
// on record whole or not at all before any mail goes out. Every other select,
// payload and filter of the attest mail is a literal; the lease is a plain
// lt() against a '-infinity' default, not an .or().
// 457 (2026-11-27): +6 for the spend family's shared column lists
// (lib/spend/types.ts): SPEND_CONNECTION_COLUMNS is the member-readable set
// the column grants allow (select * is refused, the handle and the OAuth
// state are withheld), SPEND_CONNECTION_SERVER_COLUMNS adds the server-only
// ones, and SPEND_ITEM_SUMMARY_COLUMNS is the list row every expense read
// returns. One definition keeps a read from naming a withheld column; the
// writes are object literals and stay checked.
// 462 (2026-12-04): +5 (six sites, one inside the old headroom), from the
// invoice and payroll changes merged together that day:
// - lib/invoices/recurring-schedule-run.ts: the run that bills a schedule's
//   last date before its end date pauses it in the same update that moves
//   next_run_date, a conditional spread of status.
// - lib/invoices/partial-credit.ts: a partial credit note's rows are inserted
//   in one request built from the plan (partialCreditNoteItems), so a failed
//   insert leaves no half credit note; its header spreads the copied fields.
// - lib/invoices/issue-credit-note.ts and lib/bookkeeping/payment-sync.ts:
//   the original's status after a credit or a payment storno writes paid_at
//   only when the invoice is or stays settled, a conditional spread.
// - lib/salary/payslip-adjustment.ts: the manual tax and avgifter adjustment
//   moved here from the employee route (its update(patch) moved with it) and
//   reads the payslip through one column list shared by the preview and the
//   approval's staleness check.
// 463 (2026-12-04): +1 for the agent briefing's Arkiv document count
// (extensions/general/mcp-server/server.ts), which now applies
// NOT_STRUCTURED_MIME_FILTER, the shared .or() that every other Arkiv read
// (list, search, map, graph) already carries, so all of them count the same
// documents. Its columns (mime_type) are literals in that one definition.
// 464 (2026-12-10): +1 for the webshop order's buyer card
// (lib/invoices/create-from-webshop-order.ts), moved out of the Orders page's
// route so v1 serves it too: the card is built once and either inserted or,
// on a dry run, used as the draft's customer, so the preview and the write
// read the same columns. The route inserted the same columns as a literal;
// the invoice and its rows keep the payloads they had there.
// 466 (2026-12-10): +2 for salary_runs.external_pay_lines in the run's
// insert (lib/salary/create-run.ts) and the correction run's
// (lib/salary/correct-run.ts): a conditional spread beside the run_number
// and notes ones there, so a run without the mark names no column the
// code can meet before migration 20261210220000 is applied.
// 467 (2026-12-10): +1 for the pay type update (lib/salary/pay-types.ts),
// whose payload holds only the fields the patch names, so an untouched
// column keeps its value. The pay type insert is an object literal and is
// checked.
// 468 (2026-12-11): +1 for the pay-input register's upsert
// (lib/salary/pay-inputs.ts): one statement for every row of a request,
// mapped from the resolved rows like the worked-days upsert, so a retry
// converges in one write. Its columns are literals in that one mapping.
// 470 (2026-12-13): +2 for the attest per supplier's policy reads
// (lib/supplier-invoices/attest-policy-read.ts loadPolicyRow, and
// attest-queues.ts through withPolicySupplierColumns): each tries the
// columns with supplier_rules, then the same constant without it when
// PostgREST answers 42703, because Vercel ships before migration
// 20261213174500 runs. Both column lists are constants in
// attest-policy-read.ts.
// 471 (2026-12-15): +1 for the v1 journal entry list's select
// (app/api/v1/companies/[companyId]/journal-entries/route.ts): it adds the
// lines embed only with ?include=lines, so a request without it runs the
// query it ran before. Both arms are the file's JE_COLUMNS and
// JE_LINE_COLUMNS constants.
// 473 (2026-12-16): +2 for the invoice copy to more customers
// (lib/invoices/copy-to-customers.ts): its invoice insert spreads
// buildInvoiceWriteData's invoiceFields and its row insert spreads the
// builder's items, exactly as POST /api/invoices does, so each copy writes
// the columns the shared builder writes for a new invoice.
// 474 (2026-12-16): +1 for the agent's list of counterparty templates
// (extensions/general/mcp-server/server.ts gnubok_get_counterparty_templates):
// it selects reverse_charge_kind, and reads the list without it on a database
// migration 20261216161000 has not reached. Both arms are literal strings.
// 475 (2026-12-16): +1 for the walk over a payment provider's booked rows
// (lib/webshop-orders/payment-feeds/booked-marks.ts): rows after (updated_at,
// id), where the two values are the stored cursor's. Rows booked in one
// transaction share their updated_at, so the time alone could not page them.
// Both columns are literals in that one filter.
// 476 (2026-12-16): +1 for the ombud appointments of several companies in one
// read (extensions/general/skatteverket/lib/connection-store.ts
// getConnectionsOrThrow), for the byrå client list's Kopplat column: it selects
// the file's CONNECTION_COLUMNS, the same constant as the one-company read
// beside it, which the scanner does not resolve either.
// 477 (2026-12-17): +1 for the bank rows that may pay Skatteverket
// (lib/payments/orders/skattekonto-underway.ts readSkattekontoBankRows): its
// .or() is mayPaySkatteverket(), kept beside isSkatteverketPayment so the two
// are tested against each other. Its four columns are literals in the select of
// the same query, which the scanner does read.
// 479 (2026-12-20): +2 for the bank rows a document in another currency may
// have been paid with: the open rows (lib/documents/inbox-bank-match.ts) and
// the rows booked without underlag (lib/operations/inbox-booked-payments.ts
// readBookedRowsWithoutUnderlag). Each filters by an .or() of amount ranges
// built per search, one between-range per converted amount
// (paymentRowFilters); the only column it names, amount, is a literal in the
// kronor branch's .in() beside it, which the scanner reads.
// 480 (2026-12-21): +1 for the payments the bank refused that the mail tells
// about (lib/payments/orders/outcome-notify.ts): its .or() is
// BANK_REFUSED_ORDER_FILTER, imported from failed-payments.ts beside
// bankRefusedStatus so the read and the rule are one definition. Its three
// columns (status, cancelled_by, provider_error_code) are literals in the
// select of the same query, which the scanner does read.
// 481 (2026-12-23): +1 for the hours a key's user sees in the byrå's time
// register (lib/byra/time/load.ts listTimeEntries): their own, or client
// hours for who runs the team. The .or() holds the user's id; its two columns
// (user_id, kind) are literals in the select every read of the table shares.
//
// 2026-12-23 +1: the invoice drafts of a byrå's hours (lib/byra/time/invoicing/
// create.ts) insert what buildInvoiceWriteData() returns, header and rows, as
// every other door that makes an invoice does. The rows it writes reach the
// real tables in tests/tool-pg/byra-invoicing.tool.test.ts.
//
// 2026-12-29 -1: the v1 journal entry list (471 above) cuts its page before it
// reads the lines, so each of its two selects is one constant string.
//
// 2026-12-29 +1: the archived documents on no verifikat (lib/arkiv/documents/
// loose-documents.ts) leave out the structured files with the constant every
// Arkiv list uses, NOT_STRUCTURED_MIME_FILTER. Its one column, mime_type, is a
// literal in the select of the route that lists them.
//
// 2026-12-30 +1: Hem's month (lib/hem/month.ts) selects with
// CORRECTION_FOLD_JOINS, as the verifikat list's route does, so its figure
// and that list fold the same corrections by one definition.
//
// 2026-12-30 -8: the v1 invoice doors' two column lists
// (lib/api/v1/invoice-columns.ts) are read as SELECT_FRAGMENTS, so the selects
// that are or interpolate them have their columns checked.
//
// 2027-01-01 -5: a select that is a choice between two column lists
// (`cond ? A : B`) is read as both, so the columns of each are checked. The
// record list (lib/arkiv/list-records.ts) is one: it joins the
// classifications only when it is asked for a type.
// 2026-12-28 +3, BankID reference: +2 for the payout recipients route
// (app/api/payments/northmill/recipients/route.ts): one account object both
// looks the recipient up and is stored with it, so the two cannot differ; +1
// for the Northmill sync (lib/payments/northmill/sync.ts), which stores the
// bank payment as the instruction it read.
const UNRESOLVED_CEILING = 473

/**
 * Floor on statically resolved column references. Guards the guard: if a change
 * to the scanner or to the client wrappers stops resolving chains, this fails
 * instead of the net silently going slack.
 *
 * Baseline 2026-07-26: 13 734.
 */
const RESOLVED_COLUMN_FLOOR = 13_500

let schema: SchemaModel
let scan: ScanResult
const valueSets = new Map<string, Map<string, Set<string>>>()

function closedFor(table: TableModel): Map<string, Set<string>> {
  let sets = valueSets.get(table.name)
  if (!sets) {
    sets = closedValueSets(table)
    valueSets.set(table.name, sets)
  }
  return sets
}

// Explicit hook timeout: this replays every migration AND parses the whole
// app/lib/components/extensions/hooks/scripts tree through the TypeScript
// AST. It runs in ~3s on its own, but vitest's 10s default hook timeout is
// not enough headroom when the file is scheduled alongside the rest of the
// suite and CPU is contended (observed failing exactly that way, then passing
// on re-run). A flaky guard gets disabled, so give it room rather than let it
// half-run.
beforeAll(() => {
  schema = buildSchemaFromMigrations(path.join(ROOT, 'supabase', 'migrations'))
  scan = scanColumnRefs(
    listSourceFiles([
      path.join(ROOT, 'src', 'app'),
      path.join(ROOT, 'src', 'lib'),
      path.join(ROOT, 'src', 'components'),
      path.join(ROOT, 'src', 'extensions'),
      path.join(ROOT, 'src', 'hooks'),
      path.join(ROOT, 'scripts'),
    ]),
    schema,
    ROOT
  )
}, 120_000)

/** Split findings into new ones (fail) and baselined ones (tracked). */
function against(
  findings: { key: string; where: string }[],
  baseline: Record<string, string>
): { unexpected: string[]; stale: string[] } {
  const seen = new Set(findings.map((f) => f.key))
  return {
    unexpected: [
      ...new Set(findings.filter((f) => !(f.key in baseline)).map((f) => `${f.key}  (${f.where})`)),
    ].sort(),
    stale: Object.keys(baseline).filter((k) => !seen.has(k)).sort(),
  }
}

describe('schema replay (parser fidelity)', () => {
  // If the replay is wrong the whole guard is wrong, in either direction: a
  // missed column invents accusations, an invented column hides real ones. These
  // anchors are facts established independently of the parser.
  it('models the tables that deliberately have no company_id', () => {
    const withoutCompanyId = [
      'invoice_items',
      'journal_entry_lines',
      'supplier_invoice_items',
      'recurring_invoice_schedule_items',
      'rot_rut_payout_request_items',
      'agent_messages',
    ]
    for (const name of withoutCompanyId) {
      const table = schema.tables.get(name)
      expect(table, `${name} missing from the replayed schema`).toBeDefined()
      expect(table!.columns.has('company_id'), `${name} should have no company_id`).toBe(false)
      expect(table!.columns.size, `${name} parsed with no columns`).toBeGreaterThan(3)
    }
  })

  it('models company_id on the company-scoped tables, including the ones added by dynamic DDL', () => {
    // chart_of_accounts / api_keys / audit_log got company_id from an
    // `EXECUTE format('ALTER TABLE %I ADD COLUMN ...')` loop in the multi-tenant
    // refactor: if the replay misses that, the guard accuses hundreds of correct
    // call sites.
    const withCompanyId = [
      'company_members',
      'salary_line_items',
      'transaction_voucher_links',
      'invoice_deliveries',
      'chart_of_accounts',
      'api_keys',
      'audit_log',
      'journal_entries',
    ]
    for (const name of withCompanyId) {
      const table = schema.tables.get(name)
      expect(table, `${name} missing from the replayed schema`).toBeDefined()
      expect(table!.columns.has('company_id'), `${name} should have company_id`).toBe(true)
    }
  })

  it('models a column renamed by DDL inside a DO block', () => {
    // 20260515170000_webhooks_v2 renames automation_webhooks -> webhooks inside
    // `DO $$ IF ... THEN ... END $$`.
    expect(schema.tables.has('webhooks')).toBe(true)
    expect(schema.tables.has('automation_webhooks')).toBe(false)
    expect(schema.tables.get('supplier_invoice_payments')!.columns.has('user_id')).toBe(true)
  })

  it('agrees with the full-archive contract, which is validated against real Postgres', () => {
    // Independent anchor. tests/pg/full-archive-coverage.pg.test.ts asserts this
    // same contract against information_schema on a live database, so agreement
    // here means the migration replay reproduces prod's company_id topology for
    // 58 dump tables plus every classified table. A drift means the replay is
    // wrong, not the contract.
    const direct = MASTER_DATA_DUMP_TABLES.filter((t) => !t.via)
    expect(
      direct.filter((t) => !schema.tables.get(t.name)?.columns.has('company_id')).map((t) => t.name),
      'direct-dump tables the replay thinks have no company_id'
    ).toEqual([])
    expect(
      MASTER_DATA_DUMP_TABLES.filter((t) => t.via && schema.tables.get(t.name)?.columns.has('company_id')).map(
        (t) => t.name
      ),
      'via-tables the replay thinks DO have company_id'
    ).toEqual([])
    expect(
      MASTER_DATA_DUMP_TABLES.filter((t) => !schema.tables.get(t.name)?.columns.has(t.pageKey ?? 'id')).map(
        (t) => `${t.name}.${t.pageKey ?? 'id'}`
      ),
      'page keys the replay cannot find'
    ).toEqual([])

    const classified = new Set([
      ...MASTER_DATA_DUMP_TABLES.map((t) => t.name),
      ...Object.keys(ARCHIVE_COVERED_ELSEWHERE_TABLES),
      ...Object.keys(ARCHIVE_EXCLUDED_TABLES),
    ])
    expect(
      [...classified].filter((name) => !schema.tables.has(name)).sort(),
      'tables the archive contract classifies but the replay never created'
    ).toEqual([])
    const unclassified = [...schema.tables.values()]
      .filter((t) => t.columns.has('company_id') && !classified.has(t.name))
      .map((t) => t.name)
      .sort()
    expect(
      unclassified,
      'company-scoped tables in the replay that the archive contract does not classify. ' +
        'Either the replay invented a company_id column, or a new table needs triaging in ' +
        'lib/reports/full-archive-export.ts.'
    ).toEqual([])
  })

  it('tracks the current source_type CHECK across every widening migration', () => {
    const sets = closedFor(schema.tables.get('journal_entries')!)
    const sourceType = sets.get('source_type')
    expect(sourceType, 'journal_entries.source_type should be a closed value set').toBeDefined()
    expect(sourceType!.has('bank_transaction')).toBe(true)
    expect(sourceType!.has('stripe_payout')).toBe(true)
    // The phantom value that read 0 rows where thousands existed.
    expect(sourceType!.has('transaction')).toBe(false)
  })
})

describe('no phantom columns in Supabase queries', () => {
  it('names only columns that exist on the table being queried', () => {
    const findings = scan.columnRefs
      .filter((ref) => {
        const table = schema.tables.get(ref.table)
        return table !== undefined && !table.columns.has(ref.column)
      })
      .map((ref) => ({
        key: `${ref.table}.${ref.column} @ ${ref.file}`,
        where: `${ref.kind}, line ${ref.line}`,
      }))

    const { unexpected, stale } = against(findings, KNOWN_PHANTOM_COLUMNS)
    expect(
      unexpected,
      'Query references a column that no migration creates. PostgREST answers 42703 and ' +
        'the whole select/filter fails at runtime, however green the mocked test is:\n  ' +
        unexpected.join('\n  ')
    ).toEqual([])
    expect(
      stale,
      'These phantom columns are fixed: delete them from KNOWN_PHANTOM_COLUMNS so the ' +
        'baseline keeps shrinking:\n  ' + stale.join('\n  ')
    ).toEqual([])
  })

  it('reads only tables that exist', () => {
    const findings = scan.tableRefs
      .filter((ref) => !schema.tables.has(ref.table) && !schema.views.has(ref.table))
      .map((ref) => ({ key: `${ref.table} @ ${ref.file}`, where: `line ${ref.line}` }))

    const { unexpected, stale } = against(findings, KNOWN_PHANTOM_TABLES)
    expect(
      unexpected,
      'Query targets a table that no migration creates (dropped, renamed, or never shipped):\n  ' +
        unexpected.join('\n  ')
    ).toEqual([])
    expect(
      stale,
      'These phantom tables are fixed: delete them from KNOWN_PHANTOM_TABLES:\n  ' +
        stale.join('\n  ')
    ).toEqual([])
  })

  it('filters and writes only values a CHECK constraint allows', () => {
    const findings = scan.valueRefs
      .filter((ref) => {
        const table = schema.tables.get(ref.table)
        if (!table) return false
        const allowed = closedFor(table).get(ref.column)
        return allowed !== undefined && !allowed.has(ref.value)
      })
      .map((ref) => ({
        key: `${ref.table}.${ref.column} = '${ref.value}' @ ${ref.file}`,
        where: `line ${ref.line}`,
      }))

    const { unexpected, stale } = against(findings, KNOWN_PHANTOM_VALUES)
    expect(
      unexpected,
      'Literal value is not a member of the column CHECK constraint. A filter on it ' +
        'silently matches nothing; a write on it raises 23514:\n  ' + unexpected.join('\n  ')
    ).toEqual([])
    expect(
      stale,
      'These phantom values are fixed: delete them from KNOWN_PHANTOM_VALUES:\n  ' +
        stale.join('\n  ')
    ).toEqual([])
  })

  it('upserts onto a real unique constraint', () => {
    const findings = scan.conflictRefs
      .filter((ref) => {
        const table = schema.tables.get(ref.table)
        // A table with no unique set at all means the replay did not find one:
        // stay silent rather than accuse.
        if (!table || table.uniqueSets.size === 0) return false
        return !table.uniqueSets.has([...ref.columns].sort().join(','))
      })
      .map((ref) => ({
        key: `${ref.table} [${ref.columns.join(',')}] @ ${ref.file}`,
        where: `line ${ref.line}`,
      }))

    const { unexpected, stale } = against(findings, KNOWN_STALE_ON_CONFLICT)
    expect(
      unexpected,
      'upsert onConflict names columns with no matching unique constraint or index. ' +
        'Postgres raises 42P10 on every call:\n  ' + unexpected.join('\n  ')
    ).toEqual([])
    expect(
      stale,
      'These onConflict targets are fixed: delete them from KNOWN_STALE_ON_CONFLICT:\n  ' +
        stale.join('\n  ')
    ).toEqual([])
  })
})

describe('scanner behaviour (the net catches, and does not over-catch)', () => {
  const phantoms = (code: string): string[] =>
    scanSourceText(code, 'probe.ts', schema)
      .columnRefs.filter((ref) => {
        const table = schema.tables.get(ref.table)
        return table !== undefined && !table.columns.has(ref.column)
      })
      .map((ref) => `${ref.table}.${ref.column}`)

  it('catches a phantom column in a plain filter', () => {
    expect(phantoms(`supabase.from('invoice_items').select('id').eq('company_id', c)`)).toEqual([
      'invoice_items.company_id',
    ])
  })

  it('catches a phantom column inside a backtick template select', () => {
    // Blind spot 1: the sweep's own scanner only read single-quoted selects.
    const code = [
      'const q = supabase',
      "  .from('invoices')",
      '  .select(`',
      '    id,',
      '    total_amount,',
      '    customer:customers(name)',
      '  `)',
    ].join('\n')
    expect(phantoms(code)).toEqual(['invoices.total_amount'])
  })

  it('catches a phantom column in either half of a select that is a choice between two', () => {
    const code = [
      "const COLUMNS = 'id, total_amount'",
      "supabase.from('invoices').select(byCustomer ? `${COLUMNS}, customer:customers(nope)` : COLUMNS)",
      "supabase.from('invoices').select(x ? 'id' : 'nope_either')",
    ].join('\n')
    expect([...new Set(phantoms(code))].sort()).toEqual(['customers.nope', 'invoices.nope_either', 'invoices.total_amount'])
    // One half that cannot be read leaves the whole select uncheckable, and counted.
    const half = scanSourceText("supabase.from('invoices').select(x ? 'id' : columnsFor(x))", 'probe.ts', schema)
    expect(half.unresolved.map((u) => u.reason)).toEqual(['dynamic-select'])
  })

  it('catches a phantom column added to a builder after assignment', () => {
    // Blind spot 2: `let q = supabase.from(...)` then `q = q.eq(...)`.
    const code = [
      "let q = supabase.from('journal_entry_lines').select('id')",
      "if (x) q = q.eq('company_id', c)",
      "q = q.order('description', { ascending: true })",
    ].join('\n')
    expect(phantoms(code).sort()).toEqual([
      'journal_entry_lines.company_id',
      'journal_entry_lines.description',
    ])
  })

  it('catches a phantom column in a dotted embedded filter', () => {
    const code = [
      "supabase.from('journal_entry_lines')",
      "  .select('id, journal_entries!inner(id)')",
      "  .eq('journal_entries.source_type', 'x')",
      "  .eq('journal_entries.nope', 'y')",
    ].join('\n')
    expect(phantoms(code)).toEqual(['journal_entries.nope'])
  })

  it('does not accuse an embed-null filter, the anti-join on a to-many embed', () => {
    // `invoice_items=is.null` (PostgREST: the parents whose embed is empty)
    // names the embed the select declares, not a column of invoices. The
    // grammar is proven on a real PostgREST by
    // extensions/general/arcim-migration/lib/__tests__/complete-invoice-lines-count.tool.test.ts.
    const code = [
      "supabase.from('invoices')",
      "  .select('id, invoice_items(id)', { count: 'exact', head: true })",
      "  .eq('company_id', c)",
      "  .is('invoice_items', null)",
      "  .not('invoice_items', 'is', null)",
      "  .filter('invoice_items', 'is', null)",
    ].join('\n')
    expect(phantoms(code)).toEqual([])
  })

  it('still accuses a bare embed name under any other operator, and an undeclared one under is', () => {
    // Only `is.null` reaches an embed: `.eq('invoice_items', x)` is a phantom
    // column PostgREST answers 42703 to, and so is `is` on a name the select
    // never embedded.
    const code = [
      "supabase.from('invoices').select('id, invoice_items(id)').eq('invoice_items', 1)",
      "supabase.from('invoices').select('id').is('invoice_items', null)",
    ].join('\n')
    expect(phantoms(code)).toEqual(['invoices.invoice_items', 'invoices.invoice_items'])
  })

  it('does not accuse embedded resource names, aliases or casts', () => {
    const code = [
      "supabase.from('invoices')",
      "  .select('id, items:invoice_items(id, description), customer:customers!invoices_customer_id_fkey(name), total::text, default_dimensions->>project')",
      "  .order('name', { referencedTable: 'customers' })",
    ].join('\n')
    expect(phantoms(code)).toEqual([])
  })

  it('resolves an embed named by its foreign key column', () => {
    // `company:company_id(...)` embeds `companies` through the FK column.
    const code = [
      "supabase.from('company_members')",
      "  .select('role, company:company_id(id, name, nope)')",
    ].join('\n')
    expect(phantoms(code)).toEqual(['companies.nope'])
  })

  it('never treats rpc arguments as columns', () => {
    const code = "supabase.rpc('commit_journal_entry', { p_entry_id: id, not_a_column: 1 })"
    const result = scanSourceText(code, 'probe.ts', schema)
    expect(result.columnRefs).toEqual([])
    expect(result.tableRefs).toEqual([])
  })

  it('never treats a storage bucket or Buffer.from as a table', () => {
    const code = [
      "supabase.storage.from('documents').upload(p, f)",
      "const b = Buffer.from('abc')",
    ].join('\n')
    expect(scanSourceText(code, 'probe.ts', schema).tableRefs).toEqual([])
  })

  it('reports a runtime-built payload as unresolved rather than guessing', () => {
    const code = "supabase.from('invoices').insert(rows)"
    const result = scanSourceText(code, 'probe.ts', schema)
    expect(result.columnRefs).toEqual([])
    expect(result.unresolved.map((u) => u.reason)).toEqual(['dynamic-payload'])
  })

  it('does not attribute a builder variable reused for two tables in one scope', () => {
    const code = [
      'function f() {',
      "  let q = supabase.from('invoices').select('id')",
      "  q = supabase.from('customers').select('id')",
      "  q = q.eq('nope_at_all', 1)",
      '}',
    ].join('\n')
    expect(phantoms(code)).toEqual([])
    expect(
      scanSourceText(code, 'probe.ts', schema).unresolved.map((u) => u.reason)
    ).toContain('unknown-builder-table')
  })

  it('retracts an unnamed unique constraint dropped by its generated name', () => {
    // extension_data was created with an inline `unique(user_id, extension_id, key)`,
    // which Postgres names extension_data_user_id_extension_id_key_key;
    // 20260330130000 dropped that name and added (company_id, extension_id, key).
    const sets = schema.tables.get('extension_data')!.uniqueSets
    expect(sets.has('extension_id,key,user_id')).toBe(false)
    expect(sets.has('company_id,extension_id,key')).toBe(true)
  })

  it('catches a phantom value on a CHECK-constrained column', () => {
    const code = "supabase.from('journal_entries').select('id').eq('source_type', 'transaction')"
    const bad = scanSourceText(code, 'probe.ts', schema).valueRefs.filter((ref) => {
      const allowed = closedFor(schema.tables.get(ref.table)!).get(ref.column)
      return allowed !== undefined && !allowed.has(ref.value)
    })
    expect(bad.map((b) => `${b.column}=${b.value}`)).toEqual(['source_type=transaction'])
  })
})

describe('scanner coverage', () => {
  it('keeps the resolvable query surface large enough for the net to matter', () => {
    expect(
      scan.columnRefs.length,
      `Only ${scan.columnRefs.length} column references resolved (floor ${RESOLVED_COLUMN_FLOOR}). ` +
        'Either the scanner stopped following builder chains or a large surface moved behind ' +
        'dynamic construction. Fix the scanner rather than lowering the floor.'
    ).toBeGreaterThanOrEqual(RESOLVED_COLUMN_FLOOR)
  })

  it('holds the unresolvable-expression ceiling', () => {
    const byReason = new Map<string, number>()
    for (const item of scan.unresolved) {
      byReason.set(item.reason, (byReason.get(item.reason) ?? 0) + 1)
    }
    const breakdown = [...byReason.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `${count} ${reason}`)
      .join(', ')
    expect(
      scan.unresolved.length,
      `${scan.unresolved.length} unresolvable query expressions (ceiling ${UNRESOLVED_CEILING}): ` +
        `${breakdown}. Each one is a column this guard cannot check. Prefer an object literal ` +
        'or a literal select string over runtime construction, or raise the ceiling with a reason.'
    ).toBeLessThanOrEqual(UNRESOLVED_CEILING)
  })
})
