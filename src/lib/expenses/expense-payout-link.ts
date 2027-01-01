/**
 * Utlägg paid back by a verifikat that is already in the books: the link
 * marks the claims paid and books nothing. Every rule (whose claims, which
 * verifikat, how much it must debit) and what happens to the link when the
 * verifikat is corrected, reversed or deleted is SQL:
 * link_expense_claims_to_verifikat and its siblings (migration
 * 20261228165000). One implementation behind the dashboard, the v1 operation
 * expense-claims.link-payout and gnubok_link_expense_payout.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'

export interface ExpensePayoutLinkResult {
  batch_id: string
  journal_entry_id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  description: string | null
  claimant_name: string
  total_sek: number
  claim_count: number
}

/**
 * The refusal to pay out a claim that its own verifikat pays
 * (readClaimsPaidByOwnVerifikat): linking the claim to that verifikat closes it.
 */
export function paidByOwnVerifikat(claimId: string, journalEntryId: string): Extract<OperationOutcome<never>, { ok: false }> {
  return {
    ok: false,
    code: 'EXPENSE_PAYOUT_ALREADY_PAID',
    details: { claim_id: claimId, journal_entry_id: journalEntryId },
    messageSv:
      'Ett av utläggen är redan betalt. Verifikatet visar att köpet betalades med företagets pengar, så det finns ingen skuld att betala ut. Markera utlägget som betalt under Utlägg.',
    messageEn:
      "One of the expense claims is already paid: its voucher shows that the company's own money paid for the purchase, so nothing is owed. " +
      'Mark it as paid under Expenses, or link it to that voucher (details.journal_entry_id).',
  }
}

/** A verifikat the claims could be linked to. debited_sek: what it debits the accounts they are owed on. */
export interface ExpensePayoutLinkCandidate {
  journal_entry_id: string
  entry_date: string
  voucher_series: string | null
  voucher_number: number | null
  description: string | null
  debited_sek: number
}

/** The first of them, and how many more there are. */
export interface ExpensePayoutLinkOffer {
  candidates: ExpensePayoutLinkCandidate[]
  more: number
}

const LINK_CODES: Record<string, string> = {
  FORBIDDEN: 'FORBIDDEN',
  NO_CLAIMS: 'EXPENSE_PAYOUT_NO_CLAIMS',
  CLAIMS_NOT_FOUND: 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND',
  ALREADY_PAID: 'EXPENSE_PAYOUT_ALREADY_PAID',
  MIXED_CLAIMANTS: 'EXPENSE_PAYOUT_MIXED_CLAIMANTS',
  ON_PAYSLIP: 'EXPENSE_PAYOUT_ON_PAYSLIP',
  IN_BANK_PAYMENT: 'EXPENSE_PAYOUT_IN_BANK_PAYMENT',
  ENTRY_NOT_FOUND: 'EXPENSE_PAYOUT_LINK_VOUCHER_NOT_FOUND',
  ENTRY_NOT_ELIGIBLE: 'EXPENSE_PAYOUT_LINK_VOUCHER_NOT_ELIGIBLE',
  ENTRY_TOO_SMALL: 'EXPENSE_PAYOUT_LINK_VOUCHER_TOO_SMALL',
}

type LinkRpcAnswer =
  | ({ ok: true } & Omit<ExpensePayoutLinkResult, 'total_sek'> & { total_sek: number | string })
  | { ok: false; code: string; details?: Record<string, unknown> }

/**
 * Mark one person's registered claims paid by a verifikat already booked. A
 * dry run asks the same rules without the write.
 */
export async function linkExpensePayout(
  ctx: OperationContext,
  input: { claim_ids: string[]; journal_entry_id: string },
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<ExpensePayoutLinkResult>> {
  const args = {
    p_company_id: ctx.companyId,
    p_claim_ids: input.claim_ids,
    p_journal_entry_id: input.journal_entry_id,
    p_user_id: ctx.userId,
  }
  const { data, error } = options.dryRun
    ? await ctx.supabase.rpc('expense_payout_link_verdict', args)
    : await ctx.supabase.rpc('link_expense_claims_to_verifikat', args)
  if (error) return { ok: false, code: 'EXPENSE_PAYOUT_LINK_FAILED', error }

  // The jsonb answer is one object; a one-row array reads the same.
  const answer = (Array.isArray(data) ? data[0] : data) as LinkRpcAnswer
  if (!answer.ok) {
    return { ok: false, code: LINK_CODES[answer.code] ?? 'EXPENSE_PAYOUT_LINK_FAILED', details: answer.details }
  }
  const { ok: _ok, ...linked } = answer
  const result = { ...linked, total_sek: Number(linked.total_sek) }
  return options.dryRun ? { ok: true, dryRun: true, preview: result } : { ok: true, data: result, created: true }
}

/**
 * The verifikat the claims could be linked to: those that debit exactly their
 * sum, then the newest. Asked in the person's own session. Throws on a failed
 * read.
 */
export async function listExpensePayoutLinkCandidates(
  supabase: SupabaseClient,
  companyId: string,
  claimIds: string[],
): Promise<ExpensePayoutLinkOffer> {
  const { data, error } = await supabase.rpc('expense_payout_link_candidates', {
    p_company_id: companyId,
    p_claim_ids: claimIds,
  })
  if (error) throw error
  const rows = (data ?? []) as Array<ExpensePayoutLinkCandidate & { total_count: number }>
  return {
    candidates: rows.map(({ total_count: _total, ...row }) => ({ ...row, debited_sek: Number(row.debited_sek) })),
    more: rows.length === 0 ? 0 : rows[0].total_count - rows.length,
  }
}

/**
 * Take a link back: its claims are unpaid again and the verifikat is not
 * touched. Refused for a payout that booked its own verifikat (reverse that).
 */
export async function unlinkExpensePayout(
  ctx: OperationContext,
  batchId: string,
): Promise<OperationOutcome<{ batch_id: string; claim_count: number }>> {
  const { data, error } = await ctx.supabase.rpc('release_expense_payout_links', {
    p_company_id: ctx.companyId,
    p_batch_ids: [batchId],
  })
  if (error) return { ok: false, code: 'EXPENSE_PAYOUT_LINK_FAILED', error }
  if (!data) return { ok: false, code: 'EXPENSE_PAYOUT_LINK_NOT_FOUND' }
  return { ok: true, data: { batch_id: batchId, claim_count: data as number } }
}
