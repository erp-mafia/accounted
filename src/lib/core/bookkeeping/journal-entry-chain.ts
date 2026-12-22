import { dbError } from '@/lib/errors/db-error'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { toError } from '@/lib/errors/to-error'
import { withAllLines } from '@/lib/bookkeeping/entry-lines'
import { k3TransitionRecordsVoucher } from './k3-transition-voucher'
import {
  readSieDeleteBlock,
  readSpendItemDeleteBlock,
  type SieDeleteBlock,
  type SpendItemDeleteBlock,
} from './voucher-delete-guard'

const log = createLogger('bookkeeping.journal_entry.chain')

export interface JournalEntryChainReaders {
  openingBalanceLeavesOut?: (supabase: SupabaseClient, companyId: string, entryId: string) => Promise<string[]>
}

/** Read the voucher and its bounded correction chain within the active company. */
export async function getJournalEntryChain(supabase: SupabaseClient, companyId: string, id: string, readers: JournalEntryChainReaders = {}) {
  // Fetch the requested entry with lines
  const { data: found, error } = await supabase
    .from('journal_entries')
    .select('*, lines:journal_entry_lines(*)')
    .eq('id', id)
    .eq('company_id', companyId)
    .maybeSingle()

  if (error) throw dbError(error)
  if (!found) return null
  // A verifikat of more than one page of rows reads the rest (a storno of 1 000+ rows).
  const entry = await withAllLines(supabase, found)

  // The related history (storno, rättelse): a failed lookup leaves the voucher readable with
  // history_unavailable, never an empty chain that reads as "no history". What depends on the
  // chain (correcting a voucher a later storno already undid) waits for a read that works.
  const readHistory = async () => {
    // Collect all related entry IDs by following FK links iteratively
    const visited = new Set<string>([id])
    const toVisit = new Set<string>()

    // Seed with direct FK references from this entry
    for (const fk of [entry.reverses_id, entry.reversed_by_id, entry.correction_of_id]) {
      if (fk && !visited.has(fk)) toVisit.add(fk)
    }

    // Also find entries that reference this entry (reverse lookup)
    const { data: referencing, error: referencingError } = await supabase
      .from('journal_entries')
      .select('id')
      .eq('company_id', companyId)
      .or(`reverses_id.eq.${id},reversed_by_id.eq.${id},correction_of_id.eq.${id}`)

    if (referencingError) throw dbError(referencingError, 'Journal entry chain')

    if (referencing) {
      for (const r of referencing) {
        if (!visited.has(r.id)) toVisit.add(r.id)
      }
    }

    // Iteratively expand (bounded) to handle multi-level correction chains
    const MAX_ITERATIONS = 10
    for (let i = 0; i < MAX_ITERATIONS && toVisit.size > 0; i++) {
      const batch = Array.from(toVisit)
      toVisit.clear()
      for (const bid of batch) visited.add(bid)

      const { data: batchEntries, error: batchEntriesError } = await supabase
        .from('journal_entries')
        .select('id, reverses_id, reversed_by_id, correction_of_id')
        .eq('company_id', companyId)
        .in('id', batch)

      if (batchEntriesError) throw dbError(batchEntriesError, 'Journal entry chain')
      if (!batchEntries) continue

      // Collect FK references from forward links
      for (const e of batchEntries) {
        for (const fk of [e.reverses_id, e.reversed_by_id, e.correction_of_id]) {
          if (fk && !visited.has(fk)) toVisit.add(fk)
        }
      }

      // Single reverse-lookup for the whole batch instead of one per entry
      const batchOr = batch
        .flatMap(bid => [
          `reverses_id.eq.${bid}`,
          `reversed_by_id.eq.${bid}`,
          `correction_of_id.eq.${bid}`,
        ])
        .join(',')

      const { data: refs, error: refsError } = await supabase
        .from('journal_entries')
        .select('id')
        .eq('company_id', companyId)
        .or(batchOr)

      if (refsError) throw dbError(refsError, 'Journal entry chain')

      if (refs) {
        for (const r of refs) {
          if (!visited.has(r.id)) toVisit.add(r.id)
        }
      }
    }

    // Fetch all chain entries (excluding the main entry itself) with lines
    const chainIds = Array.from(visited).filter((cid) => cid !== id)
    let chain: Array<typeof entry> = []

    if (chainIds.length > 0) {
      const { data: chainEntries, error: chainEntriesError } = await supabase
        .from('journal_entries')
        .select('*, lines:journal_entry_lines(*)')
        .eq('company_id', companyId)
        .in('id', chainIds)
        .order('created_at', { ascending: true })

      if (chainEntriesError) throw dbError(chainEntriesError, 'Journal entry chain')
      chain = await Promise.all((chainEntries || []).map((e) => withAllLines(supabase, e)))
    }
    return chain
  }
  let chain: Array<typeof entry> = []
  let historyUnavailable = false
  try {
    chain = await readHistory()
  } catch {
    historyUnavailable = true
  }

  // Check if entry is the last in its voucher series (enables delete button in
  // UI), by the rule delete_last_voucher applies: the highest number the series
  // holds. A cancelled verifikat keeps its number and counts; drafts hold none.
  let isLastInSeries = false
  if (entry.status === 'posted') {
    const { data: maxResult, error: maxResultError } = await supabase
      .from('journal_entries')
      .select('voucher_number')
      .eq('company_id', companyId)
      .eq('fiscal_period_id', entry.fiscal_period_id)
      .eq('voucher_series', entry.voucher_series)
      .neq('status', 'draft')
      .order('voucher_number', { ascending: false })
      .limit(1)
      .single()

    // Unknown: the voucher stays readable, only "Radera verifikat" is not offered.
    isLastInSeries = !maxResultError && maxResult?.voucher_number === entry.voucher_number
  }

  // Where the page would offer "Radera verifikat", whether the database
  // refuses that delete whatever the user does: an SIE-imported verifikat or
  // the storno of an undone SIE import (PH 212, crm#1438). The page then
  // offers no delete. The reversed original is in the chain already.
  let deleteBlock: SieDeleteBlock | null = null
  if (entry.status === 'draft' || isLastInSeries) {
    const original = entry.reverses_id
      ? chain.find((linked) => linked.id === entry.reverses_id)
      : undefined
    deleteBlock = await readSieDeleteBlock(supabase, companyId, entry, original)
  }

  // The verifikat a booked transition to K3 was posted with: the database
  // keeps its lines and its date and never deletes it, so the page offers
  // neither and points to the storno. Every other verifikat answers false
  // with no read. A failed read leaves the page offering what it did before
  // and the refusal to the database.
  let k3TransitionVoucher = false
  try {
    k3TransitionVoucher = await k3TransitionRecordsVoucher(supabase, companyId, entry)
  } catch (err) {
    log.warn('failed to read the K3 transition for the verifikat page', { entryId: id, error: toError(err).message })
  }

  // A card expense's verifikat that "Radera verifikat" would meet a refusal
  // for (spend_item_entry_delete_refusal, the rule delete_last_voucher
  // raises by): the page offers no delete and says what to do instead. Read
  // only where the delete is offered for a posted verifikat; a draft is
  // deleted whatever links it. A failed read leaves the page offering what
  // it did before and the refusal to the database.
  let spendItemDeleteBlock: SpendItemDeleteBlock | null = null
  if (isLastInSeries) {
    try {
      spendItemDeleteBlock = await readSpendItemDeleteBlock(supabase, companyId, entry.id)
    } catch (err) {
      log.warn('failed to read the card expense delete rule for the verifikat page', { entryId: id, error: toError(err).message })
    }
  }

  // The accounts a verifikat marked as the year's IB leaves out, where its mark
  // can be taken away (#5524): the page then offers that. Asked for an IB
  // only; a failed read offers nothing, as before.
  let openingBalanceLeavesOut: string[] = []
  if (entry.source_type === 'opening_balance' && entry.status === 'posted' && readers.openingBalanceLeavesOut) {
    try {
      openingBalanceLeavesOut = await readers.openingBalanceLeavesOut(supabase, companyId, entry.id)
    } catch (err) {
      log.warn('failed to read what the opening balance leaves out for the verifikat page', { entryId: id, error: toError(err).message })
    }
  }

  return {
    opening_balance_leaves_out: openingBalanceLeavesOut,
    entry, chain, history_unavailable: historyUnavailable, is_last_in_series: isLastInSeries, delete_block: deleteBlock,
    k3_transition_voucher: k3TransitionVoucher,
    spend_item_delete_block: spendItemDeleteBlock,
  }
}
