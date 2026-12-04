/**
 * The bank row's half of a clearing booking (contract: clearing-proposals.ts),
 * for both doors that book a bank row: the proposal's own booking
 * (categorize-core.ts) and the person's own lines on the booking screen or in
 * the booking dialog (POST /api/transactions/[id]/book). Either way the
 * record (a payout) is claimed for the row before its verifikat is written,
 * let go when no verifikat stands, and settled with its underlag once one
 * does.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { CLEARING_PROPOSERS } from '@/lib/composition/clearing-proposals'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { linkBasisColumns } from '@/lib/links/stamp'
import type { Logger } from '@/lib/logger'
import { equalOre, sumOre } from '@/lib/money'
import type { ClearingBooking, ClearingBookingLine, ClearingRef } from '@/lib/transactions/clearing-proposals'

/** The proposer that books a clearing proposal's record, when one does. */
export function clearingBookingFor(ref: ClearingRef | null | undefined): ClearingBooking | null {
  if (!ref) return null
  return CLEARING_PROPOSERS.find((p) => p.id === ref.proposer)?.booking ?? null
}

/**
 * Whether lines the person typed still book the record: every account the
 * record's own lines credit (a payout: its clearing account, gross) is
 * credited by the same amount, net. Fees and their VAT may be booked as the
 * person sees fit. Lines that replaced the clearing line book something
 * else, and the record is left alone: not marked booked, and its
 * specification is not filed on a verifikat that does not book it.
 */
export function typedLinesBookClearing(
  planned: readonly ClearingBookingLine[],
  typed: readonly { account_number: string; debit_amount?: number | null; credit_amount?: number | null }[],
): boolean {
  const netCredit = (lines: typeof typed, account: string) =>
    sumOre(lines.filter((l) => l.account_number === account).map((l) => Number(l.credit_amount ?? 0) - Number(l.debit_amount ?? 0)))
  const credited = [...new Set(planned.filter((l) => l.credit_amount > 0).map((l) => l.account_number))]
  return credited.length > 0 && credited.every((account) => equalOre(netCredit(typed, account), netCredit(planned, account)))
}

/**
 * After a verifikat that could not be linked to its row: the record is free
 * for the next booking only once the orphan is known reversed. A storno that
 * failed leaves it posted, and the record stays claimed by this row (whose
 * next booking takes it again).
 */
export async function releaseClearingAfterOrphan(
  supabase: SupabaseClient,
  companyId: string,
  booking: ClearingBooking,
  ref: ClearingRef,
  transactionId: string,
  journalEntryId: string,
  log: Logger,
): Promise<void> {
  const { data: orphan, error: orphanError } = await supabase
    .from('journal_entries')
    .select('status')
    .eq('id', journalEntryId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (orphanError || !orphan || (orphan as { status: string }).status === 'posted') {
    log.error('clearing record kept claimed: the orphaned verifikat may still be posted', orphanError ?? undefined, { journalEntryId })
    return
  }
  await booking.release(supabase, companyId, ref.ref, transactionId).catch((err: unknown) =>
    log.warn('failed to release the clearing record (it stays claimed)', { error: err instanceof Error ? err.message : String(err) }),
  )
}

/**
 * The record now points at its verifikat, which also gets the record's
 * underlag (a payout's specification). Never fails the booking: the
 * verifikat stands, and a missing specification shows as missing underlag.
 */
export async function settleClearing(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  booking: ClearingBooking,
  ref: ClearingRef,
  transactionId: string,
  journalEntryId: string,
  log: Logger,
): Promise<void> {
  const underlag = await booking.settle(supabase, companyId, userId, ref.ref, transactionId, journalEntryId)
  if (!underlag) return
  try {
    await uploadDocument(
      supabase,
      userId,
      companyId,
      { name: underlag.name, buffer: underlag.bytes.buffer, type: underlag.type },
      {
        upload_source: 'system',
        journal_entry_id: journalEntryId,
        linkBasis: linkBasisColumns('system_derived'),
        idempotency_key: underlag.idempotencyKey,
        extractionOwner: 'none',
      },
    )
  } catch (err) {
    log.error('failed to file the clearing record\'s underlag', err as Error, { journalEntryId })
  }
}
