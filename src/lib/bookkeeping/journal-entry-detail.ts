import { createServiceClient } from '@/lib/supabase/server'
import { voucherOwnerOrNull } from '@/lib/core/bookkeeping/voucher-owner'
import { getJournalEntryChain, type JournalEntryChainReaders } from '@/lib/core/bookkeeping/journal-entry-chain'
import { getJournalEntryUnderlagReferences } from '@/lib/core/bookkeeping/journal-entry-references'
import { getJournalEntryRattelseLog } from '@/lib/core/bookkeeping/journal-entry-corrections'
import { resolvePeriodStatusForDate } from '@/lib/core/bookkeeping/period-service'
import type { OperationContext } from '@/lib/operations/types'
import type { JournalEntryDetailRead } from '@/lib/bookkeeping/journal-entry-detail-types'
import type { FiledVatPeriod } from '@/lib/vat/filed-period-for-date'
import type { SupabaseClient } from '@supabase/supabase-js'

/** Reads from blocks the ledger may not import: the caller (a route, a page) hands them in. */
export interface JournalEntryDetailReaders extends JournalEntryChainReaders {
  /** The filed momsperiod of each date (lib/vat). Without it the detail carries none. */
  filedVatPeriodsOfDates?: (supabase: SupabaseClient, companyId: string, dates: readonly string[]) => Promise<Map<string, FiledVatPeriod>>
}

/** One company-scoped reader for server-rendered vouchers and API refreshes. */
export async function getJournalEntryDetail(ctx: OperationContext, id: string, readers: JournalEntryDetailReaders = {}): Promise<JournalEntryDetailRead | null> {
  const { supabase, companyId, log } = ctx
  const optionalReadFailed = (error: unknown) => {
    log.warn('Optional voucher metadata unavailable', { error })
    return null
  }
  const chain = await getJournalEntryChain(supabase, companyId, id, readers)
  if (!chain) return null

  // Optional history can fail independently. Unknown period status keeps
  // inline corrections gated until the server can confirm an open period.
  const [references, retag, rattelse, period, owner, filedVat] = await Promise.all([
    getJournalEntryUnderlagReferences(supabase, companyId, id).catch(optionalReadFailed),
    supabase.from('dimension_retag_log')
      .select('id, line_id, old_dimensions, new_dimensions, actor, reason, created_at')
      .eq('company_id', companyId).eq('journal_entry_id', id)
      .order('created_at', { ascending: false }),
    getJournalEntryRattelseLog(
      ctx, id, () => createServiceClient(),
    ).catch(optionalReadFailed),
    resolvePeriodStatusForDate(supabase, companyId, chain.entry.entry_date).catch(optionalReadFailed),
    voucherOwnerOrNull(supabase, companyId, { id }),
    // The filed momsperiod the verifikat is dated in: a rättelse, a struck
    // line, a new date or a storno there changes a declaration already
    // filed, and the Rätta menu says so before the choice.
    readers.filedVatPeriodsOfDates
      ? readers.filedVatPeriodsOfDates(supabase, companyId, [chain.entry.entry_date])
        .then((rows) => rows.get(chain.entry.entry_date) ?? null)
        .catch(optionalReadFailed)
      : null,
  ])
  if (!references || retag.error || !rattelse?.ok || !period) {
    log.warn('Optional journal detail metadata unavailable', {
      references: references !== null, retag: !retag.error,
      rattelse: !!rattelse?.ok, period: period !== null,
    })
  }
  return {
    ...chain,
    // A failed correction-log read is unknown history, never an empty log: the page offers the
    // history retry and keeps corrections closed, as for a failed chain read.
    history_unavailable: chain.history_unavailable === true || !rattelse?.ok,
    owned_by: owner,
    period: period ? { ...period, filed_vat: filedVat } : null,
    references,
    // A failed read is unknown history: the page keeps the log it last read and offers a retry.
    retag_log: retag.error ? null : retag.data ?? [],
    rattelse_log: rattelse?.ok && !rattelse.dryRun ? rattelse.data as JournalEntryDetailRead['rattelse_log'] : [],
    period_status: period?.status ?? null,
  }
}
