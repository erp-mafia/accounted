/**
 * GET /api/v1/companies/{companyId}/reconciliation/bank/status
 *
 * Snapshot of bank reconciliation health: counts of matched / unmatched
 * transactions and GL lines for the requested window. Read-only, no
 * dry-run, no idempotency.
 */
import { z } from 'zod'
import { ok } from '@/lib/api/v1/response'
import { registerEndpoint, dataEnvelope } from '@/lib/api/v1/registry'
import { withApiV1 } from '@/lib/api/v1/with-api-v1'
import { v1ErrorResponse, v1ValidationError } from '@/lib/api/v1/errors'
import { getReconciliationStatus } from '@/lib/reconciliation/bank-reconciliation'
import { DEFAULT_SETTLEMENT_ACCOUNT } from '@/lib/reconciliation/cash-account-scope'
import { readSettlementCashAccount } from '@/lib/api/v1/settlement-cash-account'
import { ISO_DATE_MESSAGE, ISO_DATE_RE } from '@/lib/invariants/iso-date'
import { ACCOUNT_NUMBER_MESSAGE, ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'

// Mirrors ReconciliationStatus from lib/reconciliation/bank-reconciliation.ts:
// the handler passes that object straight through. This schema previously
// documented a different, invented shape (matched_transactions, bank_balance,
// total_unmatched_amount, …) that the endpoint never returned; any client coded
// against it read undefined for every field except difference.
const StatusResponse = z.object({
  /** Sum of bank-feed transactions in the window (the bank side), excluding ignored rows. */
  bank_transaction_total: z.number(),
  /** Sum of ignored bank transactions in the window. Informational: not part of bank_transaction_total or difference. */
  ignored_transaction_total: z.number(),
  ignored_transaction_count: z.number().int(),
  /** Full ledger balance on the account incl. opening balance: matches the balance sheet.
   *  null on a foreign-currency account whose opening balance is not known in that currency. */
  gl_1930_balance: z.number().nullable(),
  /** Ledger movement excluding opening balance: what `difference` compares against. */
  gl_1930_period_movement: z.number(),
  /** What the account opened on, in the account's currency: the opening balance of
   *  the window, or what stood on the account the day before a window that starts
   *  later. On a foreign-currency account it is the opening balance in the window,
   *  which is booked in SEK and read from the ledger before it; null when that
   *  ledger does not say (an imported first year, history booked in SEK only). */
  gl_1930_opening_balance: z.number().nullable(),
  /** Net storno/correction activity in the window. Informational; included in the movement. */
  gl_1930_correction_adjustment: z.number(),
  /** bank_transaction_total minus gl_1930_period_movement: how far apart the two
   *  sides stand. Expected to be large mid-year; see unexplained_difference. */
  difference: z.number(),
  is_reconciled: z.boolean(),
  matched_count: z.number().int(),
  unmatched_transaction_count: z.number().int(),
  /** Sum of the unmatched bank transactions: one of the two components of difference. */
  unmatched_transaction_total: z.number(),
  unmatched_gl_line_count: z.number().int(),
  /** Sum of the unmatched ledger lines, signed like a bank movement. null on a
   *  foreign account, whose candidate lines carry no amount in that currency. */
  unmatched_gl_line_total: z.number().nullable(),
  /** Verifikat in the window settled against verifikat dated outside it (a wrong
   *  verifikat whose hand-made correction was booked in another period): explained,
   *  so not in unmatched_gl_line_count. */
  settled_gl_entry_count: z.number().int(),
  /** Their sum on the account; zero when no settlement crosses the window edge. */
  settled_gl_line_total: z.number(),
  /** difference - unmatched_transaction_total + unmatched_gl_line_total +
   *  settled_gl_line_total: what is left once the work lists and the settled
   *  verifikat are accounted for. null when the GL total is. */
  unexplained_difference: z.number().nullable(),
  /** The first day the bank side covers: the account's earliest bank row (feed, file or created). null without rows. */
  history_start: z.string().nullable(),
  /** Verifikat in the window dated before history_start with no bank link: outside difference, the counts and unexplained_difference. */
  before_history_count: z.number().int(),
  before_history_total: z.number(),
  /** Ledger balance just before the comparison starts; null when history_start is not inside the window. */
  ledger_balance_before_start: z.number().nullable(),
  /** The bank's saldo at history_start from its last reported balance; null when it reports none. */
  saldo_at_start: z.number().nullable(),
  /** saldo_at_start minus ledger_balance_before_start. Informational: in neither difference nor is_reconciled. */
  opening_difference: z.number().nullable(),
})

const StatusQuery = z.object({
  date_from: z
    .string()
    .regex(ISO_DATE_RE, ISO_DATE_MESSAGE)
    .optional()
    .describe('YYYY-MM-DD. Window start (inclusive). Omit for no lower bound.'),
  date_to: z
    .string()
    .regex(ISO_DATE_RE, ISO_DATE_MESSAGE)
    .optional()
    .describe('YYYY-MM-DD. Window end (inclusive). Omit for no upper bound.'),
  // Settlement account (BAS code), e.g. '1930' / '1932'. Defaults to 1930.
  account_number: z
    .string()
    .regex(ACCOUNT_NUMBER_RE, ACCOUNT_NUMBER_MESSAGE)
    .optional()
    .describe('Settlement account (4-digit BAS number of a bank account, e.g. 1932). Default: 1930. Any other number must belong to one of the company\'s cash accounts.'),
})

registerEndpoint({
  operation: 'reconciliation.bank.status',
  method: 'GET',
  path: '/api/v1/companies/:companyId/reconciliation/bank/status',
  summary: 'Bank-reconciliation health snapshot.',
  description:
    'Returns matched / unmatched counts and the balance delta between the bank ledger and the GL for the requested window. Optional ?date_from / ?date_to (default: company history).',
  useWhen:
    'You\'re building a dashboard widget, an audit report, or a pre-close check that needs to know how many bank transactions are still unbooked.',
  doNotUseFor:
    'Running the matcher: that\'s POST `/reconciliation/bank/run`. Per-transaction detail: use the transaction list with `?status=unbooked`.',
  pitfalls: [
    'A non-zero difference is normal between sync runs (uncleared cheques, in-flight transfers). Investigate only if it persists across reconciliations.',
    'difference compares against gl_1930_period_movement (movement excl. opening balance), NOT gl_1930_balance. Do not display gl_1930_balance next to difference.',
    'On a SEK account gl_1930_balance is what the balance sheet shows on date_to, wherever the window starts, and gl_1930_opening_balance is what the account opened on: for a window that starts inside a year, what stood on it the day before. Verifikat dated before the first bank transaction are in neither gl_1930_opening_balance nor gl_1930_period_movement, so the two need not add up to the balance.',
    'is_reconciled means |difference| < 0.01 for the window, an aggregate check, not a per-transaction guarantee.',
    'Judge health on unexplained_difference, NOT on difference. difference is just the gap between the two sides and is expected to be large mid-year; it is fully explained while every krona of it sits in unmatched_transaction_total, unmatched_gl_line_total or settled_gl_line_total. A non-zero unexplained_difference is the real finding: a matched pair disagreeing in amount, a voucher with several lines on the account, or a storno/correction line the candidate list hides.',
    'Ignored transactions are excluded from bank_transaction_total and difference (they never get a ledger counterpart); their count and sum are reported separately.',
    'On a foreign-currency account gl_1930_balance and gl_1930_opening_balance are null when the opening balance is not known in that currency: it is booked in SEK, and the ledger before it does not say what it is in the currency (an imported first year, or history booked in SEK only). The account still reconciles on its movement: difference and is_reconciled do not use the opening balance.',
  ],
  example: {
    response: {
      data: {
        bank_transaction_total: 48150,
        ignored_transaction_total: 0,
        ignored_transaction_count: 0,
        gl_1930_balance: 98150,
        gl_1930_period_movement: 48150,
        gl_1930_opening_balance: 50000,
        gl_1930_correction_adjustment: 0,
        difference: 0,
        is_reconciled: true,
        matched_count: 142,
        unmatched_transaction_count: 3,
        unmatched_transaction_total: 1250,
        unmatched_gl_line_count: 2,
        unmatched_gl_line_total: 1250,
        settled_gl_entry_count: 0,
        settled_gl_line_total: 0,
        unexplained_difference: 0,
      },
      meta: { request_id: 'req_…', api_version: '2026-05-12' },
    },
  },
  scope: 'transactions:read',
  risk: 'low',
  idempotent: true,
  reversible: false,
  dryRunSupported: false,
  request: { query: StatusQuery },
  response: { success: dataEnvelope(StatusResponse) },
})

export const GET = withApiV1<{ params: Promise<{ companyId: string }> }>(
  'reconciliation.bank.status',
  async (request, ctx) => {
    const url = new URL(request.url)
    const parsed = StatusQuery.safeParse({
      date_from: url.searchParams.get('date_from') ?? undefined,
      date_to: url.searchParams.get('date_to') ?? undefined,
      account_number: url.searchParams.get('account_number') ?? undefined,
    })
    if (!parsed.success) return v1ValidationError(ctx, parsed.error)

    const accountNumber = parsed.data.account_number ?? DEFAULT_SETTLEMENT_ACCOUNT
    const settlement = await readSettlementCashAccount(ctx, accountNumber)
    if (!settlement.ok) return settlement.response
    const { cashAccount } = settlement

    try {
      const status = await getReconciliationStatus(
        ctx.supabase,
        ctx.companyId!,
        parsed.data.date_from,
        parsed.data.date_to,
        accountNumber,
        (cashAccount?.currency as string | undefined) ?? 'SEK',
        cashAccount?.id as string | undefined,
        // Only the primary account claims unassigned (NULL cash_account_id) rows.
        Boolean(cashAccount?.is_primary),
      )
      return ok(status, { requestId: ctx.requestId })
    } catch (err) {
      return v1ErrorResponse(err, ctx.log, { requestId: ctx.requestId })
    }
  },
)
