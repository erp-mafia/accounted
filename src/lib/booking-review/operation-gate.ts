/**
 * Hard blocks at the approval doors (accounted#130 step 2, #145, #166).
 *
 * A staged booking of a bank row (categorize_transaction), an utlägg
 * (create_expense_claim) or a supplier invoice from the Inkorg that a booking
 * review rule matches is approved only by a person in the app, one at a
 * time: never through v1, MCP, a grant or a bulk approval. When the company
 * has set booking_review limits (company_attest_limits), the person also
 * needs one that covers the amount. Both refusals come before the operation
 * is claimed (and, for an invoice, before an ankomstnummer is drawn), so it
 * stays pending for the person who may approve it. commit_journal_entry
 * holds the same line in SQL whatever the doors do, and an operation it
 * refuses goes back to pending too (commitPendingOperation). The supplier
 * invoice's judge lives with the doors that ask
 * (lib/pending-operations/staged-booking-review.ts): a bank-row module does
 * not reach into supplier invoices.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { PendingOperation } from '@/types'
import { bankRowFacts, grantCounterpartyKey, matchBookingReviewRules, vatClassesFromLines, vatClassesOfTreatment, type MatchedBookingReviewRule } from './match'
import { loadActiveBookingReviewRules } from './rules'

/** The operation types a hard block judges before their executor runs. */
export const BOOKING_REVIEW_OPERATION_TYPES: ReadonlySet<string> = new Set(['categorize_transaction', 'create_expense_claim'])

export interface OperationBookingReview {
  /** The rules that match; empty when what it books could not be judged and the company has rules. */
  matched: MatchedBookingReviewRule[]
  /** The bank row's (or the invoice's) amount in SEK: what a booking_review limit is judged on. */
  amountSek: number
}

type Line = { account_number: string; debit_amount?: number | string | null; credit_amount?: number | string | null }

function previewLines(preview: unknown): Line[] | null {
  const lines = (preview as { lines?: unknown } | null)?.lines
  if (!Array.isArray(lines) || lines.length === 0) return null
  const out: Line[] = []
  for (const line of lines) {
    const account = (line as { account_number?: unknown })?.account_number
    if (typeof account !== 'string') return null
    out.push(line as Line)
  }
  return out
}

/**
 * The rules the staged booking matches, or null when none does (or the
 * operation books no bank row). Judged on the lines its preview shows the
 * approver; a preview without lines is judged on its two accounts and the
 * staged VAT treatment.
 */
export async function operationBookingReview(
  supabase: SupabaseClient,
  companyId: string,
  op: Pick<PendingOperation, 'operation_type' | 'params' | 'preview_data'>,
): Promise<OperationBookingReview | null> {
  if (!BOOKING_REVIEW_OPERATION_TYPES.has(op.operation_type)) return null
  const rules = await loadActiveBookingReviewRules(supabase, companyId)
  if (rules.length === 0) return null

  if (op.operation_type === 'create_expense_claim') {
    const preview = (op.preview_data ?? {}) as {
      amount_sek?: number | string
      inbox_item_id?: string | null
      verifikat?: { lines?: unknown }
    }
    const lines = previewLines(preview.verifikat)
    if (!lines) return null
    let seller: string | null = null
    if (preview.inbox_item_id) {
      // read-error-ignored: this gate only stages early; commit_journal_entry refuses a matched booking whatever this read says (lib/booking-review/rules.ts)
      const { data } = await supabase
        .from('invoice_inbox_items')
        .select('extracted_data')
        .eq('id', preview.inbox_item_id)
        .eq('company_id', companyId)
        .maybeSingle()
      seller = ((data as { extracted_data?: { supplier?: { name?: string | null } } } | null)?.extracted_data?.supplier?.name) ?? null
    }
    const amountSek = Number(preview.amount_sek ?? 0)
    const party = { counterpartyKey: grantCounterpartyKey(seller, null, null), amountSek }
    const matched = matchBookingReviewRules(rules, {
      accounts: [...new Set(lines.map((line) => line.account_number))],
      bankRows: [party],
      vatClasses: vatClassesFromLines(lines),
    })
    return matched.length > 0 ? { matched, amountSek } : null
  }

  const txId = (op.params as { transaction_id?: unknown } | null)?.transaction_id
  if (typeof txId !== 'string') return null
  // read-error-ignored: this gate only stages early; commit_journal_entry refuses a matched booking whatever this read says (lib/booking-review/rules.ts)
  const { data: tx } = await supabase
    .from('transactions')
    .select('merchant_name, original_description, description, amount, amount_sek')
    .eq('id', txId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (!tx) return null
  const row = bankRowFacts(tx as Parameters<typeof bankRowFacts>[0])
  const lines = previewLines(op.preview_data)
  const preview = (op.preview_data ?? {}) as { debit_account?: unknown; credit_account?: unknown }
  const facts = lines
    ? { accounts: [...new Set(lines.map((l) => l.account_number))], bankRows: [row], vatClasses: vatClassesFromLines(lines) }
    : {
        accounts: [preview.debit_account, preview.credit_account].filter((a): a is string => typeof a === 'string'),
        bankRows: [row],
        vatClasses: vatClassesOfTreatment((op.params as { vat_treatment?: string | null } | null)?.vat_treatment ?? null),
      }
  const matched = matchBookingReviewRules(rules, facts)
  return matched.length > 0 ? { matched, amountSek: row.amountSek } : null
}

/**
 * Whether the person's booking_review limit covers the amount. No limits set
 * by the company: covered. Limits set, none for the person: not covered.
 */
export async function bookingReviewLimitCovers(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  amountSek: number,
): Promise<{ covered: boolean; limitSek: number | null }> {
  const { data, error } = await supabase
    .from('company_attest_limits')
    .select('user_id, max_amount_sek')
    .eq('company_id', companyId)
    .eq('scope', 'booking_review')
  // An unreadable table refuses nothing here: commit_reviewed_journal_entry
  // checks the same limit in the transaction that posts.
  if (error || !Array.isArray(data) || data.length === 0) return { covered: true, limitSek: null }
  const mine = (data as Array<{ user_id: string; max_amount_sek: number | string | null }>).find((r) => r.user_id === userId)
  if (!mine) return { covered: false, limitSek: null }
  if (mine.max_amount_sek === null) return { covered: true, limitSek: null }
  const limit = Number(mine.max_amount_sek)
  return { covered: limit >= amountSek, limitSek: limit }
}
