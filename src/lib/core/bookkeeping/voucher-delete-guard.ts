import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Verifikat that "Radera verifikat" (delete_last_voucher) can never delete,
 * whoever asks (PH 212, crm#1438). Two database triggers refuse them:
 *   - an SIE-imported verifikat (import_batch_id set): retain_sie_batch_entry
 *     (migration 20260911140532) refuses the DELETE with 55000. It leaves the
 *     ledger only with its whole import, by the import's batch storno;
 *   - the storno of a verifikat whose SIE import is undoing, undone or
 *     replaced: retain_sie_undo_reversal (migration 20261026003000) refuses
 *     the flip of the original back to 'posted' that delete_last_voucher
 *     makes, with P0001. Deleting it would make the import active again
 *     while the import says undone.
 *
 * The predicates below are the triggers' own, read before the RPC, so the
 * voucher page does not offer the action and the DELETE route answers a
 * typed 409 that names the way out instead of logging a failed RPC. The
 * triggers stay the authority: a read that fails here lets the RPC decide.
 */
export type SieDeleteBlock = 'sie_batch_entry' | 'sie_undo_storno'

/** Structured registry code the DELETE route answers for each block. */
export const SIE_DELETE_BLOCK_CODE: Record<SieDeleteBlock, string> = {
  sie_batch_entry: 'JOURNAL_ENTRY_DELETE_SIE_BATCH_ENTRY',
  sie_undo_storno: 'JOURNAL_ENTRY_DELETE_SIE_UNDO_STORNO',
}

interface SieImportState {
  job_state: string | null
  status: string | null
}

/** retain_sie_undo_reversal's import condition. */
export function isUndoneSieImport(row: SieImportState): boolean {
  return (
    row.job_state === 'undoing' ||
    row.job_state === 'undone' ||
    row.status === 'undone' ||
    row.status === 'replaced'
  )
}

export interface DeleteGuardEntry {
  import_batch_id?: string | null
  reverses_id?: string | null
}

export interface DeleteGuardOriginal {
  import_batch_id?: string | null
  status?: string | null
}

/**
 * Which trigger would refuse deleting this verifikat, or null. `original` is
 * the verifikat the entry reverses when the caller already holds it (the
 * chain route does); otherwise it is read here. Only a storno of an SIE
 * verifikat costs a second read (its import's state).
 */
export async function readSieDeleteBlock(
  supabase: SupabaseClient,
  companyId: string,
  entry: DeleteGuardEntry,
  original?: DeleteGuardOriginal | null,
): Promise<SieDeleteBlock | null> {
  if (entry.import_batch_id) return 'sie_batch_entry'
  if (!entry.reverses_id) return null

  let reversed = original
  if (reversed === undefined) {
    // read-error-ignored: the retain_sie_* triggers refuse the delete themselves; a failed read only loses the early typed 409
    const { data } = await supabase
      .from('journal_entries')
      .select('import_batch_id, status')
      .eq('id', entry.reverses_id)
      .eq('company_id', companyId)
      .maybeSingle()
    reversed = (data as DeleteGuardOriginal | null) ?? null
  }
  // The trigger fires only on the flip from 'reversed' back to 'posted'.
  if (!reversed?.import_batch_id || reversed.status !== 'reversed') return null

  // read-error-ignored: the retain_sie_undo_reversal trigger refuses the delete itself; a failed read only loses the early typed 409
  const { data: sieImport } = await supabase
    .from('sie_imports')
    .select('job_state, status')
    .eq('id', reversed.import_batch_id)
    .eq('company_id', companyId)
    .maybeSingle()
  return sieImport && isUndoneSieImport(sieImport as SieImportState) ? 'sie_undo_storno' : null
}

/**
 * The same refusals as the database raised them: the backstop when the
 * state changed between the read above and the RPC (an undo that started in
 * between).
 */
export function sieDeleteBlockFromDbError(error: { code?: unknown; message?: unknown } | null): SieDeleteBlock | null {
  const message = typeof error?.message === 'string' ? error.message : ''
  if (/SIE batch entries cannot be deleted/i.test(message)) return 'sie_batch_entry'
  if (/undone SIE import cannot be restored/i.test(message)) return 'sie_undo_storno'
  return null
}

/**
 * Verifikat "Radera verifikat" refuses for a card expense, by the rule
 * delete_last_voucher raises them with (spend_item_entry_delete_refusal,
 * migration 20261214161513; the rule has its home there):
 *   - 'spend_item_link': the verifikat a card expense is linked to, once
 *     the expense was booked before it. A storno corrects it;
 *   - 'spend_item_storno': a storno of a verifikat that released a card
 *     expense. A storno is never reversed, so it stays, and a wrong booking
 *     is corrected by a storno of the verifikat the expense is linked to.
 */
export type SpendItemDeleteBlock = 'spend_item_link' | 'spend_item_storno'

/** Structured registry code delete_last_voucher raises (PT409) for each block. */
export const SPEND_ITEM_DELETE_BLOCK_CODE: Record<SpendItemDeleteBlock, string> = {
  spend_item_link: 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK',
  spend_item_storno: 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO',
}

/** The block a registered refusal name stands for, or null. */
export function spendItemDeleteBlockOf(code: unknown): SpendItemDeleteBlock | null {
  for (const [block, registered] of Object.entries(SPEND_ITEM_DELETE_BLOCK_CODE)) {
    if (code === registered) return block as SpendItemDeleteBlock
  }
  return null
}

/**
 * Which card expense refusal deleting this posted verifikat would meet, or
 * null, read with the caller's client and rights, so the verifikat page
 * offers no delete the database refuses. The database stays the authority.
 * Throws when the read fails, so each door chooses how it fails.
 */
export async function readSpendItemDeleteBlock(
  supabase: SupabaseClient,
  companyId: string,
  entryId: string,
): Promise<SpendItemDeleteBlock | null> {
  const { data, error } = await supabase.rpc('spend_item_entry_delete_refusal', {
    p_company_id: companyId,
    p_entry_id: entryId,
  })
  if (error) throw new Error(error.message)
  return spendItemDeleteBlockOf(data)
}

/**
 * The storno that "Radera verifikat" leaves in place, by the names the
 * database refuses with (PT409): deleting it would bring back a verifikat
 * whose register has moved on. A payout of utlägg whose claims are unpaid
 * again (expense_payout_verifikat_restored), a payment that is off its
 * invoice, and a planenlig avskrivning that cannot go back to the asset
 * register (delete_last_voucher). Each registered message names the way on.
 */
const KEPT_STORNO_CODES = [
  'JOURNAL_ENTRY_DELETE_EXPENSE_PAYOUT_STORNO',
  'JOURNAL_ENTRY_DELETE_PAYMENT_STORNO',
  'JOURNAL_ENTRY_DELETE_DEPRECIATION_STORNO',
] as const

/** The registered refusal a storno is kept by, or null for any other name. */
export function keptStornoCodeOf(code: unknown): (typeof KEPT_STORNO_CODES)[number] | null {
  return KEPT_STORNO_CODES.find((registered) => registered === code) ?? null
}
