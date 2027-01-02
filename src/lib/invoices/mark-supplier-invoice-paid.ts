import { createHash } from 'node:crypto'
import { actingAuditActor } from '@/lib/bookkeeping/acting-actor'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { findUnresolvableAccounts } from '@/lib/bookkeeping/account-validation'
import { fiscalPeriodForPreview, withOpenedFiscalYear } from '@/lib/bookkeeping/booking-period'
import { itemHasAccrual } from '@/lib/bookkeeping/accruals/account-suggestions'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { assertLinesWellFormed } from '@/lib/bookkeeping/engine'
import { toEntryPreviewWithSeries } from '@/lib/bookkeeping/entry-preview'
import { AccountsNotInChartError, BookkeepingDatabaseError, isBookkeepingError, type JournalLineNegativeAmountError } from '@/lib/bookkeeping/errors'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { DUPLICATE_DATE_WINDOW_DAYS } from '@/lib/invoices/duplicate-payment-guard'
import {
  bookSupplierSettlement,
  planSupplierSettlement,
  type SettleableSupplierInvoice,
  type SupplierSettlementInput,
  type SupplierSettlementPlan,
} from '@/lib/invoices/settle-supplier-payment'
import { supplierSettlementRows, type SupplierSettlementRows } from '@/lib/invoices/supplier-settlement-rows'
import { OWNER_PRIVATE_FUNDS_ACCOUNTS } from '@/lib/invoices/supplier-settlement-side'
import { findMatchingVouchersForSupplierInvoice, type SupplierVoucherCandidate } from '@/lib/invoices/supplier-voucher-matching'
import { AMOUNT_TOLERANCE } from '@/lib/invoices/voucher-matching-shared'
import { roundOre } from '@/lib/money'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { PartialCommitError } from '@/lib/pending-operations/errors'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { SKATTEKONTO_LEDGER_ACCOUNT_SET } from '@/lib/transactions/skattekonto-tax-accounts'

/**
 * "Markera som betald" for a caller that is not looking at the dialog: the v1
 * POST /supplier-invoices/{id}/mark-paid and the agent's
 * gnubok_mark_supplier_invoice_as_paid. The rules and the booking are
 * settle-supplier-payment.ts, as for the dashboard; here is what only these
 * two doors need: the SEK of a foreign payment, which the dialog shows and a
 * caller must state; and, for the agent, the proposal: what the person
 * approves is what is booked, and what may already be booked is asked first.
 */

type Failure = Extract<OperationOutcome<never>, { ok: false }>

export async function planStatedSupplierSettlement(
  ctx: OperationContext,
  invoice: SettleableSupplierInvoice,
  input: SupplierSettlementInput,
): Promise<{ ok: true; plan: SupplierSettlementPlan } | Failure> {
  const planned = await planSupplierSettlement(ctx, invoice, input)
  if (!planned.ok) return planned
  const { plan } = planned

  // The caller states what the dashboard dialog defaults to: when the
  // verifikat clears 2440 at its booked SEK, any rate delta must reach 3960 /
  // 7960 or AP carries a stranded 2440 balance after the bank line clears.
  // Gated on the booking state, not the current setting.
  if (
    !isLedgerCurrency(plan.invoice.currency) &&
    !plan.useCashEntry &&
    input.exchangeRateDifference === undefined &&
    input.amountSek === undefined
  ) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: {
        issues: [{
          field: 'exchange_rate_difference',
          message:
            'exchange_rate_difference (cleared SEK minus paid SEK) or amount_sek (the SEK that left the payment account) is required when paying a non-SEK supplier invoice under faktureringsmetoden. Use exchange_rate_difference 0 if the payment cost exactly the SEK the invoice carries on 2440.',
        }],
        invoice_currency: plan.invoice.currency,
      },
    }
  }
  return planned
}

export interface MarkSupplierInvoicePaidResult {
  supplier_invoice_id: string
  status: 'paid' | 'partially_paid'
  paid_amount: number
  remaining_amount: number
  paid_at: string | null
  journal_entry_id: string
  registration_journal_entry_id: string | null
}

/** What a purchase can be paid from beside 19xx and the owner's private funds: skattekontot and an employee's utlägg. */
const PAID_FROM_BESIDE_BANK = [...SKATTEKONTO_LEDGER_ACCOUNT_SET, resolveAccountRole(PINNED_JURISDICTION, 'employee_liability')]

/**
 * The other accounts the company owes people on for utlägg (a person's own,
 * 2894), each once. Of any day: the verifikat of an utlägg can be moved to
 * another day than the utlägg has. Throws on a failed read.
 */
async function otherUtlaggAccounts({ supabase, companyId }: OperationContext): Promise<string[]> {
  const claims = await fetchAllRows<{ id: string; liability_account: string }>(({ from, to }) =>
    supabase
      .from('expense_claims')
      .select('id, liability_account')
      .eq('company_id', companyId)
      .not('liability_account', 'in', `(${[...PAID_FROM_BESIDE_BANK, ...OWNER_PRIVATE_FUNDS_ACCOUNTS].join(',')})`)
      .order('id')
      .range(from, to),
  )
  return [...new Set(claims.map((claim) => claim.liability_account))].sort()
}

/**
 * Posted verifikat that may already be this payment and are linked to no
 * invoice: the same amount off the debt (under kontantmetoden: out of the
 * payment account), within the days the bank rows are looked for. An agent
 * books such a voucher by hand and links it to the invoice in a second
 * proposal, so between the two the payment is booked and the invoice is open.
 */
async function vouchersOfSamePayment(
  ctx: OperationContext,
  plan: SupplierSettlementPlan,
): Promise<SupplierVoucherCandidate[]> {
  const { supabase, companyId } = ctx
  const invoice = { ...plan.invoice, remaining_amount: plan.paymentAmount, due_date: plan.paymentDate }
  const alsoPaidFrom = [...new Set([...PAID_FROM_BESIDE_BANK, ...(await otherUtlaggAccounts(ctx))])]
  const search = (payment: typeof invoice) =>
    findMatchingVouchersForSupplierInvoice(
      supabase,
      companyId,
      payment as Parameters<typeof findMatchingVouchersForSupplierInvoice>[2],
      {
        dateWindowDays: DUPLICATE_DATE_WINDOW_DAYS,
        // Cut after the amount is compared, never before.
        limit: Number.POSITIVE_INFINITY,
        alsoPaidFrom,
        // Unread is not the same as none: the payment would be booked again.
        throwOnReadError: true,
      },
    )
  const ofAmount = (vouchers: SupplierVoucherCandidate[], amount: number) =>
    vouchers.filter((voucher) => Math.abs(voucher.ap_debit_amount - amount) <= AMOUNT_TOLERANCE)

  const found = await search(invoice)
  // whole_remainder: a voucher in kronor only, near enough to a foreign payment's booked value to settle it.
  const same = [...found.filter((voucher) => voucher.whole_remainder), ...ofAmount(found, plan.paymentAmount)]
  // A foreign payment is searched for in its own currency; one booked by
  // hand may state the kronor alone.
  const paidSek = plan.useCashEntry ? plan.input.amountSek : roundOre(plan.clearingSek - (plan.exchangeRateDifference ?? 0))
  if (!isLedgerCurrency(plan.invoice.currency) && paidSek !== undefined && paidSek > 0) {
    const inSek = { ...invoice, currency: 'SEK' as const, exchange_rate: null, total: paidSek, remaining_amount: paidSek }
    same.push(...ofAmount(await search(inSek), paidSek))
  }
  return [...new Map(same.map((voucher) => [voucher.journal_entry_id, voucher])).values()]
}

const accrualItems = (plan: SupplierSettlementPlan) =>
  (plan.invoice.items ?? []).filter(itemHasAccrual).sort((a, b) => ((a.id ?? '') < (b.id ?? '') ? -1 : 1))

const sortedDimensions = (dimensions: Record<string, string> | null | undefined) =>
  Object.entries(dimensions ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))

/**
 * What the two verifikat do not show, in words for the person who approves:
 * what the caller answered past, and the periodisering the registration sets up.
 */
function approverWarnings(plan: SupplierSettlementPlan, vouchers: SupplierVoucherCandidate[]): OperationWarning[] {
  const warnings: OperationWarning[] = []
  const rows = plan.overriddenBankRows.map((row) => [row.date, row.description].filter(Boolean).join(' '))
  const entries = vouchers.map((voucher) => `verifikat ${formatVoucher(voucher)} ${voucher.entry_date}`)
  if (rows.length + entries.length > 0) {
    const named = (bankRow: string) => [...rows.map((row) => `${bankRow} ${row}`), ...entries].join(', ')
    warnings.push({
      code: 'SI_PAID_DUPLICATE_OVERRIDDEN',
      message_sv: `Betalningen kan redan finnas: ${named('bankraden')}. Förslaget säger att det är en annan betalning. Stämmer inte det bokförs den två gånger.`,
      message_en: `This payment may already exist: ${named('the bank row')}. The proposal says that it is another payment. If that is wrong, it is booked twice.`,
    })
  }
  if (plan.beside) {
    warnings.push({
      code: 'SI_PAID_BESIDE_SAME_PAYMENT',
      message_sv: `Fakturan har redan en betalning på samma belopp och datum, verifikat ${plan.beside.voucher}. Det här bokför en till.`,
      message_en: `The invoice already holds a payment of the same amount and date, verifikat ${plan.beside.voucher}. This books another one.`,
    })
  }
  if (plan.registration.required && plan.registration.createsAccrualSchedules) {
    const spread = (account: string, to: string) =>
      accrualItems(plan).map((item) => `${account} ${item.account_number}, ${item.accrual_period_start} ${to} ${item.accrual_period_end}`).join('; ')
    warnings.push({
      code: 'SI_PAID_BOOKS_ACCRUALS',
      message_sv: `Fakturan periodiseras (${spread('konto', 'till')}). Periodiseringen läggs upp när fakturan bokförs, och månader som redan har börjat bokförs med egna verifikat.`,
      message_en: `The invoice is accrued (${spread('account', 'to')}). The schedule is set up when the invoice is booked, and months that have already begun are booked with verifikat of their own.`,
    })
  }
  return warnings
}

/** Everything the approver is shown that the approval must still find: both verifikat, what is left, and what was answered past. */
function proposalFingerprint(
  plan: SupplierSettlementPlan,
  rows: SupplierSettlementRows,
  vouchers: SupplierVoucherCandidate[],
): string {
  type Entry = {
    description: string
    lines: ReadonlyArray<{
      account_number: string
      debit_amount?: number | null
      credit_amount?: number | null
      line_description?: string | null
      dimensions?: Record<string, string> | null
    }>
  }
  const statedEntry = (date: string, { description, lines }: Entry) => [
    date,
    description,
    lines.map((l) => [
      l.account_number,
      l.debit_amount ?? 0,
      l.credit_amount ?? 0,
      l.line_description ?? null,
      sortedDimensions(l.dimensions),
    ]),
  ]
  const registration = plan.registration.required ? plan.registration : null
  const canonical = JSON.stringify({
    invoice: plan.invoice.id,
    // The title and the card name both.
    supplier: [plan.invoice.supplier_id, plan.invoice.supplier?.name ?? null],
    number: plan.invoice.supplier_invoice_number ?? null,
    remaining_after: plan.newRemaining,
    registration: registration && [
      statedEntry(registration.entry.entry_date, registration.entry),
      // The registration books the interim account: where the months go, when and how much, is on the rows.
      registration.createsAccrualSchedules &&
        accrualItems(plan).map((item) => [
          item.id ?? null,
          item.account_number,
          item.accrual_balance_account ?? null,
          item.accrual_period_start,
          item.accrual_period_end,
          item.line_total,
          sortedDimensions(item.dimensions),
        ]),
    ],
    payment: statedEntry(plan.paymentDate, rows),
    overridden: [...plan.overriddenBankRows.map((row) => row.id), ...vouchers.map((v) => v.journal_entry_id)].sort(),
    beside: plan.beside?.journal_entry_id ?? null,
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * A payment that failed after the registration it booked first: that
 * verifikat stands, so the proposal ends as failed_partial and names it. A
 * typed bookkeeping error would otherwise be answered as if nothing was booked.
 */
function failureAfterRegistration(failure: Failure): Failure {
  const registrationId = failure.details?.registration_journal_entry_id
  if (typeof registrationId !== 'string') return failure
  const posted = { registration_journal_entry_id: registrationId }
  const cause = failure.error
  if (!cause) return { ...failure, partialPostedIds: posted }
  const paymentId = cause instanceof BookkeepingDatabaseError ? cause.postedEntryId : undefined
  const entry = getErrorEntry(String((cause as { code?: unknown }).code)) ?? getErrorEntry(failure.code)
  return {
    ...failure,
    error: new PartialCommitError(
      `Fakturan är nu bokförd, men betalningen blev inte klar: ${getErrorMessage(cause, { context: 'invoice' })}`,
      { ...posted, ...(paymentId ? { journal_entry_id: paymentId } : {}) },
      cause,
      `The invoice is now booked, but the payment was not completed: ${entry?.message_en}`,
    ),
  }
}

/**
 * The agent's door: a dry run answers the verifikat the approval posts, and
 * refuses what the approval would refuse, so nothing is proposed that cannot
 * be approved. The proposal pins what the preview shows
 * (supplier-invoices.mark-paid's pinParams), and an approval that would book
 * anything else is refused (expectedFingerprint).
 */
export async function markSupplierInvoicePaid(
  ctx: OperationContext,
  supplierInvoiceId: string,
  input: SupplierSettlementInput,
  { dryRun, expectedFingerprint }: { dryRun: boolean; expectedFingerprint?: string },
): Promise<OperationOutcome<MarkSupplierInvoicePaidResult>> {
  const { supabase, companyId, userId } = ctx
  // As the dashboard doors read it: with its supplier and rows, which the
  // cash entry books from.
  const { data: read, error } = await supabase
    .from('supplier_invoices')
    .select('*, supplier:suppliers(id, name, supplier_type), items:supplier_invoice_items(*)')
    .eq('company_id', companyId)
    .eq('id', supplierInvoiceId)
    .maybeSingle()
  if (error) return { ok: false, code: 'UNKNOWN_ERROR', error, returnToPending: true }
  if (!read) return { ok: false, code: 'SI_NOT_FOUND' }

  const planned = await planStatedSupplierSettlement(ctx, read as unknown as SettleableSupplierInvoice, { ...input, proposal: true })
  if (!planned.ok) return planned
  const { plan } = planned

  // Kontantmetoden books the purchase at what was paid. Without the SEK the
  // booking falls back on the rate stored on the invoice, which nobody paid.
  if (plan.useCashEntry && !isLedgerCurrency(plan.invoice.currency) && input.amountSek === undefined) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: {
        issues: [{
          field: 'amount_sek',
          message: 'amount_sek (the SEK that left the payment account) is required when paying a non-SEK supplier invoice under kontantmetoden.',
        }],
        invoice_currency: plan.invoice.currency,
      },
    }
  }

  let vouchers: SupplierVoucherCandidate[]
  try {
    vouchers = await vouchersOfSamePayment(ctx, plan)
  } catch (error) {
    ctx.log.error('supplier payment stopped: a verifikat of the same payment could not be ruled out', error as Error)
    return { ok: false, code: 'UNKNOWN_ERROR', error, returnToPending: true }
  }
  if (vouchers.length > 0 && !input.force) {
    return {
      ok: false,
      code: 'SI_PAID_LIKELY_BOOKED',
      details: {
        vouchers: vouchers.map((v) => ({
          journal_entry_id: v.journal_entry_id,
          voucher: formatVoucher(v),
          entry_date: v.entry_date,
          description: v.description,
        })),
      },
    }
  }

  const built = await supplierSettlementRows(ctx, plan)
  if (!built.ok) return built
  const { rows } = built

  // What the engine refuses when it books, asked before anything is proposed
  // and before the registration a deferring company books first: a row below
  // zero (a kursdifferens larger than the debt), a date without a fiscal
  // year, and an account the chart cannot take.
  try {
    assertLinesWellFormed(rows.lines)
  } catch (error) {
    if (!isBookkeepingError(error)) throw error
    return { ok: false, code: (error as JournalLineNegativeAmountError).code, error }
  }
  const fiscalPeriodId = await fiscalPeriodForPreview(supabase, companyId, plan.paymentDate)
  if (fiscalPeriodId === null) {
    return { ok: false, code: 'INVOICE_PAID_NO_FISCAL_PERIOD', details: { payment_date: plan.paymentDate } }
  }
  const registrationLines = plan.registration.required ? plan.registration.entry.lines : []
  const added: string[] = []
  const unresolvable = await findUnresolvableAccounts(
    supabase,
    companyId,
    [...registrationLines, ...rows.lines].map((line) => line.account_number),
    added,
  )
  if (unresolvable.length > 0) {
    const error = new AccountsNotInChartError(unresolvable)
    return { ok: false, code: error.code, error }
  }

  const fingerprint = proposalFingerprint(plan, rows, vouchers)
  if (expectedFingerprint && expectedFingerprint !== fingerprint) {
    return { ok: false, code: 'SI_PAID_PROPOSAL_CHANGED', details: { supplier_invoice_id: plan.invoice.id } }
  }

  if (dryRun) {
    const { invoice } = plan
    const warnings = approverWarnings(plan, vouchers)
    const entry = await toEntryPreviewWithSeries(supabase, companyId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: plan.paymentDate,
      description: rows.description,
      source_type: rows.sourceType,
      source_id: invoice.id,
      lines: rows.lines,
    })
    return {
      ok: true,
      dryRun: true,
      preview: {
        supplier_invoice_id: invoice.id,
        supplier_invoice_number: invoice.supplier_invoice_number ?? null,
        arrival_number: invoice.arrival_number ?? null,
        supplier_name: invoice.supplier?.name ?? null,
        currency: invoice.currency,
        payment_date: plan.paymentDate,
        payment_amount: plan.paymentAmount,
        payment_account: plan.paymentAccount,
        remaining_after: plan.newRemaining,
        will_be_fully_paid: plan.newStatus === 'paid',
        ...(plan.registration.required
          ? { books_registration_first: true, registration_entry: plan.registration.entry }
          : {}),
        journal_entry: await withOpenedFiscalYear(supabase, companyId, entry),
        // Standard BAS accounts the chart lacks (2893 on the first private
        // payment, often): the engine adds them when it books, and the card says so.
        ...(added.length > 0 ? { will_activate_accounts: added } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        fingerprint,
      },
    }
  }

  const settled = await bookSupplierSettlement(ctx, { ...plan, chartVatTreatments: rows.chartVatTreatments }, actingAuditActor(userId))
  if (!settled.ok) return failureAfterRegistration(settled)
  return {
    ok: true,
    data: {
      supplier_invoice_id: supplierInvoiceId,
      status: settled.newStatus,
      paid_amount: settled.newPaidAmount,
      remaining_amount: settled.newRemaining,
      paid_at: settled.paidAt,
      journal_entry_id: settled.journalEntryId,
      registration_journal_entry_id:
        settled.registrationJournalEntryId ?? plan.invoice.registration_journal_entry_id ?? null,
    },
    ...(settled.warnings.length > 0 ? { warnings: settled.warnings } : {}),
  }
}
