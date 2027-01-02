/**
 * What a user can do with expense claims (utlägg: an owner or employee paid a
 * business cost privately and the company owes them), as one implementation
 * behind every door: the dashboard routes (/api/expense-claims/**,
 * /api/transactions/[id]/match-expense-payout), the v1 operations and the MCP
 * tools (lib/operations/expense-claims.ts).
 *
 *   - register: the claim row AND its verifikat (cost + ingående moms against
 *     the person's liability account: 2893 AB owner, 2018 EF owner, 2890
 *     förening member, 2820 employee), with the receipt and inbox item
 *     settled as the dashboard does;
 *   - delete: never deletes a verifikat (BFL 5 kap 5 §). A registered claim's
 *     verifikat is reversed with a storno entry and the register row goes; a
 *     paid claim is refused, as is one on a payslip that has left draft;
 *   - payout: the company pays the person back (liability -> 19xx) through
 *     create_expense_payout_batch, which locks the claims and posts in one
 *     transaction;
 *   - match a bank outflow to the claims it repays: the same RPC, with the
 *     transfer's date and cash account, linking the bank row in the same
 *     transaction. Both first ask whether a verifikat already books the
 *     transfer (./payout-duplicate.ts).
 *
 * A dry run reads, checks and answers a preview; it writes nothing, calls no
 * writing RPC and posts nothing (it is also the MCP staging preview). The
 * registration and payout rules live in lib/expenses/expense-claims-service.ts
 * and the RPC; the dry runs mirror them with reads so an agent's staged
 * operation that could never commit is refused at staging, not at approval.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { isPersonbilLeaseOrHireAccount } from '@/lib/bookkeeping/personbil-accounts'
import { personbilVatAboveHalf } from '@/lib/bookkeeping/voucher-plausibility'
import {
  countsAsFriskvard,
  friskvardAfter,
  friskvardSentences,
  type FriskvardAllowance,
  type FriskvardAllowanceAfter,
} from '@/lib/expenses/friskvard-allowance'
import { readFriskvardAllowance } from '@/lib/expenses/friskvard-allowance-read'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { checkBookingPeriod } from '@/lib/bookkeeping/booking-period'
import { bookedEntryOf } from '@/lib/bookkeeping/booked-entry-of'
import { fiscalYearToOpen } from '@/lib/bookkeeping/next-fiscal-year'
import { decodeDefaultCursor, encodeDefaultCursor } from '@/lib/api/v1/pagination'
import { resolveSettlementAccount } from '@/lib/bookkeeping/settlement-account'
import { bankRowRefusalCode, decideBankRowRebooking, type GatedBankRow } from '@/lib/transactions/is-booked'
import { findPayslipLineForClaim } from '@/lib/salary/expense-claim-lines'
import {
  bankPaymentLetsBankRowPay,
  readClaimsPaidByOwnVerifikat,
  readClaimsWithoutDebt,
  readLiveBankPaymentsForClaims,
  readPayslipLinesForClaims,
  withExpenseClaimPayoutState,
  type ExpenseClaimPayoutState,
  type WithClaimVerifikat,
} from '@/lib/salary/expense-claim-payout-state'
import { readInboxItemBookingState } from '@/lib/documents/inbox-item-claim'
import { refuseWhenPairBooked } from '@/lib/operations/inbox-pair-guard'
import { propagateUnderlagForBookedTransaction } from '@/lib/transactions/inbox-underlag'
import { bookingTargetOf, type BookingTargetRow } from '@/lib/transactions/booking-target'
import { DUPLICATE_CHECK_FAILED_WARNING } from '@/lib/transactions/duplicate-check-warning'
import {
  checkPayoutDuplicate,
  recordedPayoutTarget,
  recordPayoutDuplicateBypass,
  type PayoutDuplicateAnswer,
  type PayoutDuplicateOverride,
  type PayoutDuplicateRefusal,
} from '@/lib/expenses/payout-duplicate'
import { paidByOwnVerifikat } from '@/lib/expenses/expense-payout-link'
import { roundOre, sumOre } from '@/lib/money'
import { expensePayoutDebits } from '@/lib/expenses/expense-payout-candidates'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { findUnresolvableAccounts } from '@/lib/bookkeeping/account-validation'
import { AccountsNotInChartError, BookingReviewRequiredError } from '@/lib/bookkeeping/errors'
import {
  claimReceiptDocumentId,
  createPayoutBatch,
  deleteExpenseClaim,
  planExpenseClaim,
  registerExpenseClaim,
  type CreatePayoutBatchFailureCode,
  type ExpenseClaimRow,
  type RegisterExpenseClaimFailure,
  type RegisterExpenseClaimInput,
} from '@/lib/expenses/expense-claims-service'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

function failed(error: unknown): Failure {
  return { ok: false, code: 'UNKNOWN_ERROR', error }
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/** The public shape of a claim: qualified ids, SEK amounts as numbers. */
export interface ExpenseClaimPublic {
  expense_claim_id: string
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
  status: 'registered' | 'paid'
  /** Whether it waits for a payout of its own (lib/salary/expense-claim-payout-state.ts). */
  awaits_payout: boolean
  journal_entry_id: string | null
  payout_batch_id: string | null
  /** The salary run that repays the claim, while it is registered and on a payslip. */
  salary_run_id: string | null
  /** The bank payment that pays the claim, while it is registered and in one. */
  payment_order_id: string | null
  created_at: string
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

export function toPublicClaim(
  row: Partial<ExpenseClaimRow> & { id: string } & Partial<ExpenseClaimPayoutState>,
): ExpenseClaimPublic {
  return {
    expense_claim_id: row.id,
    employee_id: row.employee_id ?? null,
    claimant_name: row.claimant_name ?? '',
    description: row.description ?? '',
    expense_date: row.expense_date ?? '',
    amount_sek: roundOre(Number(row.amount_sek ?? 0)),
    vat_sek: roundOre(Number(row.vat_sek ?? 0)),
    currency: row.currency ?? 'SEK',
    amount_in_currency: nullableNumber(row.amount_in_currency),
    exchange_rate: nullableNumber(row.exchange_rate),
    expense_account: row.expense_account ?? '',
    liability_account: row.liability_account ?? '',
    document_id: row.document_id ?? null,
    status: row.status === 'paid' ? 'paid' : 'registered',
    // A claim just registered is read without its state: booked, and planned nowhere yet.
    awaits_payout: row.awaits_payout ?? row.status !== 'paid',
    journal_entry_id: row.journal_entry_id ?? null,
    payout_batch_id: row.payout_batch_id ?? null,
    salary_run_id: row.salary_run?.salary_run_id ?? null,
    payment_order_id: row.bank_payment?.payment_order_id ?? null,
    created_at: row.created_at ?? '',
  }
}

export interface ListExpenseClaimsFilters {
  status?: 'registered' | 'paid'
  employee_id?: string
  cursor?: string
  limit?: number
}

/**
 * One page of claims, newest registration first, keyset on (created_at, id)
 * descending. A cursor that does not decode starts over (v1 convention).
 */
export async function listExpenseClaimsPage(
  ctx: OperationContext,
  filters: ListExpenseClaimsFilters,
): Promise<OperationOutcome<{ expense_claims: ExpenseClaimPublic[]; next_cursor: string | null }>> {
  const limit = filters.limit ?? 50
  const decoded = decodeDefaultCursor(filters.cursor)
  let query = ctx.supabase
    .from('expense_claims')
    .select('id, employee_id, claimant_name, description, expense_date, amount_sek, vat_sek, currency, amount_in_currency, exchange_rate, expense_account, liability_account, document_id, status, journal_entry_id, payout_batch_id, created_at, entry:journal_entries!expense_claims_journal_entry_id_fkey(status)')
    .eq('company_id', ctx.companyId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit + 1)
  if (filters.status) query = query.eq('status', filters.status)
  if (filters.employee_id) query = query.eq('employee_id', filters.employee_id)
  if (decoded) {
    query = query.or(`created_at.lt.${decoded.ts},and(created_at.eq.${decoded.ts},id.lt.${decoded.id})`)
  }
  const { data, error } = await query
  if (error) return failed(error)
  const rows = (data ?? []) as unknown as ExpenseClaimRow[]
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  try {
    const claims = await withExpenseClaimPayoutState(ctx.supabase, ctx.companyId, page)
    return {
      ok: true,
      data: {
        expense_claims: claims.map(toPublicClaim),
        next_cursor: rows.length > limit && last ? encodeDefaultCursor(last) : null,
      },
    }
  } catch (err) {
    return failed(err)
  }
}

export async function getExpenseClaim(
  ctx: OperationContext,
  claimId: string,
): Promise<OperationOutcome<ExpenseClaimPublic>> {
  const { data, error } = await ctx.supabase
    .from('expense_claims')
    .select('id, employee_id, claimant_name, description, expense_date, amount_sek, vat_sek, currency, amount_in_currency, exchange_rate, expense_account, liability_account, document_id, status, journal_entry_id, payout_batch_id, created_at, entry:journal_entries!expense_claims_journal_entry_id_fkey(status)')
    .eq('id', claimId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) return failed(error)
  if (!data) return { ok: false, code: 'EXPENSE_CLAIM_NOT_FOUND' }
  try {
    const [claim] = await withExpenseClaimPayoutState(ctx.supabase, ctx.companyId, [data as unknown as ExpenseClaimRow])
    return { ok: true, data: toPublicClaim(claim) }
  } catch (err) {
    return failed(err)
  }
}

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

const REGISTER_CODES: Record<RegisterExpenseClaimFailure['code'], string> = {
  EMPLOYEE_NOT_FOUND: 'EMPLOYEE_NOT_FOUND',
  CLAIMANT_REQUIRED: 'EXPENSE_CLAIM_CLAIMANT_REQUIRED',
  RATE_UNAVAILABLE: 'EXPENSE_CLAIM_RATE_UNAVAILABLE',
  VAT_EXCEEDS_AMOUNT: 'EXPENSE_CLAIM_VAT_EXCEEDS_AMOUNT',
  INVALID_LINES: 'EXPENSE_CLAIM_INVALID_LINES',
  LINE_ON_LIABILITY_ACCOUNT: 'EXPENSE_CLAIM_LINE_ON_LIABILITY_ACCOUNT',
  LIABILITY_ACCOUNT_NOT_ALLOWED: 'EXPENSE_CLAIM_LIABILITY_ACCOUNT_NOT_ALLOWED',
  FISCAL_PERIOD_NOT_FOUND: 'EXPENSE_CLAIM_NO_FISCAL_PERIOD',
  CLAIM_INSERT_FAILED: 'EXPENSE_CLAIM_SAVE_FAILED',
  COMPANY_NOT_FOUND: 'COMPANY_NOT_FOUND',
  LINK_WRITE_FAILED: 'EXPENSE_CLAIM_LINK_FAILED',
  KEPT_UNREAD: 'EXPENSE_CLAIM_KEPT_UNREAD',
  INBOX_ITEM_NOT_SETTLED: 'VOUCHER_POSTED_NOT_LINKED',
  INBOX_ITEM_NOT_FOUND: 'EXPENSE_CLAIM_INBOX_ITEM_NOT_FOUND',
  INBOX_ITEM_BOOKED: 'INBOX_ITEM_ALREADY_BOOKED',
  INBOX_ITEM_PAIR_BOOKED: 'INBOX_ITEM_PAIR_ALREADY_BOOKED',
  VOUCHER_POSTED_NOT_LINKED: 'VOUCHER_POSTED_NOT_LINKED',
}

function registerFailure(ctx: OperationContext, failure: RegisterExpenseClaimFailure): Failure {
  const code = REGISTER_CODES[failure.code] ?? 'EXPENSE_CLAIM_SAVE_FAILED'
  if (code === 'EXPENSE_CLAIM_SAVE_FAILED' || code === 'EXPENSE_CLAIM_LINK_FAILED' || code === 'EXPENSE_CLAIM_KEPT_UNREAD') {
    ctx.log.error('expense claim registration failed', new Error(failure.detail ?? failure.code))
  }
  return {
    ok: false,
    code,
    ...(failure.code === 'INVALID_LINES' && failure.detail ? { details: { reason: failure.detail } } : {}),
    ...(failure.code === 'LINE_ON_LIABILITY_ACCOUNT' || failure.code === 'LIABILITY_ACCOUNT_NOT_ALLOWED'
      ? { details: { account: failure.account } }
      : {}),
    ...(failure.code === 'INBOX_ITEM_NOT_SETTLED' ? { details: { journal_entry_id: failure.claim.journal_entry_id } } : {}),
    ...(failure.code === 'VOUCHER_POSTED_NOT_LINKED' ? { details: failure.details } : {}),
    ...(failure.code === 'KEPT_UNREAD' ? { details: { expense_claim_id: failure.claimId } } : {}),
    // The pair guard's sentence names the verifikat the other half is on.
    ...((failure.code === 'INBOX_ITEM_PAIR_BOOKED' || failure.code === 'VOUCHER_POSTED_NOT_LINKED') && failure.detail ? { messageSv: failure.detail } : {}),
  }
}

/**
 * The period lock (company lock date, locked or closed year) answered as
 * PERIOD_LOCKED before anything is written. The DB triggers stay the
 * authority; this turns their exception into a readable refusal.
 */
async function periodLockFailure(
  supabase: SupabaseClient,
  companyId: string,
  date: string,
): Promise<Failure | null> {
  const verdict = await checkPeriodLock(supabase, companyId, date)
  if (!verdict.locked) return null
  return {
    ok: false,
    code: 'PERIOD_LOCKED',
    details: { date, reason: verdict.reason, fiscal_period_id: verdict.fiscal_period_id ?? null },
  }
}

/** What checkUnderlag answers: a refusal, or the inbox item's own document (null without one). */
type UnderlagCheck = { ok: false; failure: Failure } | { ok: true; inboxDocumentId: string | null }

/**
 * The receipt and the inbox item must be the company's own. The v1 and MCP
 * doors run as the service role, where no RLS stops a foreign id from being
 * written onto the claim row (and read back through its document join).
 * Passing answers the inbox item's document, which the registration attaches
 * as the receipt (claimReceiptDocumentId).
 */
async function checkUnderlag(ctx: OperationContext, input: RegisterExpenseClaimInput): Promise<UnderlagCheck> {
  const refuse = (failure: Failure): UnderlagCheck => ({ ok: false, failure })
  if (input.document_id) {
    const { data, error } = await ctx.supabase
      .from('document_attachments')
      .select('id')
      .eq('id', input.document_id)
      .eq('company_id', ctx.companyId)
      .maybeSingle()
    if (error) return refuse(failed(error))
    if (!data) return refuse({ ok: false, code: 'EXPENSE_CLAIM_DOCUMENT_NOT_FOUND', details: { document_id: input.document_id } })
  }
  if (!input.inbox_item_id) return { ok: true, inboxDocumentId: null }
  // Same answer the registration gives before it posts, so a dry run (the
  // staged preview) refuses an underlag that is already booked (accounted#14).
  const booking = await readInboxItemBookingState(ctx.supabase, ctx.companyId, input.inbox_item_id)
  if (booking.state === 'error') return refuse(failed(booking.error))
  if (booking.state === 'missing') {
    return refuse({ ok: false, code: 'EXPENSE_CLAIM_INBOX_ITEM_NOT_FOUND', details: { inbox_item_id: input.inbox_item_id } })
  }
  if (booking.state === 'booked') {
    return refuse({
      ok: false,
      code: 'INBOX_ITEM_ALREADY_BOOKED',
      details: {
        inbox_item_id: input.inbox_item_id,
        ...(booking.journal_entry_id ? { journal_entry_id: booking.journal_entry_id } : {}),
        ...(booking.supplier_invoice_id ? { supplier_invoice_id: booking.supplier_invoice_id } : {}),
      },
    })
  }
  // The other half of this purchase is booked already, or an earlier utlägg of this item: booking it again books the purchase twice.
  const pairBooked = await refuseWhenPairBooked(ctx.supabase, ctx.companyId, input.inbox_item_id)
  if (pairBooked) return refuse({ ok: false, code: pairBooked.code, details: pairBooked.details, messageSv: pairBooked.messageSv })
  return { ok: true, inboxDocumentId: booking.document_id ?? null }
}

/**
 * What an employee's utlägg on 7699 does to the year's friskvårdsbidrag
 * (friskvard-allowance.ts). Null for any other claim, and for a year whose
 * figures are not loaded. `unregisteredSek` is the part the register does not
 * hold yet: the claim's amount before it is registered, 0 after. The claim is
 * right whatever this reads, so a failed read is logged and stops neither the
 * preview nor the answer of a posted claim.
 */
async function friskvardOf(
  ctx: OperationContext,
  claim: { employeeId: string | null; claimantName: string; expenseAccount: string; expenseDate: string },
  unregisteredSek: number,
): Promise<{ allowance: FriskvardAllowanceAfter; warnings: OperationWarning[] } | null> {
  if (!claim.employeeId || !countsAsFriskvard(claim.expenseAccount, claim.employeeId)) return null
  let registered: FriskvardAllowance | null
  try {
    registered = await readFriskvardAllowance(ctx.supabase, ctx.companyId, {
      employeeId: claim.employeeId,
      year: Number(claim.expenseDate.slice(0, 4)),
    })
  } catch (err) {
    ctx.log.error('friskvård allowance not read for an expense claim', err as Error, { employee_id: claim.employeeId })
    return null
  }
  if (!registered) return null
  const allowance = friskvardAfter(registered, unregisteredSek)
  if (!allowance.over_limit) return { allowance, warnings: [] }
  const { sv, en } = friskvardSentences(allowance, claim.claimantName, claim.expenseDate)
  return { allowance, warnings: [{ code: 'FRISKVARD_LIMIT_EXCEEDED', message_sv: sv, message_en: en }] }
}

/**
 * What the claim is registered with all the same: friskvård over the limit,
 * and more than half the moms on leasing or hiring a personbil deducted
 * (lib/bookkeeping/voucher-plausibility.ts), as a verifikat booked by hand is
 * asked about.
 */
function claimWarnings(
  friskvard: { warnings: OperationWarning[] } | null,
  lines: Parameters<typeof personbilVatAboveHalf>[0],
): { warnings?: OperationWarning[] } {
  const personbil = personbilVatAboveHalf(lines, isPersonbilLeaseOrHireAccount)
  const warnings = [...(friskvard?.warnings ?? []), ...(personbil ? [personbil] : [])]
  return warnings.length > 0 ? { warnings } : {}
}

/**
 * Register a claim and post its verifikat. On success answers the claim row
 * as stored (the dashboard reads it raw; the operation maps it).
 */
export async function createExpenseClaim(
  ctx: OperationContext,
  input: RegisterExpenseClaimInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<ExpenseClaimRow>> {
  const { supabase, companyId, userId } = ctx
  try {
    const locked = await periodLockFailure(supabase, companyId, input.expense_date)
    if (locked) return locked
    const underlag = await checkUnderlag(ctx, input)
    if (!underlag.ok) return underlag.failure

    if (options.dryRun) {
      const planned = await planExpenseClaim(supabase, companyId, input, { dryRun: true })
      if (!planned.ok) return registerFailure(ctx, planned)
      const { plan } = planned
      const { balanced, totalDebit, totalCredit } = lineBalance(plan.lines)
      if (!balanced) {
        return { ok: false, code: 'EXPENSE_CLAIM_INVALID_LINES', details: { reason: 'unbalanced' } }
      }
      // The engine resolves the lines' accounts only when the commit posts;
      // the same read-only verdict here, answered with the error the commit
      // would answer, so a dry run that passes is a commit that posts
      // (crm#1536). A BAS account absent from the chart passes (the engine
      // seeds it); a deactivated or non-BAS number does not.
      const unresolvable = await findUnresolvableAccounts(
        supabase,
        companyId,
        plan.lines.map((l) => l.account_number),
      )
      if (unresolvable.length > 0) {
        return { ok: false, code: 'ACCOUNTS_NOT_IN_CHART', error: new AccountsNotInChartError(unresolvable) }
      }
      const friskvard = await friskvardOf(
        ctx,
        {
          employeeId: plan.employeeId,
          claimantName: plan.claimantName,
          expenseAccount: input.expense_account,
          expenseDate: input.expense_date,
        },
        plan.amountSek,
      )
      const opensYear = plan.fiscalPeriodId ? null : await fiscalYearToOpen(supabase, companyId, input.expense_date)
      return {
        ok: true,
        dryRun: true,
        preview: {
          claimant_name: plan.claimantName,
          employee_id: plan.employeeId,
          expense_account: input.expense_account,
          liability_account: plan.liabilityAccount,
          expense_date: input.expense_date,
          // Null for the räkenskapsår the registration opens, which has no id yet.
          fiscal_period_id: plan.fiscalPeriodId || null,
          ...(opensYear ? { opens_fiscal_year: opensYear } : {}),
          amount_sek: plan.amountSek,
          vat_sek: plan.vatSek,
          currency: input.currency,
          exchange_rate: input.currency === 'SEK' ? null : plan.rate,
          // The receipt the registration attaches: the inbox item's own document, when it has one.
          document_id: claimReceiptDocumentId(input, underlag.inboxDocumentId) ?? null,
          inbox_item_id: input.inbox_item_id ?? null,
          verifikat: {
            description: plan.entryDescription,
            lines: plan.lines.map((l) => ({
              account_number: l.account_number,
              debit_amount: l.debit_amount,
              credit_amount: l.credit_amount,
              // The approver sees the tags the verifikat will carry.
              ...(l.dimensions ? { dimensions: l.dimensions } : {}),
            })),
            total_debit: totalDebit,
            total_credit: totalCredit,
          },
          ...(friskvard ? { friskvard_allowance: friskvard.allowance } : {}),
          ...claimWarnings(friskvard, plan.lines),
        },
      }
    }

    const result = await registerExpenseClaim(supabase, companyId, userId, input)
    if (!result.ok) return registerFailure(ctx, result)
    const { claim } = result
    const friskvard = await friskvardOf(
      ctx,
      {
        employeeId: claim.employee_id,
        claimantName: claim.claimant_name,
        expenseAccount: claim.expense_account,
        expenseDate: claim.expense_date,
      },
      0,
    )
    return { ok: true, data: claim, created: true, ...claimWarnings(friskvard, result.lines) }
  } catch (err) {
    if (err instanceof BookingReviewRequiredError) return { ok: false, code: 'BOOKING_REVIEW_REQUIRED' }
    ctx.log.error('failed to register expense claim', err as Error)
    return failed(err)
  }
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

const DELETE_CODES: Record<string, string> = {
  NOT_FOUND: 'EXPENSE_CLAIM_NOT_FOUND',
  ALREADY_PAID: 'EXPENSE_CLAIM_ALREADY_PAID',
  ON_PAYSLIP: 'EXPENSE_CLAIM_ON_PAYSLIP',
  IN_BANK_PAYMENT: 'EXPENSE_CLAIM_IN_BANK_PAYMENT',
  DELETE_FAILED: 'EXPENSE_CLAIM_DELETE_FAILED',
}

/**
 * Read-only mirror of deleteExpenseClaim's decisions: which verifikat the
 * storno reverses (or that the row goes alone because its entry is gone),
 * and the refusals.
 */
async function previewDeletion(
  ctx: OperationContext,
  claimId: string,
): Promise<OperationOutcome<never>> {
  const { supabase, companyId } = ctx
  const { data: claim, error } = await supabase
    .from('expense_claims')
    .select('id, status, journal_entry_id, claimant_name, amount_sek')
    .eq('id', claimId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return failed(error)
  if (!claim) return { ok: false, code: 'EXPENSE_CLAIM_NOT_FOUND' }
  if (claim.status === 'paid') return { ok: false, code: 'EXPENSE_CLAIM_ALREADY_PAID' }

  const bankPayment = (await readLiveBankPaymentsForClaims(supabase, companyId, [claimId])).get(claimId)
  if (bankPayment) {
    return {
      ok: false,
      code: 'EXPENSE_CLAIM_IN_BANK_PAYMENT',
      details: { payment_order_id: bankPayment.payment_order_id, payment_order_status: bankPayment.status },
    }
  }

  const payslip = await findPayslipLineForClaim(supabase, companyId, claimId)
  if (payslip && payslip.run_status !== 'draft') {
    return {
      ok: false,
      code: 'EXPENSE_CLAIM_ON_PAYSLIP',
      details: { salary_run_id: payslip.salary_run_id, salary_run_status: payslip.run_status },
    }
  }

  let entryId = (claim.journal_entry_id as string | null) ?? null
  if (!entryId) {
    // A failed read throws: removeExpenseClaim answers it, as its other ones.
    entryId = (await bookedEntryOf(supabase, companyId, 'expense_claim', claimId))?.id ?? null
  }
  let entryStatus: string | null = null
  if (entryId) {
    const { data: entry, error: entryError } = await supabase
      .from('journal_entries')
      .select('status, reversed_by_id')
      .eq('id', entryId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (entryError) return failed(entryError)
    entryStatus = (entry?.status as string | undefined) ?? null
  }

  return {
    ok: true,
    dryRun: true,
    preview: {
      expense_claim_id: claimId,
      claimant_name: claim.claimant_name,
      amount_sek: roundOre(Number(claim.amount_sek ?? 0)),
      journal_entry_id: entryId,
      // 'storno': the verifikat is reversed by a new one, never deleted.
      // 'reuse_reversal': an earlier attempt already posted the storno.
      // 'row_only': the verifikat no longer exists; only the register row goes.
      action: !entryId ? 'row_only' : entryStatus === 'reversed' ? 'reuse_reversal' : 'storno',
      removes_draft_payslip_line: payslip ? payslip.line_id : null,
    },
  }
}

export async function removeExpenseClaim(
  ctx: OperationContext,
  claimId: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<{ deleted: true; expense_claim_id: string; reversal_entry_id: string | null }>> {
  try {
    if (options.dryRun) return await previewDeletion(ctx, claimId)
    const result = await deleteExpenseClaim(ctx.supabase, ctx.companyId, ctx.userId, claimId)
    if (!result.ok && result.code === 'PAID_MEANWHILE') {
      return {
        ok: false,
        code: 'EXPENSE_CLAIM_ALREADY_PAID',
        details: { reversal_entry_id: result.reversal_entry_id },
        messageSv:
          'Utlägget betalades ut samtidigt som det togs bort. Utläggets verifikat är återfört, men utbetalningen står kvar. Ångra utbetalningen och ta sedan bort utlägget.',
        messageEn:
          'The expense claim was paid out while it was being removed. Its entry is reversed, but the payout stands. Undo the payout, then remove the claim.',
      }
    }
    if (!result.ok) {
      const code = DELETE_CODES[result.code] ?? 'EXPENSE_CLAIM_DELETE_FAILED'
      if (code === 'EXPENSE_CLAIM_DELETE_FAILED') {
        ctx.log.error('expense claim delete failed', new Error(result.detail ?? result.code))
      }
      return { ok: false, code }
    }
    return {
      ok: true,
      data: { deleted: true, expense_claim_id: claimId, reversal_entry_id: result.reversal_entry_id },
    }
  } catch (err) {
    ctx.log.error('failed to delete expense claim', err as Error)
    return failed(err)
  }
}

// ---------------------------------------------------------------------------
// Payout
// ---------------------------------------------------------------------------

const PAYOUT_CODES: Record<CreatePayoutBatchFailureCode, string> = {
  NO_CLAIMS: 'EXPENSE_PAYOUT_NO_CLAIMS',
  CLAIMS_NOT_FOUND: 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND',
  ALREADY_PAID: 'EXPENSE_PAYOUT_ALREADY_PAID',
  MIXED_CLAIMANTS: 'EXPENSE_PAYOUT_MIXED_CLAIMANTS',
  FISCAL_PERIOD_NOT_FOUND: 'EXPENSE_PAYOUT_NO_FISCAL_PERIOD',
  PERIOD_LOCKED: 'PERIOD_LOCKED',
  ACCOUNT_NOT_IN_CHART: 'EXPENSE_PAYOUT_ACCOUNT_NOT_IN_CHART',
  INVALID_CASH_ACCOUNT: 'EXPENSE_PAYOUT_INVALID_CASH_ACCOUNT',
  FORBIDDEN: 'FORBIDDEN',
  TX_NOT_FOUND: 'TX_CATEGORIZE_TX_NOT_FOUND',
  TX_ALREADY_BOOKED: 'EXPENSE_PAYOUT_MATCH_TX_ALREADY_LINKED',
  TX_CURRENCY: 'EXPENSE_PAYOUT_MATCH_CURRENCY',
  TX_AMOUNT_MISMATCH: 'EXPENSE_PAYOUT_MATCH_AMOUNT',
  ON_PAYSLIP: 'EXPENSE_PAYOUT_ON_PAYSLIP',
  IN_BANK_PAYMENT: 'EXPENSE_PAYOUT_IN_BANK_PAYMENT',
  BATCH_INSERT_FAILED: 'EXPENSE_PAYOUT_FAILED',
}

export interface ExpensePayoutResult {
  batch_id: string
  journal_entry_id: string
  voucher_number: number | null
  total_sek: number
  claim_count: number
}

export interface ExpensePayoutInput extends PayoutDuplicateOverride {
  claim_ids: string[]
  payout_date: string
  cash_account: string
  notes?: string
}

/**
 * Read-only mirror of create_expense_payout_batch's checks, in its order:
 * each claim registered, its own verifikat posted, not on a payslip, in no
 * bank payment and not paid by its own verifikat, one claimant, all found; the
 * transfer (bank-line mode) equal to the total; an open, unlocked year; the
 * accounts active in the chart.
 */
async function previewPayout(
  ctx: OperationContext,
  input: ExpensePayoutInput,
  transaction: { transaction_id: string; amount: number } | null,
): Promise<OperationOutcome<never>> {
  const { supabase, companyId } = ctx
  const claimIds = [...new Set(input.claim_ids)]
  if (claimIds.length === 0) return { ok: false, code: 'EXPENSE_PAYOUT_NO_CLAIMS' }
  if (!/^19\d{2}$/.test(input.cash_account)) {
    return { ok: false, code: 'EXPENSE_PAYOUT_INVALID_CASH_ACCOUNT', details: { cash_account: input.cash_account } }
  }

  const { data: claimRows, error } = await supabase
    .from('expense_claims')
    .select('id, status, employee_id, claimant_name, liability_account, amount_sek, journal_entry_id, entry:journal_entries!expense_claims_journal_entry_id_fkey(status)')
    .eq('company_id', companyId)
    .in('id', claimIds)
  if (error) return failed(error)
  const claims = (claimRows ?? []) as unknown as Array<WithClaimVerifikat & {
    id: string
    status: string
    employee_id: string | null
    claimant_name: string
    liability_account: string
    amount_sek: number | string
  }>

  const notOpen = claims.find((c) => c.status !== 'registered')
  if (notOpen) return { ok: false, code: 'EXPENSE_PAYOUT_ALREADY_PAID', details: { claim_id: notOpen.id } }
  const withoutDebt = await readClaimsWithoutDebt(supabase, companyId, claims)
  const notOwed = claims.find((c) => withoutDebt.has(c.id))
  if (notOwed) return { ok: false, code: 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND', details: { claim_id: notOwed.id } }

  const payslipLines = await readPayslipLinesForClaims(supabase, companyId, claimIds)
  const onPayslip = claimIds.find((id) => payslipLines.has(id))
  if (onPayslip) {
    const run = payslipLines.get(onPayslip)?.salary_run
    return {
      ok: false,
      code: 'EXPENSE_PAYOUT_ON_PAYSLIP',
      details: {
        claim_id: onPayslip,
        ...(run ? { salary_run_id: run.salary_run_id, salary_run_status: run.status } : {}),
      },
    }
  }

  const bankPayments = await readLiveBankPaymentsForClaims(supabase, companyId, claimIds)
  const inBankPayment = claimIds.find((id) => {
    const payment = bankPayments.get(id)
    return payment !== undefined && !bankPaymentLetsBankRowPay(payment, transaction?.transaction_id ?? null, claimIds)
  })
  if (inBankPayment) {
    const payment = bankPayments.get(inBankPayment)!
    return {
      ok: false,
      code: 'EXPENSE_PAYOUT_IN_BANK_PAYMENT',
      details: { claim_id: inBankPayment, payment_order_id: payment.payment_order_id, payment_order_status: payment.status },
    }
  }
  const [paidByOwn] = await readClaimsPaidByOwnVerifikat(supabase, companyId, claimIds)
  if (paidByOwn) return paidByOwnVerifikat(...paidByOwn)

  const claimantKey = (c: (typeof claims)[number]) =>
    c.employee_id ?? `name:${(c.claimant_name ?? '').trim().toLowerCase()}`
  const first = claims[0]
  if (first) {
    if (claims.some((c) => claimantKey(c) !== claimantKey(first))) {
      return { ok: false, code: 'EXPENSE_PAYOUT_MIXED_CLAIMANTS' }
    }
  }
  if (!first || claims.length !== claimIds.length) return { ok: false, code: 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND' }

  const total = sumOre(claims.map((c) => Number(c.amount_sek)))
  if (transaction && (transaction.amount >= 0 || roundOre(-transaction.amount) !== total)) {
    return {
      ok: false,
      code: 'EXPENSE_PAYOUT_MATCH_AMOUNT',
      details: { transaction_amount: transaction.amount, claims_total: total },
    }
  }

  const verdict = await checkBookingPeriod(supabase, companyId, input.payout_date)
  if (verdict.reason === 'no_fiscal_period') return { ok: false, code: 'EXPENSE_PAYOUT_NO_FISCAL_PERIOD' }
  if (verdict.locked) {
    return {
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { date: input.payout_date, reason: verdict.reason, fiscal_period_id: verdict.fiscal_period_id ?? null },
    }
  }

  const debits = expensePayoutDebits(claims)
  for (const account of [input.cash_account, ...debits.map((d) => d.account_number)]) {
    const { data: chartRow, error: chartError } = await supabase
      .from('chart_of_accounts')
      .select('account_number, is_active')
      .eq('company_id', companyId)
      .eq('account_number', account)
      .maybeSingle()
    if (chartError) return failed(chartError)
    if (!chartRow || chartRow.is_active === false) {
      return { ok: false, code: 'EXPENSE_PAYOUT_ACCOUNT_NOT_IN_CHART', details: { account } }
    }
  }

  const description = `Utbetalning utlägg: ${first.claimant_name} (${claimIds.length} st)`
  return {
    ok: true,
    dryRun: true,
    preview: {
      claimant_name: first.claimant_name,
      employee_id: first.employee_id,
      claim_count: claimIds.length,
      total_sek: total,
      payout_date: input.payout_date,
      fiscal_period_id: verdict.fiscal_period_id ?? null,
      ...(verdict.opens_fiscal_year ? { opens_fiscal_year: verdict.opens_fiscal_year } : {}),
      ...(transaction ? { transaction_id: transaction.transaction_id } : {}),
      verifikat: {
        description,
        lines: [
          ...debits.map((d) => ({ account_number: d.account_number, debit_amount: d.amount_sek, credit_amount: 0 })),
          { account_number: input.cash_account, debit_amount: 0, credit_amount: total },
        ],
      },
    },
  }
}

function payoutFailure(
  ctx: OperationContext,
  result: { code: CreatePayoutBatchFailureCode; detail?: string; details?: Record<string, unknown>; error?: unknown },
): Failure {
  // An RPC exception (a period-lock or lock-date trigger) keeps its own
  // error, so the doors classify it (PERIOD_LOCKED, ...) instead of a 500.
  if (result.code === 'BATCH_INSERT_FAILED' && result.error) {
    return { ok: false, code: 'EXPENSE_PAYOUT_FAILED', error: result.error }
  }
  const { claim_id, journal_entry_id } = result.details ?? {}
  if (result.code === 'ALREADY_PAID' && typeof claim_id === 'string' && typeof journal_entry_id === 'string') {
    return paidByOwnVerifikat(claim_id, journal_entry_id)
  }
  const code = PAYOUT_CODES[result.code] ?? 'EXPENSE_PAYOUT_FAILED'
  if (code === 'EXPENSE_PAYOUT_FAILED') {
    ctx.log.error('expense payout failed', new Error(result.detail ?? result.code))
  }
  return { ok: false, code, ...(result.details ? { details: result.details } : {}) }
}

/**
 * What the claims come to: null when one is missing (the booking then says
 * which), 'unread' when they could not be read, which leaves the check unmade.
 */
async function claimsTotal({ supabase, companyId, log }: OperationContext, claimIds: string[]): Promise<number | null | 'unread'> {
  const ids = [...new Set(claimIds)]
  const { data, error } = await supabase.from('expense_claims').select('amount_sek').eq('company_id', companyId).in('id', ids)
  if (error) {
    log.warn('the claims of a payout could not be read for the duplicate check', { companyId, code: error.code })
    return 'unread'
  }
  const rows = (data ?? []) as Array<{ amount_sek: number | string }>
  return rows.length === ids.length ? sumOre(rows.map((row) => Number(row.amount_sek))) : null
}

/**
 * The refusal of a payout that looks booked. What the claims themselves
 * refuse goes first: a payout sent twice finds its own verifikat, and the
 * answer is that they are paid.
 */
async function refuseDuplicate(
  ctx: OperationContext,
  refusal: PayoutDuplicateRefusal,
  payout: ExpensePayoutInput,
  transaction: { transaction_id: string; amount: number } | null,
): Promise<Failure> {
  const preview = await previewPayout(ctx, payout, transaction)
  return preview.ok ? refusal : preview
}

/** A preview that says which verifikat the caller's word goes past, for the approval card. */
function withDismissed(
  preview: Extract<OperationOutcome<never>, { dryRun: true }>,
  { dismissed, unread }: Extract<PayoutDuplicateAnswer, { ok: true }>,
): OperationOutcome<never> {
  if (!dismissed) return preview
  return { ...preview, preview: { ...preview.preview, skipped_duplicate_check: { found: [dismissed], unread } } }
}

const unreadWarning = ({ unread }: { unread: boolean }): { warnings?: OperationWarning[] } =>
  unread ? { warnings: [DUPLICATE_CHECK_FAILED_WARNING] } : {}

/** The company pays one person back for N of their registered claims. */
export async function recordExpensePayout(
  ctx: OperationContext,
  { force, expected_duplicate_journal_entry_id, ...input }: ExpensePayoutInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<ExpensePayoutResult>> {
  const override = { force, expected_duplicate_journal_entry_id }
  const check = async (total: number) =>
    checkPayoutDuplicate(ctx, await recordedPayoutTarget(ctx.supabase, ctx.companyId, { ...input, total_sek: total }), input, override)
  try {
    if (options.dryRun) {
      const preview = await previewPayout(ctx, input, null)
      if (!preview.ok || !preview.dryRun) return preview
      const answer = await check(Number(preview.preview.total_sek))
      return answer.ok ? withDismissed(preview, answer) : answer
    }
    const total = await claimsTotal(ctx, input.claim_ids)
    // The word past the question cannot be held against a verifikat nobody could look up.
    if (total === 'unread' && force) return { ok: false, code: 'BANK_ROW_READ_FAILED' }
    const answer =
      typeof total === 'number' ? await check(total) : ({ ok: true, dismissed: null, unread: total === 'unread' } as const)
    if (!answer.ok) return await refuseDuplicate(ctx, answer, input, null)
    const result = await createPayoutBatch(ctx.supabase, ctx.companyId, ctx.userId, input)
    if (!result.ok) return payoutFailure(ctx, result)
    const { ok: _ok, ...data } = result
    if (answer.dismissed) await recordPayoutDuplicateBypass(ctx, { ...data, ...input }, answer.dismissed)
    return { ok: true, data, created: true, ...unreadWarning(answer) }
  } catch (err) {
    ctx.log.error('failed to create expense payout', err as Error)
    return failed(err)
  }
}

// ---------------------------------------------------------------------------
// Match a bank outflow
// ---------------------------------------------------------------------------

export interface ExpensePayoutMatchResult extends ExpensePayoutResult {
  transaction_id: string
}

/**
 * Book an outgoing bank row as the repayment of one person's claims:
 *
 *   Debit  2893 / 2820 / 2890 (2013 for an EF owner's 2018)  [|tx.amount|]
 *   Credit 19xx (the transaction's own cash account)          [|tx.amount|]
 *
 * The amount, date and bank account come from the row, and the row is linked
 * to the verifikat inside the same RPC transaction, so the transfer can never
 * be booked twice. The claims' total must equal the transfer to the öre.
 */
export async function matchExpensePayout(
  ctx: OperationContext,
  input: { transaction_id: string; claim_ids: string[] } & PayoutDuplicateOverride,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<ExpensePayoutMatchResult>> {
  const { supabase, companyId } = ctx
  const txLog = ctx.log.child({ transactionId: input.transaction_id, claimCount: input.claim_ids.length })
  try {
    // transaction_voucher_links rides along: a row bulk-booked into a
    // samlingsverifikat carries journal_entry_id = NULL and must still refuse.
    const { data: transactionRow, error: fetchTxError } = await supabase
      .from('transactions')
      .select('id, date, amount, currency, amount_sek, exchange_rate, journal_entry_id, reconciliation_method, is_ignored, cash_account_id, external_id, import_source, bank_connection_id, provider_transaction_id, bank_file_import_id, balance_after, transaction_voucher_links(journal_entry_id, role)')
      .eq('id', input.transaction_id)
      .eq('company_id', companyId)
      .maybeSingle()
    // A failed read is no answer about the row: nothing is booked and a retry
    // is the way on (an approval stays pending), never "not found".
    if (fetchTxError && fetchTxError.code !== '22P02') {
      txLog.error('expense payout: the bank row could not be read', fetchTxError as unknown as Error)
      return { ok: false, code: 'BANK_ROW_READ_FAILED' }
    }
    if (!transactionRow) return { ok: false, code: 'TX_CATEGORIZE_TX_NOT_FOUND' }
    const transaction = transactionRow as GatedBankRow & BookingTargetRow & { amount: number; cash_account_id: string | null }

    if (!(transaction.amount < 0)) {
      return { ok: false, code: 'EXPENSE_PAYOUT_MATCH_NOT_EXPENSE', details: { amount: transaction.amount } }
    }
    if ((transaction.currency || 'SEK').toUpperCase() !== 'SEK') {
      return { ok: false, code: 'EXPENSE_PAYOUT_MATCH_CURRENCY', details: { currency: transaction.currency } }
    }
    // The gate every booking door asks: a posted pointer or bank_line link
    // refuses, a pointer left behind by a storno does not (issue #988), and
    // an ignored row is refused. The RPC re-checks under its row lock; this
    // is the early, readable answer.
    const rebooking = await decideBankRowRebooking(supabase, companyId, transaction, { replace: false })
    if (rebooking.outcome === 'refuse') {
      return {
        ok: false,
        code: bankRowRefusalCode(rebooking, 'EXPENSE_PAYOUT_MATCH_TX_ALREADY_LINKED'),
        details: { existingJournalEntryId: rebooking.journalEntryId },
      }
    }

    // Credit the cash account THIS transaction belongs to, never a
    // company-wide default (mirrors match-supplier-invoice).
    const cashAccount = await resolveSettlementAccount(supabase, companyId, transaction.cash_account_id, txLog)
    const payout = { claim_ids: input.claim_ids, payout_date: transaction.date, cash_account: cashAccount }
    const row = { transaction_id: transaction.id, amount: transaction.amount }
    const check = () =>
      checkPayoutDuplicate({ ...ctx, log: txLog }, bookingTargetOf(transaction), { ...payout, row_account: cashAccount }, input)

    if (options.dryRun) {
      const preview = await previewPayout(ctx, payout, row)
      if (!preview.ok || !preview.dryRun) return preview
      const answer = await check()
      return answer.ok ? withDismissed(preview, answer) : answer
    }
    const answer = await check()
    if (!answer.ok) return await refuseDuplicate(ctx, answer, payout, row)

    const result = await createPayoutBatch(supabase, companyId, ctx.userId, {
      ...payout,
      transaction_id: input.transaction_id,
    })
    if (!result.ok) {
      if (result.code === 'TX_AMOUNT_MISMATCH') {
        return { ok: false, code: 'EXPENSE_PAYOUT_MATCH_AMOUNT', details: { amount: transaction.amount } }
      }
      return payoutFailure(ctx, result)
    }
    // The bank row's own underlag, as on every booking of a row (BFL 5 kap 6-7 §):
    // one row, one payout verifikat. Never throws, the payout stands either way.
    await propagateUnderlagForBookedTransaction(supabase, companyId, input.transaction_id, result.journal_entry_id)
    txLog.info('expense payout matched from bank transaction', {
      userId: ctx.userId,
      journalEntryId: result.journal_entry_id,
      batchId: result.batch_id,
      totalSek: result.total_sek,
    })
    const { ok: _ok, ...data } = result
    if (answer.dismissed) {
      await recordPayoutDuplicateBypass(ctx, { ...data, ...payout, transaction_id: input.transaction_id }, answer.dismissed)
    }
    return { ok: true, data: { ...data, transaction_id: input.transaction_id }, ...unreadWarning(answer) }
  } catch (err) {
    txLog.error('failed to match expense payout', err as Error)
    return failed(err)
  }
}
