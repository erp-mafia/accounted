/**
 * Expense claims (utlägg): out-of-pocket purchases booked against an
 * owner/employee liability, reimbursed later in payout batches.
 *
 * Registering a claim posts a verifikat immediately:
 *
 *   Debit  expense account        (gross − VAT)
 *   Debit  2641 Ingående moms     (VAT, when > 0)
 *   Credit liability              (gross)  2893 owner / 2820 employee / 2018 EF,
 *                                          or the person's own 28xx account
 *
 * With reverse_charge (a service bought abroad without VAT) the verifikat
 * also carries the fiktiv moms 2645 D / 2614 K and the 45xx D / 4598 K basis
 * pair.
 *
 * A payout batch reimburses N registered claims for ONE claimant in one bank
 * transfer:
 *
 *   Debit  liability              (batch total)
 *   Credit 19xx cash account      (batch total)
 *
 * Amounts are converted to SEK before booking; the original currency and
 * rate are stored on the claim as provenance (BFL: bokföring i redovisnings-
 * valutan). All rounding through roundOre.
 */

import { sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Currency } from '@/types'
import type { CreateJournalEntryInput, CreateJournalEntryLineInput } from '@/types'
import { fiscalPeriodForBooking, fiscalPeriodForPreview } from '@/lib/bookkeeping/booking-period'
import { bookedEntryOf } from '@/lib/bookkeeping/booked-entry-of'
import { readOrphanOutcome } from '@/lib/bookkeeping/cancel-orphaned-entry'
import { resolveReceiptVoucherSeries } from '@/lib/bookkeeping/receipt-voucher-series'
import { linkToJournalEntry } from '@/lib/core/documents/document-service'
import { UNDERLAG_COUNTS_CHUNK } from '@/lib/core/documents/underlag-counts'
import {
  claimInboxItemForEntry,
  readInboxItemBookingState,
  releaseInboxItemClaim,
} from '@/lib/documents/inbox-item-claim'
import { fetchExchangeRate } from '@/lib/currency/riksbanken'
import type { StandingClaimEntry } from '@/lib/operations/standing-claim-entry'
import { findPayslipLineForClaim } from '@/lib/salary/expense-claim-lines'
import type { PayslipLineForClaim } from '@/lib/salary/expense-claim-lines'
import { readLiveBankPaymentsForClaims, withExpenseClaimPayoutState, type ExpenseClaimPayoutState } from '@/lib/salary/expense-claim-payout-state'
import { invalidateRunCalculation, invalidateRunCalculationAgain } from '@/lib/salary/invalidate-calculation'
import { runNoLongerOpen, whileRunOpen } from '@/lib/salary/open-run'
import { roundOre, sumOre } from '@/lib/money'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { parseEntityType } from '@/lib/company/entity-type'
import { mayOweClaimantOn, resolveExpenseLiabilityAccount } from './payer'
import { readClaimantLiabilityAccount } from './claimant-liability-account'
import { findCardCashAccount } from '@/lib/cash-accounts/load-card-ledgers'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants'
import { PaidExpenseClaimStornoError } from '@/lib/bookkeeping/errors'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { mergeDimensionBags } from '@/lib/bookkeeping/dimension-resolver'
import { expenseClaimReverseChargeLines, type ExpenseClaimReverseCharge } from '@/lib/expenses/expense-claim-vat'
import { linkBasisColumns } from '@/lib/links/stamp'
import type { LinkBasisColumns } from '@/lib/links/link-basis'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { postingPort } from '@/lib/posting/port'
import { mappingVersion } from '@/lib/posting/mapping-version'
import type { BusinessEventDraft } from '@/lib/posting/types'
import type { SqlBusinessEventLink } from '@/lib/bookkeeping/business-event-link'
import { expensePayoutBusinessEvent, type PayoutClaimFacts } from '@/lib/bookkeeping/sql-posting-business-events'
import { chunk } from '@/lib/utils'
import { hintedRefusalCode } from '@/lib/errors/get-structured-error'
import { refuseWhenPairBooked } from '@/lib/operations/inbox-pair-guard'
import { dbError } from '@/lib/errors/db-error'

const log = createLogger('expenses/claims')

/**
 * Claim ids per PostgREST `.in()` read: ids travel in the GET query string,
 * and a gateway with the stock 8 KB header buffer answers a long one with 414
 * (#2395), so a payout's claims are read in slices of this size.
 */
const CLAIM_ID_READ_CHUNK = 100

/** Result (P&L) accounts, classes 3-8: the lines a claim-level bag tags. */
const RESULT_ACCOUNT_RE = /^[3-8]/

export interface ExpenseClaimRow {
  id: string
  company_id: string
  /** Who registered the claim. */
  user_id: string
  employee_id: string | null
  claimant_name: string
  description: string
  expense_date: string
  amount_sek: number
  vat_sek: number
  currency: string
  amount_in_currency: number | null
  exchange_rate: number | null
  expense_account: string
  liability_account: string
  document_id: string | null
  /** The receipt, where the row was read with it. */
  document?: { id: string; file_name: string } | null
  status: 'registered' | 'paid'
  journal_entry_id: string | null
  payout_batch_id: string | null
  created_at: string
}

export interface RegisterExpenseClaimInput {
  description: string
  expense_date: string
  /** Gross amount incl VAT, in `currency`. */
  amount: number
  /** Deductible VAT part of `amount`, in `currency`. */
  vat_amount: number
  currency: Currency
  /** Optional explicit rate; omitted → Riksbanken (cached) for expense_date. */
  exchange_rate?: number
  expense_account: string
  employee_id?: string
  /** Required when employee_id is absent (e.g. the owner's name). */
  claimant_name?: string
  /**
   * The 28xx account the person is owed on. Omitted: the one their latest
   * claim is on, else the account of their kind (claimant-liability-account.ts).
   */
  liability_account?: string
  document_id?: string
  inbox_item_id?: string
  /**
   * The employee's expense report this claim is registered from, and the
   * approval claim it is registered under: set by that approval only
   * (employee-expense-reports.ts). stillOnTime is the approval's own write
   * window (lib/salary/report-claim.ts), asked again right before the
   * verifikat is posted.
   */
  employee_expense_report?: { id: string; claimed_at: string; stillOnTime?: () => boolean }
  /**
   * Kostnadsställe/projekt ({sie_dim_no: code}) for the claim's cost lines:
   * the generated expense line, or with `lines` every result-account (class
   * 3-8) line, where the line's own bag wins per key. VAT, reverse-charge and
   * liability legs stay untagged, like every other producer.
   */
  dimensions?: Record<string, string>
  /**
   * Omvänd skattskyldighet on the generated lines (crm#1028): a service under
   * huvudregeln from a seller abroad that charged no VAT, so vat_amount is 0
   * and the fiktiv moms and the basis pair are added on the SEK amount
   * (expense-claim-vat.ts). Custom `lines` carry their own instead.
   */
  reverse_charge?: ExpenseClaimReverseCharge
  /**
   * Custom verifikat lines in claim currency (the advanced booking step:
   * reverse charge, templates, manual rows). When present they replace the
   * generated cost/VAT lines entirely. Must balance, and must contain
   * exactly one credit line on the liability account equal to `amount`.
   */
  lines?: ExpenseClaimLineInput[]
}

export interface ExpenseClaimLineInput {
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description?: string | null
  /** SIE dimension bag ({sie_dim_no: code}), carried onto the posted line. */
  dimensions?: Record<string, string>
}

export type RegisterExpenseClaimResult =
  /** lines: what its verifikat posted. */
  | { ok: true; claim: ExpenseClaimRow; lines: ExpenseClaimPlan['lines'] }
  | {
      ok: false
      code:
        | 'EMPLOYEE_NOT_FOUND'
        | 'CLAIMANT_REQUIRED'
        | 'RATE_UNAVAILABLE'
        | 'VAT_EXCEEDS_AMOUNT'
        | 'INVALID_LINES'
        | 'FISCAL_PERIOD_NOT_FOUND'
        | 'CLAIM_INSERT_FAILED'
        | 'COMPANY_NOT_FOUND'
        | 'LINK_WRITE_FAILED'
        | 'INBOX_ITEM_NOT_FOUND'
        | 'INBOX_ITEM_BOOKED'
        | 'INBOX_ITEM_PAIR_BOOKED'
      detail?: string
    }
  /** A row, or the cost account, is the account the claim itself is credited on (planExpenseClaim). */
  | { ok: false; code: 'LINE_ON_LIABILITY_ACCOUNT'; account: string; detail?: string }
  /** The liability_account asked for is not one this person can be owed on (mayOweClaimantOn). */
  | { ok: false; code: 'LIABILITY_ACCOUNT_NOT_ALLOWED'; account: string; detail?: string }
  /** An earlier claim of the same inbox item has a posted verifikat the item does not name (standingClaimEntryOfItem). */
  | { ok: false; code: 'VOUCHER_POSTED_NOT_LINKED'; details: StandingClaimEntry; detail?: string }
  /** The claim and its verifikat stand, but their underlag was not settled on them. */
  | { ok: false; code: 'INBOX_ITEM_NOT_SETTLED'; claim: ExpenseClaimRow; detail?: string }
  /** The booking failed and the books could not be asked whether it was posted: the claim is kept. */
  | { ok: false; code: 'KEPT_UNREAD'; claimId: string; detail?: string }

export type RegisterExpenseClaimFailure = Extract<RegisterExpenseClaimResult, { ok: false }>

/**
 * Everything registration decides before it writes: who the claimant is and
 * which liability account they are owed on, the SEK amounts, the fiscal year
 * and the verifikat lines. Reads only (the company, the employee, the fiscal
 * year, an exchange rate), so it is also the dry run of a registration.
 */
export interface ExpenseClaimPlan {
  claimantName: string
  employeeId: string | null
  liabilityAccount: string
  rate: number
  amountSek: number
  vatSek: number
  fiscalPeriodId: string
  /** The verifikat text, also each generated line's text. */
  entryDescription: string
  lines: CreateJournalEntryLineInput[]
}

export async function planExpenseClaim(
  supabase: SupabaseClient,
  companyId: string,
  input: RegisterExpenseClaimInput,
  options: { dryRun?: boolean } = {},
): Promise<{ ok: true; plan: ExpenseClaimPlan } | RegisterExpenseClaimFailure> {
  if (!input.lines && (input.vat_amount < 0 || input.vat_amount >= input.amount)) {
    return { ok: false, code: 'VAT_EXCEEDS_AMOUNT' }
  }
  if (input.reverse_charge && (input.lines || input.vat_amount !== 0)) {
    return { ok: false, code: 'INVALID_LINES', detail: 'reverse_charge books a receipt without VAT on the generated lines' }
  }

  // Resolve claimant + liability account. Entity type drives the owner
  // account, same resolver as the privately-paid supplier-invoice path:
  // AB owners are creditors (2893), enskild firma owners make egna
  // insättningar (2018); employees are 2820 regardless of entity type.
  // A person may be owed on a 28xx account of their own instead.
  // A failed read throws, as the account read below does: read as no company
  // or no employee, the claim would be refused for a reason that is not true.
  const { data: company, error: companyError } = await supabase
    .from('companies')
    .select('entity_type')
    .eq('id', companyId)
    .maybeSingle()
  if (companyError) throw dbError(companyError, 'Failed to read the company')
  if (!company?.entity_type) return { ok: false, code: 'COMPANY_NOT_FOUND' }
  const formLiability = resolveExpenseLiabilityAccount(
    parseEntityType(company.entity_type),
    input.employee_id ? 'employee' : 'owner',
  )
  let claimantName = input.claimant_name?.trim() ?? ''
  let employeeId: string | null = null
  if (input.employee_id) {
    const { data: emp, error: empError } = await supabase
      .from('employees')
      .select('id, first_name, last_name')
      .eq('id', input.employee_id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (empError) throw dbError(empError, 'Failed to read the employee')
    if (!emp) return { ok: false, code: 'EMPLOYEE_NOT_FOUND' }
    employeeId = emp.id
    // The employee row is the authority: a caller must not be able to pair
    // one employee_id with another person's name, which would book 2820 for
    // the employee while payout lists and descriptions name someone else.
    claimantName = `${emp.first_name} ${emp.last_name}`.trim()
  }
  if (!claimantName) return { ok: false, code: 'CLAIMANT_REQUIRED' }

  let liability: string = input.liability_account ?? formLiability
  // A company card's ledger holds the debt to its issuer: with a person's
  // utlägg on it, its saldo no longer meets the card statement.
  if (
    !mayOweClaimantOn(liability, formLiability) ||
    (liability !== formLiability && (await findCardCashAccount(supabase, companyId, liability)))
  ) {
    return { ok: false, code: 'LIABILITY_ACCOUNT_NOT_ALLOWED', account: liability }
  }
  // The accounts this person's debts stand on: the usual one of their kind, and their own.
  const personsAccounts = new Set<string>([formLiability, liability])
  if (!input.liability_account || input.lines) {
    const usual = await readClaimantLiabilityAccount(
      supabase,
      companyId,
      { employee_id: employeeId, claimant_name: claimantName },
      formLiability,
    )
    personsAccounts.add(usual)
    // Lines written out by the caller credit the debt themselves: the
    // person's usual account only when that is where they put it. With the
    // account named as well, the read only says where no other row may stand.
    if (
      !input.liability_account &&
      (!input.lines || input.lines.some((l) => l.account_number === usual && (l.credit_amount || 0) > 0))
    ) {
      liability = usual
    }
  }

  // The claim credits its liability account itself, once and with the whole
  // amount, and the payout debits the same amount. Another row on that account
  // moves what the books owe the person away from what they are paid: a cost
  // row for the whole amount cancels the credit, and nothing is booked at all.
  // So does a row on another account the person is owed on (2893 beside their
  // own 2894). Lines that credit only such an account have put the claim on
  // the wrong one, which the check of the liability line below says.
  const rowsOn = (account: string) => input.lines?.filter((l) => l.account_number === account).length ?? 0
  const taken = [...personsAccounts].find((account) => {
    if (!input.lines) return input.expense_account === account
    return account === liability ? rowsOn(account) > 1 : rowsOn(account) > 0 && rowsOn(liability) > 0
  })
  if (taken) return { ok: false, code: 'LINE_ON_LIABILITY_ACCOUNT', account: taken }

  // Custom lines: validate in claim currency before any conversion.
  if (input.lines) {
    const lines = input.lines
    if (lines.length < 2 || lines.length > 20) {
      return { ok: false, code: 'INVALID_LINES', detail: 'line count' }
    }
    for (const line of lines) {
      const debit = line.debit_amount || 0
      const credit = line.credit_amount || 0
      if (!ACCOUNT_NUMBER_RE.test(line.account_number)) {
        return { ok: false, code: 'INVALID_LINES', detail: `account ${line.account_number}` }
      }
      if (debit < 0 || credit < 0 || (debit > 0) === (credit > 0)) {
        return { ok: false, code: 'INVALID_LINES', detail: 'each line needs exactly one side' }
      }
    }
    if (!lineBalance(lines).balanced) {
      return { ok: false, code: 'INVALID_LINES', detail: 'unbalanced' }
    }
    // The payout flow reimburses claim.amount_sek from the liability account,
    // so the verifikat must carry exactly that credit: one line, right
    // account, right amount.
    const liabilityLines = lines.filter((l) => l.account_number === liability && (l.credit_amount || 0) > 0)
    if (liabilityLines.length !== 1 || Math.abs((liabilityLines[0].credit_amount || 0) - input.amount) > 0.005) {
      return { ok: false, code: 'INVALID_LINES', detail: `liability line must credit ${liability} with the gross amount` }
    }
  }

  // Convert to SEK. The claim total is gross; VAT converts at the same rate
  // so the split stays internally consistent to the öre.
  let rate = 1
  if (input.currency !== 'SEK') {
    if (input.exchange_rate && input.exchange_rate > 0) {
      rate = input.exchange_rate
    } else {
      // A dry run reads the rate without the client, so the rate cache is
      // not written either.
      const fetched = await fetchExchangeRate(
        input.currency,
        new Date(input.expense_date),
        options.dryRun ? undefined : supabase,
      )
      if (!fetched) return { ok: false, code: 'RATE_UNAVAILABLE' }
      rate = fetched.rate
    }
  }
  const amountSek = sekOfForeign(input.amount, rate)
  // With custom lines the claim's displayed VAT is the actually debited
  // 2641 side (reverse-charge 2614/2645 pairs net to zero and stay out).
  const vatSek = input.lines
    ? sumOre(
        input.lines
          .filter((l) => l.account_number.startsWith('2641'))
          .map((l) => sekOfForeign(l.debit_amount || 0, rate)),
      )
    : sekOfForeign(input.vat_amount, rate)
  const netSek = roundOre(amountSek - vatSek)

  const findPeriod = options.dryRun ? fiscalPeriodForPreview : fiscalPeriodForBooking
  const fiscalPeriodId = await findPeriod(supabase, companyId, input.expense_date)
  if (fiscalPeriodId === null) return { ok: false, code: 'FISCAL_PERIOD_NOT_FOUND' }

  const desc = `Utlägg: ${input.description} (${claimantName})`

  if (input.lines) {
    // Convert each custom line at the claim rate; the per-line öre rounding
    // can leave a residual, which lands on the largest non-liability line so
    // the liability credit stays exactly amount_sek (the payout contract).
    // Decided before the claim row is written, so a refusal here leaves no
    // orphan row behind.
    const converted = input.lines.map((l) => ({
      account_number: l.account_number,
      debit_amount: (l.debit_amount || 0) > 0 ? sekOfForeign(l.debit_amount, rate) : 0,
      credit_amount:
        l.account_number === liability
          ? amountSek
          : (l.credit_amount || 0) > 0
            ? sekOfForeign(l.credit_amount, rate)
            : 0,
      line_description: l.line_description?.trim() || desc,
      // The claim-level bag defaults the cost lines only; without one the
      // line's own bag passes through exactly as before.
      dimensions:
        input.dimensions && RESULT_ACCOUNT_RE.test(l.account_number)
          ? mergeDimensionBags(input.dimensions, l.dimensions)
          : l.dimensions,
    }))
    const residual = roundOre(
      sumOre(converted.map((l) => l.debit_amount)) - sumOre(converted.map((l) => l.credit_amount)),
    )
    if (residual !== 0) {
      const target = converted
        .filter((l) => l.account_number !== liability)
        .sort((a, b) => (b.debit_amount + b.credit_amount) - (a.debit_amount + a.credit_amount))[0]
      if (!target) return { ok: false, code: 'INVALID_LINES', detail: 'no adjustable line' }
      if (target.debit_amount > 0) target.debit_amount = roundOre(target.debit_amount - residual)
      else target.credit_amount = roundOre(target.credit_amount + residual)
      if (target.debit_amount < 0 || target.credit_amount < 0) {
        return { ok: false, code: 'INVALID_LINES', detail: 'rounding residual exceeds line' }
      }
    }
    return {
      ok: true,
      plan: {
        claimantName,
        employeeId,
        liabilityAccount: liability,
        rate,
        amountSek,
        vatSek,
        fiscalPeriodId,
        entryDescription: desc,
        lines: converted.map((l) => ({
          account_number: l.account_number,
          debit_amount: l.debit_amount,
          credit_amount: l.credit_amount,
          line_description: l.line_description,
          ...(l.dimensions ? { dimensions: l.dimensions } : {}),
          ...(input.currency !== 'SEK' && l.account_number === liability
            ? { currency: input.currency, amount_in_currency: roundOre(input.amount), exchange_rate: rate }
            : {}),
        })),
      },
    }
  }

  const lines: CreateJournalEntryLineInput[] = [
    {
      account_number: input.expense_account,
      debit_amount: netSek,
      credit_amount: 0,
      line_description: desc,
      ...(input.dimensions && Object.keys(input.dimensions).length > 0
        ? { dimensions: input.dimensions }
        : {}),
      ...(input.currency !== 'SEK'
        ? {
            currency: input.currency,
            amount_in_currency: roundOre(input.amount - input.vat_amount),
            exchange_rate: rate,
          }
        : {}),
    },
  ]
  if (vatSek > 0) {
    lines.push({
      account_number: '2641',
      debit_amount: vatSek,
      credit_amount: 0,
      line_description: `Ingående moms, ${desc}`,
    })
  }
  if (input.reverse_charge) {
    // The cost account's chart row decides whether it reports ruta 20-24
    // itself, read as the declaration reads it.
    const { data: costRow, error: costRowError } = await supabase
      .from('chart_of_accounts')
      .select('default_vat_treatment, default_vat_rate')
      .eq('company_id', companyId)
      .eq('account_number', input.expense_account)
      .maybeSingle()
    if (costRowError) throw new Error(`Failed to read account ${input.expense_account}: ${costRowError.message}`)
    const reverseChargeLines = expenseClaimReverseChargeLines(amountSek, input.reverse_charge, input.expense_account, costRow)
    if (!reverseChargeLines) {
      return {
        ok: false,
        code: 'INVALID_LINES',
        detail: `expense_account ${input.expense_account} reports its own VAT box, which does not match reverse_charge ${input.reverse_charge}: use an ordinary cost account`,
      }
    }
    lines.push(...reverseChargeLines)
  }
  lines.push({
    account_number: liability,
    debit_amount: 0,
    credit_amount: amountSek,
    line_description: desc,
  })

  return {
    ok: true,
    plan: {
      claimantName,
      employeeId,
      liabilityAccount: liability,
      rate,
      amountSek,
      vatSek,
      fiscalPeriodId,
      entryDescription: desc,
      lines,
    },
  }
}

/**
 * The business event of a registered claim (kind expense.claimed), for the
 * posting port: recorded while POSTING_EVENTS is shadow or strict, never
 * built while it is off. Pure. The claimant is a party only as an employee
 * (type and id); an owner's claim names nobody, the claim row carries the
 * name.
 */
export function expenseClaimBusinessEvent(
  claimId: string,
  input: RegisterExpenseClaimInput,
  plan: ExpenseClaimPlan,
  linkBasis: LinkBasisColumns,
): BusinessEventDraft {
  return {
    kind: 'expense.claimed',
    category: null,
    occurredOn: input.expense_date,
    subject: { type: 'expense_claim', id: claimId },
    party: plan.employeeId ? { type: 'employee', id: plan.employeeId } : null,
    currency: input.currency,
    amount: Math.abs(input.amount),
    amountSek: Math.abs(plan.amountSek),
    taxAmounts: plan.vatSek > 0 ? [{ tax: 'vat', treatment: null, amount_sek: plan.vatSek }] : [],
    evidence: {
      document_id: input.document_id,
      inbox_item_id: input.inbox_item_id,
      link_basis: linkBasis.link_basis,
      link_evidence: linkBasis.link_evidence ?? undefined,
    },
    pendingOperationId: linkBasis.link_evidence?.pending_operation_id ?? null,
    // The generated lines are this module's rules; a person's own lines are no automatic kontering.
    mappingVersion: input.lines ? null : mappingVersion('expenseClaim'),
    jurisdiction: 'SE',
  }
}

/**
 * The business event of a claim's removal: the storno of its verifikat
 * (kind ledger.storno, linked with role reversal). Pure.
 */
export function expenseClaimRemovalBusinessEvent(
  claimId: string,
  occurredOn: string,
  linkBasis: LinkBasisColumns,
): BusinessEventDraft {
  return {
    kind: 'ledger.storno',
    occurredOn,
    subject: { type: 'expense_claim', id: claimId },
    evidence: { link_basis: linkBasis.link_basis, link_evidence: linkBasis.link_evidence ?? undefined },
    pendingOperationId: linkBasis.link_evidence?.pending_operation_id ?? null,
    jurisdiction: 'SE',
  }
}

/**
 * The receipt a claim's verifikat carries. A claim that settles an inbox item
 * carries that item's own document, as every door that books an inbox item
 * links it (book-direct, the voucher, the supplier invoice); document_id is
 * the receipt of a claim without one, or of an item that holds no document.
 * Pure: the dry run and the registration answer the same receipt.
 */
export function claimReceiptDocumentId(
  input: Pick<RegisterExpenseClaimInput, 'document_id'>,
  inboxItemDocumentId: string | null | undefined,
): string | undefined {
  return inboxItemDocumentId ?? input.document_id
}

export async function registerExpenseClaim(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  registration: RegisterExpenseClaimInput,
): Promise<RegisterExpenseClaimResult> {
  const planned = await planExpenseClaim(supabase, companyId, registration)
  if (!planned.ok) return planned
  const { plan } = planned

  // The inbox item this claim settles must not be booked already: the stamp
  // below used to overwrite any pointer, so registering the same underlag
  // twice left two posted verifikat (accounted#14). A pointer at a reversed
  // verifikat (a booking this claim replaces) is stale and is replaced.
  let replacesEntryId: string | null = null
  let inboxDocumentId: string | null = null
  if (registration.inbox_item_id) {
    const booking = await readInboxItemBookingState(supabase, companyId, registration.inbox_item_id)
    if (booking.state === 'error') return { ok: false, code: 'CLAIM_INSERT_FAILED', detail: booking.error.message }
    if (booking.state === 'missing') return { ok: false, code: 'INBOX_ITEM_NOT_FOUND' }
    if (booking.state === 'booked') return { ok: false, code: 'INBOX_ITEM_BOOKED' }
    replacesEntryId = booking.replaces
    inboxDocumentId = booking.document_id ?? null
    // The other half of this purchase is booked already (one purchase was booked twice, as
    // utlägg, from the invoice and from the receipt of the same mail): refused before anything is written.
    const pairBooked = await refuseWhenPairBooked(supabase, companyId, registration.inbox_item_id)
    // So is an earlier registration of the item that stopped after its verifikat was posted.
    if (pairBooked?.code === 'VOUCHER_POSTED_NOT_LINKED') {
      return { ok: false, code: 'VOUCHER_POSTED_NOT_LINKED', details: pairBooked.details, detail: pairBooked.messageSv }
    }
    if (pairBooked) return { ok: false, code: 'INBOX_ITEM_PAIR_BOOKED', detail: pairBooked.messageSv }
  }
  // The item's document is the receipt, so a caller that sends only
  // inbox_item_id still gets the underlag onto the verifikat (crm#2018).
  const input: RegisterExpenseClaimInput = {
    ...registration,
    document_id: claimReceiptDocumentId(registration, inboxDocumentId),
  }

  // Claim row first, then the verifikat with source_id pointing back at it;
  // a failed booking removes the orphan row again.
  const { data: claim, error: insertError } = await supabase
    .from('expense_claims')
    .insert({
      company_id: companyId,
      user_id: userId,
      employee_id: plan.employeeId,
      claimant_name: plan.claimantName,
      description: input.description,
      expense_date: input.expense_date,
      amount_sek: plan.amountSek,
      vat_sek: plan.vatSek,
      currency: input.currency,
      amount_in_currency: input.currency === 'SEK' ? null : roundOre(input.amount),
      exchange_rate: input.currency === 'SEK' ? null : plan.rate,
      expense_account: input.expense_account,
      liability_account: plan.liabilityAccount,
      document_id: input.document_id ?? null,
      metadata: {
        inbox_item_id: input.inbox_item_id ?? null,
        ...(input.employee_expense_report
          ? {
              employee_expense_report_id: input.employee_expense_report.id,
              employee_expense_report_claimed_at: input.employee_expense_report.claimed_at,
            }
          : {}),
      },
      status: 'registered',
    })
    .select('*')
    .single()
  if (insertError || !claim) {
    return { ok: false, code: 'CLAIM_INSERT_FAILED', detail: insertError?.message }
  }

  // A claim whose receipt is typed as one takes the receipts series when the
  // company has one (receipt-voucher-series.ts: no pick and no bank account
  // here, so the receipt is the first step that can apply); otherwise the
  // engine's per-type default.
  const voucherSeries = await resolveReceiptVoucherSeries(supabase, companyId, {
    documentIds: [input.document_id],
    inboxItemIds: [input.inbox_item_id],
  })
  const entryInput: CreateJournalEntryInput = {
    fiscal_period_id: plan.fiscalPeriodId,
    entry_date: input.expense_date,
    description: plan.entryDescription,
    source_type: 'expense_claim',
    source_id: claim.id,
    lines: plan.lines,
    ...(voucherSeries ? { voucher_series: voucherSeries } : {}),
  }

  const removeUnpostedClaim = async () => {
    const { error: undoError } = await supabase.from('expense_claims').delete().eq('id', claim.id).eq('company_id', companyId)
    if (undoError) {
      log.error('expense claim row left without a verifikat: its removal failed', new Error(undoError.message), { claim_id: claim.id })
    }
  }
  // An approval of an employee's report posts only inside its own write
  // window: past it the approval's claim on the report may have lapsed, and
  // the row is taken out again instead of posted.
  if (input.employee_expense_report?.stillOnTime?.() === false) {
    await removeUnpostedClaim()
    return { ok: false, code: 'CLAIM_INSERT_FAILED', detail: 'the approval ran out of time before its verifikat was posted' }
  }

  let journalEntryId: string | null
  try {
    // Posting port (step 2): the engine gets entryInput unchanged; while
    // POSTING_EVENTS is shadow or strict the expense.claimed event is
    // recorded first and linked to the draft before a number is drawn.
    const entry = await postingPort.postJournalEntry({
      supabase,
      companyId,
      userId,
      // Built only while the port is on: off, the call is the one it was.
      event: () => expenseClaimBusinessEvent(claim.id as string, input, plan, linkBasisColumns('user_created')),
      input: entryInput,
    })
    journalEntryId = entry.id
  } catch (err) {
    // The engine can throw after the verifikat was posted, so the books are
    // asked before the claim goes. Posted, the registration goes on with it.
    try {
      journalEntryId = (await bookedEntryOf(supabase, companyId, 'expense_claim', claim.id as string))?.id ?? null
    } catch (lookupError) {
      log.error('expense claim kept: whether its verifikat was posted could not be read', lookupError as Error, {
        claim_id: claim.id,
        booking_error: err instanceof Error ? err.message : String(err),
      })
      return { ok: false, code: 'KEPT_UNREAD', claimId: claim.id as string, detail: `claim ${claim.id}: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (!journalEntryId) {
      await removeUnpostedClaim()
      throw err
    }
    log.warn('expense claim booked although its booking threw', {
      claim_id: claim.id,
      journal_entry_id: journalEntryId,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  const { data: linked, error: linkError } = await supabase
    .from('expense_claims')
    .update({ journal_entry_id: journalEntryId })
    .eq('id', claim.id)
    .eq('company_id', companyId)
    .select('id')
  // A claim registered from an employee's report whose row is gone by now
  // (its approval lapsed while the verifikat was posted) is answered like a
  // link that failed: the verifikat stands without its claim.
  const rowGone = !linkError && Boolean(input.employee_expense_report) && !(linked as unknown[] | null)?.length
  if (linkError || rowGone) {
    // The verifikat is posted and immutable; without the back-link the claim
    // cannot be storno-deleted or paid out safely, so surface it loudly.
    return {
      ok: false,
      code: 'LINK_WRITE_FAILED',
      detail: `claim ${claim.id} posted as entry ${journalEntryId}: ${linkError?.message ?? 'the claim row is gone'}`,
    }
  }

  // Settle the inbox item with a compare-and-set on the value read above.
  // Two registrations that both passed that read each posted a verifikat;
  // the loser takes its claim back out (storno of its verifikat, the row
  // removed) before it attaches anything, so the receipt stays on the
  // winner's verifikat. "Processed" is derived from created_journal_entry_id;
  // the status column only tracks the extraction pipeline.
  if (input.inbox_item_id) {
    const itemClaim = await claimInboxItemForEntry(supabase, companyId, input.inbox_item_id, journalEntryId, {
      expected: replacesEntryId,
    })
    if (itemClaim.status === 'unsettled') {
      // Nobody is known to hold the receipt: the claim and its verifikat may
      // be its only booking, so nothing is taken back on a guess.
      return {
        ok: false,
        code: 'INBOX_ITEM_NOT_SETTLED',
        claim: { ...(claim as ExpenseClaimRow), journal_entry_id: journalEntryId },
        detail: `claim ${claim.id} posted as entry ${journalEntryId}, its inbox item was not settled: ${itemClaim.error.message}`,
      }
    }
    if (itemClaim.status !== 'claimed') {
      if (itemClaim.status === 'failed') {
        await releaseInboxItemClaim(supabase, companyId, input.inbox_item_id, journalEntryId, replacesEntryId)
      }
      const undone: DeleteExpenseClaimResult = await deleteExpenseClaim(
        supabase,
        companyId,
        userId,
        claim.id as string,
      ).catch((err: unknown) => ({
        ok: false as const,
        code: 'DELETE_FAILED' as const,
        detail: err instanceof Error ? err.message : String(err),
      }))
      if (!undone.ok) {
        log.error('expense claim lost its inbox item but could not be removed (manual storno needed)', new Error(undone.code), {
          claim_id: claim.id,
          journal_entry_id: journalEntryId,
          inbox_item_id: input.inbox_item_id,
          detail: undone.detail,
        })
        if ((await readOrphanOutcome(supabase, companyId, journalEntryId)) === 'stands') {
          return {
            ok: false,
            code: 'INBOX_ITEM_NOT_SETTLED',
            claim: { ...(claim as ExpenseClaimRow), journal_entry_id: journalEntryId },
            detail: `claim ${claim.id} posted as entry ${journalEntryId}, its inbox item was not won and the claim could not be removed`,
          }
        }
      }
      return itemClaim.status === 'taken'
        ? { ok: false, code: 'INBOX_ITEM_BOOKED' }
        : { ok: false, code: 'CLAIM_INSERT_FAILED', detail: itemClaim.error.message }
    }
  }

  // Attach the receipt to the verifikat, best-effort: the booking above is
  // the legally significant part.
  if (input.document_id) {
    try {
      const { data: doc, error: docError } = await supabase
        .from('document_attachments')
        .select('journal_entry_id, user_id, storage_path, file_name, file_size_bytes, mime_type, sha256_hash, uploaded_by, upload_source')
        .eq('id', input.document_id)
        .eq('company_id', companyId)
        .maybeSingle()
      if (docError) throw docError
      const anchoredTo = (doc?.journal_entry_id as string | null) ?? null
      if (doc && anchoredTo === null) {
        // The claim's verifikat was booked from this receipt.
        await linkToJournalEntry(supabase, companyId, input.document_id, journalEntryId, linkBasisColumns('user_created'))
      } else if (doc && anchoredTo !== journalEntryId) {
        // Anchored to another verifikat (typically a stornoed booking that
        // this claim replaces). BFL 5 kap 6 § forbids re-pointing an anchored
        // document, so reference the same stored file from a new attachment
        // row instead of stealing the old one.
        const { data: copy, error: copyError } = await supabase
          .from('document_attachments')
          .insert({
            company_id: companyId,
            user_id: doc.user_id,
            storage_path: doc.storage_path,
            file_name: doc.file_name,
            file_size_bytes: doc.file_size_bytes,
            mime_type: doc.mime_type,
            sha256_hash: doc.sha256_hash,
            uploaded_by: doc.uploaded_by,
            upload_source: doc.upload_source,
            journal_entry_id: journalEntryId,
            ...linkBasisColumns('user_created'),
          })
          .select('id')
          .single()
        if (copyError || !copy) {
          throw new Error(copyError?.message ?? 'attachment copy insert failed')
        }
        await supabase
          .from('expense_claims')
          .update({ document_id: copy.id })
          .eq('id', claim.id)
          .eq('company_id', companyId)
      }
    } catch (err) {
      log.warn('expense claim receipt could not be attached to the verifikat', {
        claim_id: claim.id,
        document_id: input.document_id,
        journal_entry_id: journalEntryId,
        error: (err as { message?: string } | null)?.message ?? String(err),
      })
    }
  }

  return {
    ok: true,
    claim: { ...(claim as ExpenseClaimRow), journal_entry_id: journalEntryId },
    lines: plan.lines,
  }
}

export interface ListExpenseClaimsOptions {
  status?: 'registered' | 'paid'
}

/** A claim as the register lists it: the row and whether it still waits for a payout. */
export type ListedExpenseClaim = ExpenseClaimRow & ExpenseClaimPayoutState

/**
 * A claim registered without a receipt gets it on its verifikat, the one place
 * to add it later; document_id is only written at registration. The first file
 * attached there is then the claim's receipt, so the register stops saying it
 * is missing. A struck link and an older version are not the verifikat's underlag.
 */
async function withVerifikatReceipts(
  supabase: SupabaseClient,
  companyId: string,
  claims: ExpenseClaimRow[],
): Promise<ExpenseClaimRow[]> {
  const entryIds = claims.flatMap((claim) => (!claim.document_id && claim.journal_entry_id ? [claim.journal_entry_id] : []))
  if (entryIds.length === 0) return claims
  let attached: { id: string; file_name: string; journal_entry_id: string }[][]
  try {
    attached = await Promise.all(
      chunk([...new Set(entryIds)], UNDERLAG_COUNTS_CHUNK).map((ids) =>
        fetchAllRows<{ id: string; file_name: string; journal_entry_id: string }>(({ from, to }) =>
          supabase
            .from('document_attachments')
            .select('id, file_name, journal_entry_id')
            .eq('company_id', companyId)
            .eq('is_current_version', true)
            .is('link_struck_at', null)
            .in('journal_entry_id', ids)
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to),
        ),
      ),
    )
  } catch (lookupError) {
    // The register is worth more than the marker: the claims are shown without it.
    log.warn('receipts on the verifikat of claims could not be read', {
      company_id: companyId,
      cause: lookupError instanceof Error ? lookupError.message : String(lookupError),
    })
    return claims
  }
  const receiptOf = new Map<string, { id: string; file_name: string }>()
  for (const { id, file_name, journal_entry_id } of attached.flat()) {
    if (!receiptOf.has(journal_entry_id)) receiptOf.set(journal_entry_id, { id, file_name })
  }
  return claims.map((claim) =>
    !claim.document_id && claim.journal_entry_id && receiptOf.has(claim.journal_entry_id)
      ? { ...claim, document: receiptOf.get(claim.journal_entry_id) }
      : claim,
  )
}

/**
 * The register, newest expense first. Each claim says whether it waits for a
 * payout and, when it is on a payslip instead, which salary run repays it
 * (lib/salary/expense-claim-payout-state.ts), so no reader of the list
 * decides that from the status alone.
 */
export async function listExpenseClaims(
  supabase: SupabaseClient,
  companyId: string,
  options: ListExpenseClaimsOptions = {},
): Promise<ListedExpenseClaim[]> {
  // Paged, id as the unique tiebreaker: the register used to end at 1,000.
  const claims = await fetchAllRows<ExpenseClaimRow>(({ from, to }) => {
    let query = supabase
      .from('expense_claims')
      .select('*, document:document_attachments(id, file_name), batch:expense_payout_batches(id, payout_date, journal_entry_id), entry:journal_entries!expense_claims_journal_entry_id_fkey(status)')
      .eq('company_id', companyId)
      .order('expense_date', { ascending: false })
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
    if (options.status) query = query.eq('status', options.status)
    return query.range(from, to)
  }).catch((error: Error) => {
    throw new Error(`Failed to list expense claims: ${error.message}`)
  })
  return withExpenseClaimPayoutState(supabase, companyId, await withVerifikatReceipts(supabase, companyId, claims))
}

export type DeleteExpenseClaimResult =
  | { ok: true; reversal_entry_id: string | null }
  /** Paid out while its removal reversed its verifikat: the claim and its payout stand, the storno too. */
  | { ok: false; code: 'PAID_MEANWHILE'; reversal_entry_id: string | null; detail?: string }
  | {
      ok: false
      code: 'NOT_FOUND' | 'ALREADY_PAID' | 'ON_PAYSLIP' | 'IN_BANK_PAYMENT' | 'DELETE_FAILED'
      detail?: string
    }

type ClaimRemovalRefusal = Extract<DeleteExpenseClaimResult, { ok: false }>

/**
 * findPayslipLineForClaim throws on a failed query, while deleteExpenseClaim
 * declares a result contract. Fold the throw into that contract once, here,
 * so a caller that only inspects the result cannot miss a failed lookup.
 */
async function lookupPayslipLine(
  supabase: SupabaseClient,
  companyId: string,
  claimId: string,
): Promise<{ ok: true; payslip: PayslipLineForClaim | null } | ClaimRemovalRefusal> {
  try {
    return { ok: true, payslip: await findPayslipLineForClaim(supabase, companyId, claimId) }
  } catch (error) {
    return {
      ok: false,
      code: 'DELETE_FAILED',
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Takes the register row out while it is still registered. A payout can mark
 * the claim paid after Ta bort read it, and deleting it then would leave the
 * payout with nothing it paid. A row that is gone already was removed by
 * another call of the same: done.
 */
async function deleteRegisteredRow(
  supabase: SupabaseClient,
  companyId: string,
  claimId: string,
): Promise<{ outcome: 'gone' | 'paid' } | { outcome: 'failed'; error: { message: string } }> {
  const { data, error } = await supabase
    .from('expense_claims')
    .delete()
    .eq('id', claimId)
    .eq('company_id', companyId)
    .eq('status', 'registered')
    .select('id')
  if (error) return { outcome: 'failed', error }
  if ((data as unknown[] | null)?.length) return { outcome: 'gone' }
  const { data: left, error: readError } = await supabase
    .from('expense_claims')
    .select('status')
    .eq('id', claimId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (readError) return { outcome: 'failed', error: readError }
  if (!left) return { outcome: 'gone' }
  if (left.status === 'paid') return { outcome: 'paid' }
  return { outcome: 'failed', error: { message: `claim ${claimId} is registered and was not deleted` } }
}

/**
 * Remove a registered claim. The booked verifikat is never deleted: it is
 * reversed with a storno entry (BFL 5 kap 5 §), then the register row goes.
 * The receipt stays linked to the original entry, so the 7-year archive is
 * untouched. Paid claims are refused: undo the payout first.
 */
export async function deleteExpenseClaim(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  claimId: string,
): Promise<DeleteExpenseClaimResult> {
  const { data: claim, error } = await supabase
    .from('expense_claims')
    .select('id, status, journal_entry_id')
    .eq('id', claimId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return { ok: false, code: 'DELETE_FAILED', detail: error.message }
  if (!claim) return { ok: false, code: 'NOT_FOUND' }
  if (claim.status === 'paid') return { ok: false, code: 'ALREADY_PAID' }

  // Held by a bank payment (migration 20261213235400): the database refuses
  // the delete, so refuse before the storno rather than after it.
  try {
    const payment = (await readLiveBankPaymentsForClaims(supabase, companyId, [claimId])).get(claimId)
    if (payment) {
      return { ok: false, code: 'IN_BANK_PAYMENT', detail: `claim ${claimId} is paid by bank payment ${payment.payment_order_id} (${payment.status})` }
    }
  } catch (lookupError) {
    return { ok: false, code: 'DELETE_FAILED', detail: lookupError instanceof Error ? lookupError.message : String(lookupError) }
  }

  // Scheduled on a payslip (#2331). The FK is ON DELETE RESTRICT, so the
  // database refuses while a line references the claim. A run that has left
  // draft has the line in its stored totals: refuse. On a draft run the line
  // goes first, before the storno, so a failure here leaves nothing half-done.
  const lookup = await lookupPayslipLine(supabase, companyId, claimId)
  if (!lookup.ok) return lookup
  const payslip = lookup.payslip
  if (payslip && payslip.run_status !== 'draft') {
    return {
      ok: false,
      code: 'ON_PAYSLIP',
      detail: `claim ${claimId} is on salary run ${payslip.salary_run_id} (${payslip.run_status})`,
    }
  }
  if (payslip) {
    const invalidated = await invalidateRunCalculation(supabase, companyId, { salaryRunId: payslip.salary_run_id })
    if (invalidated) return { ok: false, code: 'DELETE_FAILED', detail: invalidated.details.message }
    const { error: lineError } = await whileRunOpen(
      supabase.from('salary_line_items').delete().eq('id', payslip.line_id).eq('company_id', companyId),
    )
    if (lineError) {
      const status = runNoLongerOpen(lineError)
      if (status) {
        return { ok: false, code: 'ON_PAYSLIP', detail: `claim ${claimId} is on salary run ${payslip.salary_run_id} (${status})` }
      }
      return { ok: false, code: 'DELETE_FAILED', detail: lineError.message }
    }
    await invalidateRunCalculationAgain(supabase, companyId, { salaryRunId: payslip.salary_run_id })
  }

  let entryId = claim.journal_entry_id as string | null
  if (!entryId) {
    // journal_entry_id is NULL for two unrelated reasons and refusing both
    // left the second one unreachable. Either the back-link write failed and
    // the verifikat is still posted, or the verifikat was deleted and the FK
    // (ON DELETE SET NULL) cleared the column. journal_entries keeps the
    // reverse link, so let it decide: storno the entry that is still there,
    // hard-delete the row whose entry is gone. Nothing is orphaned either way.
    let sourced: Awaited<ReturnType<typeof bookedEntryOf>>
    try {
      sourced = await bookedEntryOf(supabase, companyId, 'expense_claim', claimId)
    } catch (sourcedError) {
      return { ok: false, code: 'DELETE_FAILED', detail: sourcedError instanceof Error ? sourcedError.message : String(sourcedError) }
    }

    if (!sourced) {
      const orphan = await deleteRegisteredRow(supabase, companyId, claimId)
      if (orphan.outcome === 'failed') return { ok: false, code: 'DELETE_FAILED', detail: orphan.error.message }
      if (orphan.outcome === 'paid') return { ok: false, code: 'ALREADY_PAID' }
      return { ok: true, reversal_entry_id: null }
    }
    entryId = sourced.id
  }
  // Retry safety: if a previous attempt posted the storno but failed to
  // delete the register row, the entry is already 'reversed' and
  // reverseEntry would refuse it (CannotReverseNonPostedError). Reuse the
  // existing reversal and finish the delete instead of dead-ending the row.
  const { data: entry, error: entryError } = await supabase
    .from('journal_entries')
    .select('status, reversed_by_id')
    .eq('id', entryId)
    .eq('company_id', companyId)
    .maybeSingle()
  // Unread, a storno already posted would read as none. Everything before
  // this is safe to run again (the payslip line is gone or never was).
  if (entryError) return { ok: false, code: 'DELETE_FAILED', detail: entryError.message }

  let reversalEntryId: string | null
  if (entry?.status === 'reversed') {
    reversalEntryId = entry.reversed_by_id ?? null
  } else {
    try {
      const reversal = await postingPort.reverseJournalEntry({
        supabase,
        companyId,
        userId,
        entryId,
        // The claim goes right after its verifikat, so the expense claim's
        // reversal hook, which refuses a storno of it while the claim stands,
        // lets this one through, unless the claim was paid out by now.
        options: { expenseClaimRemoval: true },
        event: () => expenseClaimRemovalBusinessEvent(claimId, todayIsoStockholm(), linkBasisColumns('user_created')),
        role: 'reversal',
      })
      reversalEntryId = reversal.id
    } catch (err) {
      if (err instanceof PaidExpenseClaimStornoError) return { ok: false, code: 'ALREADY_PAID' }
      throw err
    }
  }

  const removed = await deleteRegisteredRow(supabase, companyId, claimId)
  if (removed.outcome === 'paid') {
    log.error('expense claim paid out while its verifikat was reversed: its payout has to be reversed too', new Error('PAID_MEANWHILE'), {
      claim_id: claimId,
      journal_entry_id: entryId,
      reversal_entry_id: reversalEntryId,
    })
    return { ok: false, code: 'PAID_MEANWHILE', reversal_entry_id: reversalEntryId }
  }
  if (removed.outcome === 'failed') {
    const deleteError = removed.error
    // A bank payment took the claim after the check above: the database
    // refuses the delete (expense_claim_bank_payment_hold), and the payment
    // is refused when it is approved, since the claim's verifikat is
    // reversed. Ta bort again, once the payment is cancelled, finishes this.
    if (hintedRefusalCode(deleteError) === 'EXPENSE_CLAIM_IN_BANK_PAYMENT') {
      return { ok: false, code: 'IN_BANK_PAYMENT', detail: deleteError.message }
    }
    // The storno is already posted; report the register desync loudly rather
    // than pretending nothing happened.
    return { ok: false, code: 'DELETE_FAILED', detail: deleteError.message }
  }

  return { ok: true, reversal_entry_id: reversalEntryId }
}

export interface CreatePayoutBatchInput {
  claim_ids: string[]
  payout_date: string
  cash_account: string
  notes?: string
  /**
   * The unbooked bank transaction that IS this transfer. The RPC then requires
   * an SEK outflow of exactly the claims' total and links it to the verifikat
   * in the same transaction, so the row can never be booked a second time.
   */
  transaction_id?: string
}

export type CreatePayoutBatchFailureCode =
  | 'NO_CLAIMS'
  | 'CLAIMS_NOT_FOUND'
  | 'ALREADY_PAID'
  | 'MIXED_CLAIMANTS'
  | 'FISCAL_PERIOD_NOT_FOUND'
  | 'PERIOD_LOCKED'
  | 'ACCOUNT_NOT_IN_CHART'
  | 'INVALID_CASH_ACCOUNT'
  | 'FORBIDDEN'
  | 'TX_NOT_FOUND'
  | 'TX_ALREADY_BOOKED'
  | 'TX_CURRENCY'
  | 'TX_AMOUNT_MISMATCH'
  | 'ON_PAYSLIP'
  | 'IN_BANK_PAYMENT'
  | 'BATCH_INSERT_FAILED'

export type CreatePayoutBatchResult =
  | {
      ok: true
      batch_id: string
      journal_entry_id: string
      voucher_number: number | null
      total_sek: number
      claim_count: number
    }
  | {
      ok: false
      code: CreatePayoutBatchFailureCode
      detail?: string
      /** What the RPC names in its refusal: the claim, the account, the run. */
      details?: Record<string, unknown>
      /** The RPC's own error (a period-lock trigger, say), for the structured error mapping. */
      error?: unknown
    }

const PAYOUT_RPC_CODES: ReadonlySet<string> = new Set<CreatePayoutBatchFailureCode>([
  'NO_CLAIMS',
  'CLAIMS_NOT_FOUND',
  'ALREADY_PAID',
  'MIXED_CLAIMANTS',
  'FISCAL_PERIOD_NOT_FOUND',
  'PERIOD_LOCKED',
  'ACCOUNT_NOT_IN_CHART',
  'INVALID_CASH_ACCOUNT',
  'FORBIDDEN',
  'TX_NOT_FOUND',
  'TX_ALREADY_BOOKED',
  'TX_CURRENCY',
  'TX_AMOUNT_MISMATCH',
  'ON_PAYSLIP',
  'IN_BANK_PAYMENT',
])

interface PayoutRpcRow {
  ok: boolean
  code?: string
  details?: Record<string, unknown> | null
  batch_id?: string
  journal_entry_id?: string
  voucher_number?: number | null
  total_sek?: number | string
  claim_count?: number
}

/**
 * Reimburse N registered claims for one claimant in one bank transfer.
 *
 * Everything happens inside the create_expense_payout_batch RPC (migration
 * 20260904171000), called through the engine door commitExpensePayoutBatch
 * (reached through the posting port's commitSqlPosting), which also emits
 * journal_entry.committed for the verifikat. The RPC locks
 * the claims FOR UPDATE, and the liability -> cash
 * verifikat is posted through commit_journal_entry, the batch is linked and
 * the claims are marked paid, all in one transaction. A concurrent or
 * retried request for the same claims queues on the lock and is refused
 * with ALREADY_PAID, so a double click can never book a second transfer.
 * The claimant/liability/status rules are enforced by the RPC and echoed
 * here as result codes.
 *
 * Through the posting port's SQL step: one expense.paid_out event per claim
 * is recorded first and the RPC links them to its draft before the number
 * is drawn (migration 20261018210500). Off: nothing is read or built and the
 * RPC is called as before.
 */
export async function createPayoutBatch(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  input: CreatePayoutBatchInput,
): Promise<CreatePayoutBatchResult> {
  const claimIds = [...new Set(input.claim_ids)]
  if (claimIds.length === 0) return { ok: false, code: 'NO_CLAIMS' }

  let businessEvents: SqlBusinessEventLink | undefined
  try {
    businessEvents = await postingPort.recordEventsForSql({
      supabase,
      companyId,
      events: () => payoutEvents(supabase, companyId, claimIds, input),
    })
  } catch (err) {
    // strict: an event that could not be recorded stops the payout before any number.
    log.error('create_expense_payout_batch business events not recorded (strict)', err, { companyId })
    return { ok: false, code: 'BATCH_INSERT_FAILED', detail: err instanceof Error ? err.message : String(err), error: err }
  }

  const { data, error } = await postingPort.commitSqlPosting({
    supabase,
    companyId,
    userId,
    fn: 'create_expense_payout_batch',
    args: [
      {
        claimIds,
        payoutDate: input.payout_date,
        cashAccount: input.cash_account,
        notes: input.notes ?? null,
        transactionId: input.transaction_id ?? null,
        ...(businessEvents ? { businessEvents } : {}),
      },
    ],
  })
  if (error) {
    // Period-lock and lock-date triggers surface here as Postgres errors;
    // the message is the trigger's own text, which the route maps for the
    // user. Sanitised log: code + message only.
    log.error('create_expense_payout_batch RPC error', {
      companyId,
      code: (error as { code?: string }).code,
      message: error.message,
    })
    return { ok: false, code: 'BATCH_INSERT_FAILED', detail: error.message, error }
  }

  const row = (data ?? null) as PayoutRpcRow | null
  if (!row) return { ok: false, code: 'BATCH_INSERT_FAILED', detail: 'empty RPC response' }
  if (!row.ok) {
    const code = row.code && PAYOUT_RPC_CODES.has(row.code)
      ? (row.code as CreatePayoutBatchFailureCode)
      : 'BATCH_INSERT_FAILED'
    return {
      ok: false,
      code,
      detail: row.details ? JSON.stringify(row.details) : row.code,
      ...(row.details ? { details: row.details } : {}),
    }
  }
  if (!row.batch_id || !row.journal_entry_id) {
    return { ok: false, code: 'BATCH_INSERT_FAILED', detail: 'RPC returned ok without ids' }
  }

  return {
    ok: true,
    batch_id: row.batch_id,
    journal_entry_id: row.journal_entry_id,
    voucher_number: row.voucher_number ?? null,
    total_sek: roundOre(Number(row.total_sek ?? 0)),
    claim_count: row.claim_count ?? claimIds.length,
  }
}

/**
 * The events of a payout, one expense.paid_out per claim in the order of
 * claimIds. None when a claim is not there (the RPC then refuses as
 * before). A read error throws: the port logs it under shadow and stops the
 * payout under strict.
 */
async function payoutEvents(
  supabase: SupabaseClient,
  companyId: string,
  claimIds: string[],
  input: CreatePayoutBatchInput,
): Promise<BusinessEventDraft[]> {
  // In slices: a long id list in one .in() overruns the gateway's URL limit.
  const byId = new Map<string, PayoutClaimFacts>()
  for (const part of chunk(claimIds, CLAIM_ID_READ_CHUNK)) {
    const { data, error } = await supabase
      .from('expense_claims')
      .select('id, employee_id, amount_sek, document_id')
      .in('id', part)
      .eq('company_id', companyId)
    if (error) throw error
    for (const claim of (data ?? []) as PayoutClaimFacts[]) byId.set(claim.id, claim)
  }
  if (claimIds.some((id) => !byId.has(id))) return []
  const linkBasis = linkBasisColumns('user_created')
  const payout = { payoutDate: input.payout_date, bankLine: !!input.transaction_id }
  return claimIds.map((id) => expensePayoutBusinessEvent(byId.get(id)!, payout, linkBasis))
}

export async function listPayoutBatches(
  supabase: SupabaseClient,
  companyId: string,
): Promise<Record<string, unknown>[]> {
  const { data, error } = await supabase
    .from('expense_payout_batches')
    .select('*')
    .eq('company_id', companyId)
    .order('payout_date', { ascending: false })
  if (error) throw new Error(`Failed to list payout batches: ${error.message}`)
  return data ?? []
}
