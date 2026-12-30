import type { SupabaseClient } from '@supabase/supabase-js'
import type { CommitActor } from '@/lib/bookkeeping/actor-context'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import { planResultAppropriation, postResultAppropriation } from '@/lib/core/bookkeeping/result-appropriation-service'
import { equalOre, roundOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import { makeNotice, type ImportNotice } from './notices'
import { fileResultTransfer, resultTransferAccounts, type FileResultTransfer } from './sie-result-transfer-shape'
import type { OpeningBalanceDifference, SIEResultTransfer } from './types'

/**
 * Last year's result, moved the way the file's #IB moves it.
 *
 * A year imported on top of the year before opens on that year's closing
 * balance (sie-continuity.ts), with last year's result still on the result
 * account (aktiebolag 2099): nothing moves it at the year shift unless the
 * file holds a verifikat that does. Many programs move it in the next year's
 * #IB instead, onto 2098 or straight onto 2091, so the books differed from
 * the file on those two accounts year after year, and the year-end close
 * refused to run until the move was booked by hand.
 *
 * When that move is all the opening balance differs from the file's #IB by,
 * the import books it: the year-end's own omföring (planResultAppropriation),
 * dated the year's first day, onto the account the file's #IB uses. The
 * amount must be the one the year-end would move. Anything else is not
 * explained by the omföring, so nothing is booked and the difference stays
 * the warning it was (continuityNotices). Which differences are that move is
 * fileResultTransfer's (sie-result-transfer-shape.ts, client-safe).
 *
 * The verifikat is the omföring's own, as the close's is: an undo of the
 * import leaves it, and the next import of the year finds it and books none.
 */

const sek = (amount: number) => formatCurrency(amount, 'SEK', { minimumFractionDigits: 2 })

interface BookedOmforing {
  id: string
  voucher: string
  date: string
  /** Credit-positive balance per account. */
  net: Map<string, number>
}

/** The period's live omföringar (source_type result_appropriation), with their lines. */
async function bookedOmforingar(supabase: SupabaseClient, companyId: string, periodId: string): Promise<BookedOmforing[]> {
  type Line = {
    journal_entry_id: string
    account_number: string
    debit_amount: number | string
    credit_amount: number | string
    journal_entries: { id: string; voucher_series: string | null; voucher_number: number | null; entry_date: string }
  }
  const lines = await fetchEntryLines<Line>({
    supabase,
    lineColumns: 'journal_entry_id, account_number, debit_amount, credit_amount',
    entryColumns: 'id, voucher_series, voucher_number, entry_date',
    filterEntries: (q: EntryLinesQuery) =>
      q.eq('company_id', companyId).eq('fiscal_period_id', periodId)
        .eq('source_type', 'result_appropriation').eq('status', 'posted'),
  })
  const byEntry = new Map<string, BookedOmforing>()
  for (const line of lines) {
    const entry = line.journal_entries
    let booked = byEntry.get(line.journal_entry_id)
    if (!booked) {
      booked = { id: line.journal_entry_id, voucher: formatVoucher(entry), date: entry.entry_date, net: new Map() }
      byEntry.set(line.journal_entry_id, booked)
    }
    const net = (booked.net.get(line.account_number) ?? 0) + Number(line.credit_amount) - Number(line.debit_amount)
    booked.net.set(line.account_number, roundOre(net))
  }
  return [...byEntry.values()]
}

/**
 * The file has moved last year's result, `moved`, the year has no omföring
 * and the year-end's plan is the same one, but the import could not book it.
 */
export class ResultTransferNotBookedError extends Error {
  constructor(readonly moved: Pick<SIEResultTransfer, 'from' | 'to' | 'amount'>, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'ResultTransferNotBookedError'
  }
}

/** Whether a booked omföring moves exactly what the file's #IB moved, and nothing else. */
function movesAsFile(booked: BookedOmforing, resultAccount: string, file: FileResultTransfer): boolean {
  return booked.net.size === 2 && equalOre(booked.net.get(resultAccount) ?? 0, -file.net) &&
    equalOre(booked.net.get(file.account) ?? 0, file.net)
}

/**
 * After a continuation import's verifikat are in: the omföring that explains
 * the opening balance against the file's #IB (fileResultTransfer), booked
 * now, or found when the year already has it (an earlier attempt of this
 * import, an earlier import of the year, the close). Null when the
 * differences are not that omföring, when the year-end would move another
 * amount, or for a form that carries no result forward (enskild firma).
 *
 * The verifikat is booked for `actor`, the one that submitted the import, as
 * the import's own verifikat are. Throws ResultTransferNotBookedError when
 * it could not be booked, and any other error when a read failed: whether the
 * year needs it is then not known (the year may hold another omföring). A
 * later try finds what an earlier one booked, so the caller can ask again.
 * Two runs at once could each find none, so `mayPost` asks whether this one
 * still holds the import, and the year is read once more after it.
 */
export async function bookFileResultTransfer(
  supabase: SupabaseClient,
  input: {
    companyId: string
    fiscalPeriodId: string
    userId: string
    actor: CommitActor | null
    differences: readonly OpeningBalanceDifference[]
    /** Awaited before the verifikat is written; throws when this run may no longer write it. */
    mayPost: () => Promise<unknown>
  },
): Promise<SIEResultTransfer | null> {
  const { companyId, fiscalPeriodId } = input
  // The omföring differs on exactly two accounts: read nothing for any other set.
  if (input.differences.length !== 2) return null
  const accounts = resultTransferAccounts(await resolveCompanyEntityType(supabase, companyId))
  if (!accounts) return null
  const file = fileResultTransfer(input.differences, accounts)
  if (!file) return null
  const closing = accounts.result
  const moved = { from: closing, to: file.account, amount: roundOre(Math.abs(file.net)) }
  const found = (booked: BookedOmforing[]): SIEResultTransfer | null => {
    const same = booked.find((entry) => movesAsFile(entry, closing, file))
    return same ? { entryId: same.id, voucher: same.voucher, date: same.date, ...moved } : null
  }
  const booked = await bookedOmforingar(supabase, companyId, fiscalPeriodId)
  if (booked.length > 0) return found(booked)

  // The year-end's plan decides the amount, from the books: what the file
  // moved must be exactly that, between the same two accounts.
  const plan = await planResultAppropriation(supabase, companyId, fiscalPeriodId, { to: file.to })
  if (!plan || !equalOre(plan.net, file.net) || plan.resultAccount !== closing || plan.priorResultAccount !== file.account) {
    return null
  }
  // From here on it is known to be due, whatever fails.
  const notBooked = (err: unknown): never => { throw new ResultTransferNotBookedError(moved, err) }
  await input.mayPost().catch(notBooked)
  // The plan took its time: another door may have booked one meanwhile.
  const meanwhile = await bookedOmforingar(supabase, companyId, fiscalPeriodId).catch(notBooked)
  if (meanwhile.length > 0) return found(meanwhile)
  const post = () => postResultAppropriation(supabase, companyId, input.userId, plan)
  const entry = await (input.actor ? runWithActor(input.actor, post) : post()).catch(notBooked)
  return { entryId: entry.id, voucher: formatVoucher(entry), date: plan.periodStart, ...moved }
}

/** The import result's sentence and its structured twin for an omföring the import could not book. */
export function resultNotTransferredNotice({ moved }: ResultTransferNotBookedError): { text: string; notice: ImportNotice } {
  const amount = sek(moved.amount)
  return {
    text: `Filen har flyttat föregående års resultat, ${amount}, från konto ${moved.from} till ${moved.to}, men importen kunde inte ` +
      'bokföra den omföringen. Bokför den själv på årets första dag om den saknas, innan du importerar nästa år.',
    notice: makeNotice('sie_result_not_transferred', 'action', { amount, from: moved.from, to: moved.to }),
  }
}

/** The same two when it could not be read whether the difference is last year's result, or whether the year has an omföring. */
export function resultTransferNotCheckedNotice(): { text: string; notice: ImportNotice } {
  return {
    text: 'Har filen flyttat föregående års resultat till ett annat konto kan omföringen saknas i bokföringen: importen kunde inte ' +
      'kontrollera det. Titta efter en omföring av resultatet bland årets verifikat innan du bokför något för skillnaden.',
    notice: makeNotice('sie_result_not_checked', 'action'),
  }
}

/** The import result's sentence and its structured twin for the omföring. */
export function resultTransferNotice(transfer: SIEResultTransfer): { text: string; notice: ImportNotice } {
  const amount = sek(transfer.amount)
  return {
    text: `Föregående års resultat, ${amount}, är omfört från konto ${transfer.from} till ${transfer.to} med ` +
      `verifikation ${transfer.voucher} den ${transfer.date}, så att kontona stämmer med filens ingående balans.`,
    notice: makeNotice('sie_result_transferred', 'info',
      { amount, from: transfer.from, to: transfer.to, voucher: transfer.voucher, date: transfer.date }),
  }
}
