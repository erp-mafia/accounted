import type { SupabaseClient } from '@supabase/supabase-js'
import { releaseBankRowsOfReversedEntry } from '@/lib/bookkeeping/engine'
import { toError } from '@/lib/errors/to-error'
import { createLogger, type Logger } from '@/lib/logger'

const moduleLog = createLogger('transactions.bank-row-after-storno')

/** What a door says when its storno went through and the row did not come back. */
export const BANK_ROW_NOT_RELEASED = {
  sv: 'Verifikationen är makulerad, men transaktionen kom inte tillbaka till Att bokföra. Kontakta supporten.',
  en: 'The voucher is reversed, but the transaction did not return to Att bokföra. Contact support.',
} as const

/**
 * Whether a storno released one bank row: the row no longer points at the
 * verifikat the storno reversed, neither by its pointer nor by a voucher link.
 *
 * reverseEntry releases every bank row the reversed verifikat anchored
 * (releaseBankRowsOfReversedEntry, lib/bookkeeping/engine.ts), the one place
 * that rule lives: the pointer, is_business, category, reconciliation_method
 * and the row's supplementary voucher links, then the voucher links to the
 * verifikat itself, on rows of that verifikat only. A release it cannot make
 * is logged there, and the storno stands. A door that answers for one row
 * (the uncategorize doors) asks here before it says the row is back in Att
 * bokföra, instead of resetting the row itself: the row's anchors are read,
 * and a row still on the reversed verifikat gets the same release once more.
 *
 * False when the row is still on the reversed verifikat after that, or
 * cannot be read: the door then says the storno went through and the row did
 * not come back (BANK_ROW_NOT_RELEASED). Logged once, through the door's
 * logger when it hands one in, with the ids and any failed read.
 */
export async function bankRowReleasedAfterStorno(
  supabase: SupabaseClient,
  companyId: string,
  transactionId: string,
  reversedEntryId: string,
  log: Logger = moduleLog,
): Promise<boolean> {
  const before = await readAnchors(supabase, companyId, transactionId, reversedEntryId)
  if (before.stillOn === false) return true
  await releaseBankRowsOfReversedEntry(supabase, companyId, reversedEntryId)
  const after = await readAnchors(supabase, companyId, transactionId, reversedEntryId)
  if (after.stillOn === false) return true
  const readError = after.error ?? before.error
  log.error('bank row not confirmed back after its storno', readError === undefined ? undefined : toError(readError), {
    companyId,
    transactionId,
    journalEntryId: reversedEntryId,
  })
  return false
}

/**
 * Whether the row still points at the verifikat, by its pointer or by a
 * voucher link (a bulk booking anchors a row through the link); null, with
 * the error, when either cannot be read.
 */
async function readAnchors(
  supabase: SupabaseClient,
  companyId: string,
  transactionId: string,
  entryId: string,
): Promise<{ stillOn: boolean | null; error?: unknown }> {
  const [row, links] = await Promise.all([
    supabase
      .from('transactions')
      .select('journal_entry_id')
      .eq('id', transactionId)
      .eq('company_id', companyId)
      .maybeSingle(),
    supabase
      .from('transaction_voucher_links')
      .select('id')
      .eq('company_id', companyId)
      .eq('transaction_id', transactionId)
      .eq('journal_entry_id', entryId)
      .limit(1),
  ])
  const error = row.error ?? links.error
  if (error) return { stillOn: null, error }
  const pointer = (row.data as { journal_entry_id: string | null } | null)?.journal_entry_id === entryId
  const linked = ((links.data as unknown[] | null) ?? []).length > 0
  return { stillOn: pointer || linked }
}
