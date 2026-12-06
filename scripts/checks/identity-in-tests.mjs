#!/usr/bin/env node
/**
 * Guard: a valid identity number written into a test, fixture or seed file.
 *
 * Flagged, in the files listed below:
 *   - a Swedish personnummer or samordningsnummer, 10 or 12 digits with an
 *     optional - or + before the last four, that the payroll validator
 *     accepts: a calendar month, a day of 1-31 or 61-91 and the Luhn check
 *     digit (validatePersonnummer in lib/salary/personnummer-format.ts, after
 *     expandPersonnummerTo12 in lib/invariants/personal-number-shape.ts);
 *   - an IBAN, compact or in groups of four, that passes mod 97 (isValidIban
 *     in lib/payments/payment-details.ts).
 * The guard loads those functions from src through tsx, so it reads a number
 * exactly as the product does.
 *
 * Scanned: tests/, every __tests__/ and fixtures/ directory, *.test.ts(x)
 * anywhere, and supabase/seed*.sql. Files with a NUL byte are skipped.
 *
 * TEST_IDENTITIES holds the numbers a test may write out: each one with the
 * published source that names it a test identity. IDENTITY_IN_TESTS_ALLOWED
 * holds the per-file counts that predate the guard; a file may not go above
 * its count, and the counts may only shrink.
 */

import fs from 'node:fs'
import path from 'node:path'

export const IDENTITY_IN_TESTS_HINT =
  '  → use a number from TEST_IDENTITIES in scripts/checks/identity-in-tests.mjs, or a number that fails its\n' +
  '    check digit when the test does not need a valid one. A test of a validator builds the number at runtime\n' +
  '    (luhnCheckDigit in lib/bankgiro/luhn.ts, isValidIban in lib/payments/payment-details.ts), so no valid\n' +
  '    number is written in the file.\n' +
  '    A new official test identity goes in TEST_IDENTITIES with its source.'

const SKV_TESTPERSONNUMMER = 'Skatteverket, Testpersonnummer (open data at skatteverket.entryscape.net)'
const SKV_TESTSAMORDNINGSNUMMER = 'Skatteverket, Testsamordningsnummer (open data at skatteverket.entryscape.net)'
const IBAN_REGISTRY = 'SWIFT IBAN Registry, the example IBAN for'

/**
 * Numbers a test may write out, keyed by the 12-digit personnummer or the
 * compact IBAN, each with the published source that names it a test identity.
 * A 10-digit form is matched through its 12-digit form.
 */
export const TEST_IDENTITIES = new Map([
  ['193204029064', SKV_TESTPERSONNUMMER],
  ['193610058590', SKV_TESTPERSONNUMMER],
  ['195001182046', SKV_TESTPERSONNUMMER],
  ['198406012388', SKV_TESTPERSONNUMMER],
  ['198507162389', SKV_TESTPERSONNUMMER],
  ['199001012385', SKV_TESTPERSONNUMMER],
  ['199002092386', SKV_TESTPERSONNUMMER],
  ['199604102393', SKV_TESTPERSONNUMMER],
  ['199812172386', SKV_TESTPERSONNUMMER],
  ['201212121212', SKV_TESTPERSONNUMMER],
  ['197801862397', SKV_TESTSAMORDNINGSNUMMER],
  ['202601612381', SKV_TESTSAMORDNINGSNUMMER],
  ['CH9300762011623852957', `${IBAN_REGISTRY} Switzerland`],
  ['DE89370400440532013000', `${IBAN_REGISTRY} Germany`],
  ['DK5000400440116243', `${IBAN_REGISTRY} Denmark`],
  ['GB29NWBK60161331926819', `${IBAN_REGISTRY} the United Kingdom`],
  ['NO9386011117947', `${IBAN_REGISTRY} Norway`],
  ['SE4550000000058398257466', `${IBAN_REGISTRY} Sweden`],
])

/** { file: count } of hits that predate the guard. May only shrink. */
export const IDENTITY_IN_TESTS_ALLOWED = {
  'packages/connect-contract/src/__tests__/ais.test.ts': 6,
  'packages/connect-contract/src/__tests__/collections.test.ts': 3,
  'packages/connect-contract/src/__tests__/contract.test.ts': 3,
  'packages/connect-contract/src/__tests__/fixtures.ts': 2,
  'packages/connect-contract/src/__tests__/payments.test.ts': 4,
  'scripts/checks/__tests__/mr-privacy.test.ts': 1,
  'src/app/(onboarding)/onboarding/__tests__/bankid-pick.test.ts': 4,
  'src/app/(onboarding)/onboarding/__tests__/page.test.ts': 4,
  'src/app/api/bank/open-payments/__tests__/routes.test.ts': 8,
  'src/app/api/betala/__tests__/poll-ends.test.ts': 1,
  'src/app/api/betala/__tests__/routes.test.ts': 2,
  'src/app/api/billing/__tests__/checkout.test.ts': 2,
  'src/app/api/bolaget/owner-tax/__tests__/routes.test.ts': 1,
  'src/app/api/company/search/__tests__/route.test.ts': 5,
  'src/app/api/extensions/ext/[...path]/__tests__/route.500-cause.test.ts': 2,
  'src/app/api/extensions/skatteverket/agi/kvittenser/cron/__tests__/route.test.ts': 5,
  'src/app/api/koppla/__tests__/routes.test.ts': 16,
  'src/app/api/parties/registry/__tests__/route.test.ts': 1,
  'src/app/api/payments/__tests__/routes.test.ts': 2,
  'src/app/api/payments/__tests__/second-signature-route.test.ts': 4,
  'src/app/api/payments/__tests__/signing-psu-authoriser.test.ts': 3,
  'src/app/api/reports/ink2/__tests__/route.test.ts': 1,
  'src/app/api/salary/employees/[id]/__tests__/route.test.ts': 2,
  'src/app/api/salary/employees/__tests__/route.test.ts': 1,
  'src/app/api/salary/runs/[id]/payment/pain001/__tests__/route.test.ts': 1,
  'src/app/api/settings/__tests__/route.test.ts': 1,
  'src/app/api/settings/peppol/__tests__/route.test.ts': 2,
  'src/app/api/settings/peppol/access/__tests__/route.test.ts': 4,
  'src/app/api/signing-requests/__tests__/routes.test.ts': 2,
  'src/app/api/skatteverket/tax-payments/[period]/payment-file/__tests__/route.test.ts': 9,
  'src/app/api/supplier-invoices/payment-batches/__tests__/route.test.ts': 3,
  'src/app/api/v1/companies/[companyId]/cash-accounts/__tests__/cash-account-writes.test.ts': 1,
  'src/app/api/v1/companies/[companyId]/employees/__tests__/route.test.ts': 3,
  'src/app/api/v1/companies/[companyId]/employees/__tests__/sammaloneregeln.test.ts': 1,
  'src/app/api/v1/companies/[companyId]/payment-orders/__tests__/payment-orders.test.ts': 1,
  'src/app/api/v1/companies/[companyId]/payments/__tests__/signing-links.test.ts': 1,
  'src/app/api/v1/companies/[companyId]/peppol/__tests__/peppol-company-ops.test.ts': 4,
  'src/app/api/v1/companies/[companyId]/reports/__tests__/filing-reports.test.ts': 1,
  'src/app/api/v1/companies/[companyId]/supplier-payment-batches/__tests__/supplier-payment-batches.test.ts': 3,
  'src/components/bank-feed/__tests__/open-payments-client.test.ts': 8,
  'src/components/bank-feed/__tests__/personal-number.test.ts': 10,
  'src/components/bank-feed/__tests__/signatory-client.test.ts': 12,
  'src/components/pending-operations/__tests__/generic-preview.test.ts': 2,
  'src/extensions/general/arcim-migration/lib/__tests__/deduction-backfill.test.ts': 1,
  'src/extensions/general/arcim-migration/lib/__tests__/entity-mapper-customer-type.test.ts': 7,
  'src/extensions/general/arcim-migration/lib/__tests__/repair-imported-registers.test.ts': 6,
  'src/extensions/general/bolagsverket/__tests__/index.test.ts': 7,
  'src/extensions/general/bolagsverket/__tests__/submission-service.test.ts': 8,
  'src/extensions/general/enable-banking/__tests__/open-payments-branch.test.ts': 1,
  'src/extensions/general/enable-banking/lib/__tests__/api-client.test.ts': 1,
  'src/extensions/general/mcp-server/__tests__/create-invoice-builder-parity.test.ts': 1,
  'src/extensions/general/mcp-server/__tests__/create-supplier.test.ts': 2,
  'src/extensions/general/mcp-server/__tests__/payee-pinning.test.ts': 1,
  'src/extensions/general/mcp-server/__tests__/payment-order-tools.test.ts': 3,
  'src/extensions/general/mcp-server/__tests__/payroll-error-codes.test.ts': 1,
  'src/extensions/general/mcp-server/__tests__/payroll-staged-tools.test.ts': 1,
  'src/extensions/general/mcp-server/__tests__/register-list-paging.test.ts': 2,
  'src/extensions/general/mcp-server/__tests__/skatteverket-tools.test.ts': 2,
  'src/extensions/general/mcp-server/__tests__/staging-behaviour.test.ts': 4,
  'src/extensions/general/skatteverket/__tests__/agi-correction-flow.test.ts': 1,
  'src/extensions/general/skatteverket/__tests__/agi-kvittens-history.test.ts': 3,
  'src/extensions/general/skatteverket/__tests__/agi-kvittens-reconcile.test.ts': 7,
  'src/extensions/general/skatteverket/__tests__/agi-kvittenser-route.test.ts': 1,
  'src/extensions/general/skatteverket/__tests__/agi-submission-status.test.ts': 13,
  'src/extensions/general/skatteverket/__tests__/deeplink-route.test.ts': 1,
  'src/extensions/general/skatteverket/__tests__/oauth-callback.test.ts': 2,
  'src/extensions/general/skatteverket/__tests__/payload-logging.test.ts': 1,
  'src/extensions/general/skatteverket/__tests__/vat-refusal.test.ts': 2,
  'src/extensions/general/tic/__tests__/search.test.ts': 5,
  'src/extensions/general/tic/__tests__/tic-client.test.ts': 9,
  'src/lib/agent/composer/__tests__/tic-fetch.test.ts': 4,
  'src/lib/api/__tests__/schemas.test.ts': 2,
  'src/lib/api/__tests__/with-cron-context-500-cause.test.ts': 2,
  'src/lib/api/__tests__/with-route-context-500-cause.test.ts': 2,
  'src/lib/api/v1/__tests__/with-api-v1-500-cause.test.ts': 2,
  'src/lib/arkiv/graph/__tests__/merchant-key.test.ts': 1,
  'src/lib/auth/__tests__/bankid-signer.test.ts': 4,
  'src/lib/auth/__tests__/resource-psu.test.ts': 2,
  'src/lib/bank-feed/__tests__/connect.test.ts': 2,
  'src/lib/bank-feed/__tests__/feed.test.ts': 3,
  'src/lib/bank-feed/__tests__/handover.test.ts': 1,
  'src/lib/bank-feed/__tests__/party.test.ts': 27,
  'src/lib/bank-feed/__tests__/psu-authoriser.test.ts': 4,
  'src/lib/bank-feed/__tests__/service.test.ts': 40,
  'src/lib/bank-feed/__tests__/sync.test.ts': 6,
  'src/lib/bokslut/__tests__/ef-declaration-preview.test.ts': 1,
  'src/lib/bokslut/arsredovisning/__tests__/parent-company-identifier.test.ts': 1,
  'src/lib/bokslut/ixbrl/__tests__/testbank-e2e.manual.test.ts': 2,
  'src/lib/bolaget/owner-tax/__tests__/services.test.ts': 1,
  'src/lib/bookkeeping/__tests__/invoice-line-amounts.test.ts': 1,
  'src/lib/cash-accounts/__tests__/invoice-payee-candidates.test.ts': 1,
  'src/lib/cash-accounts/__tests__/invoice-payee.test.ts': 1,
  'src/lib/cash-accounts/__tests__/invoice-payment-accounts.test.ts': 2,
  'src/lib/cash-accounts/__tests__/physical-account-key.test.ts': 1,
  'src/lib/cash-accounts/__tests__/printed-iban-of-other-account.test.ts': 2,
  'src/lib/collections/__tests__/connection-service.test.ts': 1,
  'src/lib/collections/__tests__/eligibility.test.ts': 4,
  'src/lib/collections/__tests__/open-case.test.ts': 4,
  'src/lib/collections/__tests__/personal-number.test.ts': 23,
  'src/lib/company-lookup/__tests__/engagements.test.ts': 3,
  'src/lib/company-lookup/__tests__/normalize-org-number.test.ts': 8,
  'src/lib/company-lookup/__tests__/own-firm.test.ts': 10,
  'src/lib/company/__tests__/connection-iban.test.ts': 2,
  'src/lib/company/__tests__/org-number-rule.test.ts': 3,
  'src/lib/company/__tests__/org-number.test.ts': 10,
  'src/lib/company/__tests__/tic-refresh.test.ts': 2,
  'src/lib/cron/__tests__/run-ledger.test.ts': 2,
  'src/lib/cron/__tests__/watch.test.ts': 1,
  'src/lib/digital-mailboxes/__tests__/company-mailbox.test.ts': 1,
  'src/lib/documents/bank-match/__tests__/decide.test.ts': 1,
  'src/lib/import/__tests__/sie-org-number.test.ts': 6,
  'src/lib/import/__tests__/sie-parser.test.ts': 2,
  'src/lib/import/bank-file/__tests__/account-identity.test.ts': 4,
  'src/lib/import/camt054/__tests__/attach.test.ts': 1,
  'src/lib/import/camt054/__tests__/parser.test.ts': 2,
  'src/lib/import/shared/__tests__/register-match.test.ts': 2,
  'src/lib/import/suppliers/__tests__/parser.test.ts': 3,
  'src/lib/invariants/__tests__/org-number.test.ts': 22,
  'src/lib/invariants/__tests__/personal-number-shape.test.ts': 2,
  'src/lib/invoices/__tests__/bank-payment-qr.test.ts': 3,
  'src/lib/invoices/__tests__/build-invoice-write-deduction-document-type.test.ts': 1,
  'src/lib/invoices/__tests__/build-invoice-write-gron-teknik.test.ts': 1,
  'src/lib/invoices/__tests__/build-invoice-write.test.ts': 10,
  'src/lib/invoices/__tests__/copy-and-payload-gron-teknik.test.ts': 2,
  'src/lib/invoices/__tests__/gron-teknik-claim.test.ts': 1,
  'src/lib/invoices/__tests__/gron-teknik-file.test.ts': 1,
  'src/lib/invoices/__tests__/invoice-number-paste.test.ts': 1,
  'src/lib/invoices/__tests__/migrated-deduction-apply.test.ts': 2,
  'src/lib/invoices/__tests__/migrated-deduction-plan.test.ts': 2,
  'src/lib/invoices/__tests__/payment-details-fix.test.ts': 1,
  'src/lib/invoices/__tests__/pdf-template-gron-teknik.test.ts': 1,
  'src/lib/invoices/__tests__/peppol-bis-billing.test.ts': 4,
  'src/lib/invoices/__tests__/peppol-gln.test.ts': 1,
  'src/lib/invoices/__tests__/peppol-identifiers.test.ts': 6,
  'src/lib/invoices/__tests__/peppol-inbound-ubl.test.ts': 2,
  'src/lib/invoices/__tests__/peppol-plan-rule.test.ts': 1,
  'src/lib/invoices/__tests__/peppol-registration.test.ts': 2,
  'src/lib/invoices/__tests__/rot-rut-beslut-file.test.ts': 2,
  'src/lib/invoices/autogiro/__tests__/seal.test.ts': 2,
  'src/lib/invoices/editor/__tests__/channel.test.ts': 1,
  'src/lib/notices/__tests__/other-account-hint.test.ts': 5,
  'src/lib/observability/__tests__/redact.test.ts': 1,
  'src/lib/onboarding-books/__tests__/picker-accounts.test.ts': 2,
  'src/lib/onboarding-journey/__tests__/org-number-hint.test.ts': 8,
  'src/lib/onboarding-journey/__tests__/reducer.test.ts': 5,
  'src/lib/operations/__tests__/commitments-operations.test.ts': 1,
  'src/lib/operations/__tests__/payment-orders.test.ts': 3,
  'src/lib/operations/__tests__/preview-token.test.ts': 1,
  'src/lib/parties/__tests__/ledger-key.test.ts': 3,
  'src/lib/parties/__tests__/name-extract.test.ts': 1,
  'src/lib/parties/__tests__/registry-form-fill.test.ts': 4,
  'src/lib/payments/__tests__/bankgiro-lookup.test.ts': 3,
  'src/lib/payments/__tests__/batch-attest.test.ts': 2,
  'src/lib/payments/__tests__/batch-service.test.ts': 13,
  'src/lib/payments/__tests__/bg-lb-supplier.test.ts': 3,
  'src/lib/payments/__tests__/cross-border-eligibility.test.ts': 3,
  'src/lib/payments/__tests__/pain001-supplier.test.ts': 3,
  'src/lib/payments/__tests__/payee-alerts.test.ts': 4,
  'src/lib/payments/__tests__/payee-change.test.ts': 1,
  'src/lib/payments/initiation/__tests__/connect.test.ts': 5,
  'src/lib/payments/initiation/__tests__/provider-error-copies.test.ts': 1,
  'src/lib/payments/orders/__tests__/availability.test.ts': 1,
  'src/lib/payments/orders/__tests__/cancel-answer.test.ts': 2,
  'src/lib/payments/orders/__tests__/cross-border-signing.test.ts': 2,
  'src/lib/payments/orders/__tests__/cross-border.test.ts': 1,
  'src/lib/payments/orders/__tests__/fixtures.ts': 2,
  'src/lib/payments/orders/__tests__/payee-debtor.test.ts': 17,
  'src/lib/payments/orders/__tests__/payment-accounts.test.ts': 3,
  'src/lib/payments/orders/__tests__/prepare-lifecycle.test.ts': 5,
  'src/lib/payments/orders/__tests__/prepare-skattekonto-due-date.test.ts': 1,
  'src/lib/payments/orders/__tests__/prepare-skattekonto-source.test.ts': 1,
  'src/lib/payments/orders/__tests__/prepare-skattekonto.test.ts': 3,
  'src/lib/payments/orders/__tests__/psu-authoriser-party.test.ts': 3,
  'src/lib/payments/orders/__tests__/psu-continuity.test.ts': 1,
  'src/lib/payments/orders/__tests__/signing-links.test.ts': 2,
  'src/lib/payments/orders/__tests__/signing.test.ts': 11,
  'src/lib/payments/orders/__tests__/sync.test.ts': 7,
  'src/lib/reports/__tests__/income-statement-bokio-integration.test.ts': 3,
  'src/lib/reports/ne-bilaga/__tests__/ne-declaration.test.ts': 2,
  'src/lib/reports/ne-bilaga/__tests__/sru-generator.test.ts': 9,
  'src/lib/salary/__tests__/__snapshots__/run-calculation-golden.test.ts.snap': 3,
  'src/lib/salary/__tests__/agi-generate-declaration.test.ts': 1,
  'src/lib/salary/__tests__/agi-submission-state.test.ts': 4,
  'src/lib/salary/__tests__/employee-commands.test.ts': 3,
  'src/lib/salary/__tests__/invalidate-calculation.test.ts': 1,
  'src/lib/salary/__tests__/pain001.test.ts': 3,
  'src/lib/salary/__tests__/payroll-fixtures.ts': 1,
  'src/lib/salary/__tests__/payslip-line-flags.test.ts': 1,
  'src/lib/salary/__tests__/personnummer-key-derivation.test.ts': 1,
  'src/lib/salary/__tests__/personnummer.test.ts': 56,
  'src/lib/salary/__tests__/run-calculation-golden.test.ts': 3,
  'src/lib/salary/__tests__/run-calculation-text-rows.test.ts': 1,
  'src/lib/salary/__tests__/scenarios/agreements.scenarios.ts': 1,
  'src/lib/salary/__tests__/scenarios/law-baseline.scenarios.ts': 2,
  'src/lib/salary/__tests__/scenarios/vacation-liability.scenarios.ts': 1,
  'src/lib/salary/__tests__/tax-column.test.ts': 2,
  'src/lib/salary/payment/__tests__/pay-via-bank.test.ts': 2,
  'src/lib/salary/payment/__tests__/payable-account-contract.test.ts': 2,
  'src/lib/salary/payslips/__tests__/load-payslip.test.ts': 1,
  'src/lib/signing/__tests__/ceremony.test.ts': 4,
  'src/lib/signing/__tests__/fixtures.ts': 1,
  'src/lib/signing/__tests__/requests.test.ts': 3,
  'src/lib/signing/__tests__/seal-sealed-copy.test.ts': 4,
  'src/lib/signing/__tests__/seal.test.ts': 3,
  'src/lib/skatteverket/__tests__/skattekonto-ocr.test.ts': 6,
  'src/lib/stripe/__tests__/customer-identity.test.ts': 6,
  'src/lib/suggestions/__tests__/stage.test.ts': 1,
  'src/lib/suppliers/__tests__/match-supplier.test.ts': 3,
  'src/lib/transactions/__tests__/clearing-proposals.test.ts': 2,
  'src/lib/transactions/__tests__/ingest.test.ts': 1,
  'src/lib/transactions/__tests__/memory-account.test.ts': 1,
  'src/lib/vat/__tests__/vat-number.test.ts': 6,
  'src/lib/worklist/__tests__/categories.test.ts': 1,
  'src/lib/worklist/__tests__/payments-verification-due.test.ts': 1,
  'tests/fixtures/camt053.ts': 1,
  'tests/pg/agi-kvittenser.pg.test.ts': 2,
  'tests/pg/bank-account-identity.pg.test.ts': 1,
  'tests/pg/bank-aggregator.pg.test.ts': 4,
  'tests/pg/bank-reconciliation-references.pg.test.ts': 1,
  'tests/pg/bank-supersede.pg.test.ts': 1,
  'tests/pg/cash-accounts-invoice-payee.pg.test.ts': 2,
  'tests/pg/cash-accounts-payee-iban-follows-identity.pg.test.ts': 2,
  'tests/pg/customers-individual-no-org-number.pg.test.ts': 3,
  'tests/pg/org-number-key.pg.test.ts': 3,
  'tests/pg/party-promotion.pg.test.ts': 2,
  'tests/pg/payment-order-settlement.pg.test.ts': 2,
  'tests/pg/payment-orders-salary.pg.test.ts': 1,
  'tests/pg/payment-orders-skattekonto.pg.test.ts': 1,
  'tests/pg/payment-orders.pg.test.ts': 1,
  'tests/pg/person-party-org-number.pg.test.ts': 2,
  'tests/pg/posting-parity-invoices.pg.test.ts': 1,
  'tests/pg/posting-parity-rot-rut.pg.test.ts': 2,
  'tests/pg/salary-correction-pays-difference.pg.test.ts': 1,
  'tests/pg/sandbox-cleanup.pg.test.ts': 1,
  'tests/pg/signing-requests.pg.test.ts': 8,
  'tests/pg/supplier-payment-batches.pg.test.ts': 2,
  'tests/pg/suppliers-org-number-canonical.pg.test.ts': 2,
  'tests/pg/unlink-supplier-invoice-voucher.pg.test.ts': 3,
}

const IGNORE_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'coverage'])

/** Whether a repo-relative path is a test, fixture or seed file. */
export function isScannedPath(rel) {
  return (
    rel.startsWith('tests/') ||
    rel.includes('/__tests__/') ||
    rel.startsWith('__tests__/') ||
    rel.includes('/fixtures/') ||
    rel.startsWith('fixtures/') ||
    /\.test\.tsx?$/.test(rel) ||
    /^supabase\/seed[^/]*\.sql$/.test(rel)
  )
}

// 6 or 8 digits, an optional - or +, then 4 digits, with no digit on either side.
const PERSONNUMMER_RE = /(?<![0-9])(?:\d{6}|\d{8})[-+]?\d{4}(?![0-9])/g
// A compact IBAN, or one written in groups of four separated by single spaces.
const IBAN_COMPACT_RE = /(?<![A-Za-z0-9])[A-Z]{2}\d{2}[A-Z0-9]{11,30}(?![A-Za-z0-9])/g
const IBAN_GROUPED_RE = /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?: [A-Z0-9]{4}){2,7}(?: [A-Z0-9]{1,4})?(?![A-Za-z0-9])/g

/**
 * The personnummer and IBANs in a text that the checks accept and
 * TEST_IDENTITIES does not hold: [{ kind, line, value }]. `checks` holds
 * personnummer12(text) (the 12-digit form of a valid number, or null) and
 * isIban(text).
 */
export function findIdentitiesInText(text, checks, allowed = TEST_IDENTITIES) {
  const found = []
  const lineOf = (index) => text.slice(0, index).split('\n').length
  for (const m of text.matchAll(PERSONNUMMER_RE)) {
    const twelve = checks.personnummer12(m[0])
    if (twelve && !allowed.has(twelve)) found.push({ kind: 'personnummer', line: lineOf(m.index), value: m[0] })
  }
  const ibans = new Map()
  for (const m of text.matchAll(IBAN_COMPACT_RE)) ibans.set(m.index, [m[0]])
  for (const m of text.matchAll(IBAN_GROUPED_RE)) {
    if (ibans.has(m.index)) continue
    // The last group may be the next word: try the match without it too.
    ibans.set(m.index, [m[0], m[0].replace(/ [A-Z0-9]{1,4}$/, '')])
  }
  for (const [index, candidates] of [...ibans].sort(([a], [b]) => a - b)) {
    const iban = candidates.find((c) => checks.isIban(c))
    if (iban && !allowed.has(iban.replace(/ /g, ''))) found.push({ kind: 'IBAN', line: lineOf(index), value: iban })
  }
  return found
}

/**
 * The product's own checks, loaded from src through tsx: the same functions
 * the payroll and payment paths call.
 */
export async function loadIdentityChecks() {
  const { require: tsxRequire } = await import('tsx/cjs/api')
  const { validatePersonnummer } = tsxRequire('../../src/lib/salary/personnummer-format.ts', import.meta.url)
  const { expandPersonnummerTo12 } = tsxRequire('../../src/lib/invariants/personal-number-shape.ts', import.meta.url)
  const { isValidIban } = tsxRequire('../../src/lib/payments/payment-details.ts', import.meta.url)
  return {
    personnummer12(text) {
      const twelve = expandPersonnummerTo12(text)
      return twelve && validatePersonnummer(twelve).valid ? twelve : null
    },
    isIban: (text) => isValidIban(text),
  }
}

function walk(dir, root, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || IGNORE_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, root, out)
    else if (entry.isFile()) {
      const rel = path.relative(root, full).split(path.sep).join('/')
      if (isScannedPath(rel)) out.push(rel)
    }
  }
  return out
}

/** Every hit in the repository's test, fixture and seed files: [{ file, line, kind }]. */
export function findIdentitiesInTests(root, checks) {
  const findings = []
  for (const rel of walk(root, root, []).sort()) {
    const buf = fs.readFileSync(path.join(root, rel))
    if (buf.includes(0)) continue
    // latin1 decodes any byte: the numbers are ASCII in every encoding a fixture uses.
    for (const f of findIdentitiesInText(buf.toString('latin1'), checks)) {
      findings.push({ file: rel, line: f.line, kind: f.kind })
    }
  }
  return findings
}
