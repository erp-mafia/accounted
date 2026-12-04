import type { SupabaseClient } from '@supabase/supabase-js'
import { isUuid } from '@/lib/invariants/uuid'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { LEDGER_SETTLEMENT_TABLE } from './ledger-settlement-store'
import { MAX_LINK_REQUEST_PAIRS } from './limits'
import { parseAccountKey } from './schemas'

/**
 * One staged reconciliation_match as its approval meets it: how large a batch
 * one approval links, and, after an approval that was cut off, which of its
 * pairs stand linked.
 */

/**
 * The part of the proposals one staged reconciliation_match holds.
 *
 * gnubok_reconcile_match with use_proposals stages every proposal it can
 * link. The approval then links the pairs one after another inside one
 * request, and a batch larger than that request can finish was cut off by the
 * route's time limit: its first pairs linked, the rest not, and the operation
 * stuck in 'committing'. So a batch holds at most MAX_LINK_REQUEST_PAIRS
 * links, the cap explicit pairs already have, and the pairs after it are
 * staged by the next call, once this batch is approved and its rows are no
 * longer proposed.
 *
 * A link is one outside row: an N:1 pair links each of its rows, and a pair of
 * verifikat settled against each other counts as one. The pairs keep their
 * order and a pair is never divided (a skattekonto group and a 1:N split are
 * all or nothing), so the batch ends before the first pair that does not fit.
 * The first pair always goes in, so every call moves the work forward.
 */
export function oneApprovalBatch<P extends { external_ids: readonly string[] }>(
  pairs: readonly P[],
  maxLinks: number = MAX_LINK_REQUEST_PAIRS,
): { batch: P[]; left: P[] } {
  let links = 0
  for (const [index, pair] of pairs.entries()) {
    links += Math.max(1, pair.external_ids.length)
    if (index > 0 && links > maxLinks) return { batch: pairs.slice(0, index), left: pairs.slice(index) }
  }
  return { batch: [...pairs], left: [] }
}

/** A pair as a staged reconciliation_match stores it in params.pairs. */
export interface StagedMatchPair {
  external_ids: string[]
  journal_entry_ids: string[]
}

/**
 * The staged pairs of an operation's params, or null when they are not the
 * shape the tool stages (then nothing can be said about them).
 */
export function stagedMatchPairs(value: unknown): StagedMatchPair[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const pairs: StagedMatchPair[] = []
  for (const raw of value) {
    const pair = raw as { external_ids?: unknown; journal_entry_ids?: unknown } | null
    const externalIds = pair?.external_ids ?? []
    const journalEntryIds = pair?.journal_entry_ids
    if (!Array.isArray(externalIds) || !Array.isArray(journalEntryIds) || journalEntryIds.length === 0) return null
    if (![...externalIds, ...journalEntryIds].every(isUuid)) return null
    pairs.push({ external_ids: externalIds, journal_entry_ids: journalEntryIds })
  }
  return pairs
}

export interface StagedPairsLinked {
  /** Per staged pair, in order: it stands linked as staged. */
  linked: boolean[]
  /** Some row of the batch, or some pair of verifikat, stands linked as staged. */
  any: boolean
}

/**
 * Which staged pairs stand linked as staged, read from where the links are
 * written: a bank row's pointer (1:1 and N:1) or its bank_line links (1:N), a
 * skattekonto row's pointer, and for verifikat settled against each other one
 * live settlement holding them all. A pair stands linked when every outside
 * row of it is linked to one of its verifikat; an N:1 bank pair links its
 * rows one by one, so some of them may be. Whoever linked them, the batch or
 * a person since: what stands is what the person need not do again.
 *
 * Null for an account key the links do not exist on. Throws on a failed
 * read, so a caller never takes an unread link for a missing one.
 */
export async function readStagedPairsLinked(
  supabase: SupabaseClient,
  companyId: string,
  accountKey: string,
  pairs: StagedMatchPair[],
): Promise<StagedPairsLinked | null> {
  const account = parseAccountKey(accountKey)
  if (!account || account.kind === 'manual') return null

  const rowIds = [...new Set(pairs.flatMap((p) => p.external_ids))]
  const settledEntryIds = [...new Set(pairs.filter((p) => p.external_ids.length === 0).flatMap((p) => p.journal_entry_ids))]

  // Row id -> the verifikat it is linked to.
  const linkedTo = new Map<string, Set<string>>()
  const addLink = (rowId: string, journalEntryId: string | null) => {
    if (!journalEntryId) return
    const entries = linkedTo.get(rowId) ?? new Set<string>()
    entries.add(journalEntryId)
    linkedTo.set(rowId, entries)
  }
  const rowTable = account.kind === 'bank' ? 'transactions' : 'skattekonto_transactions'
  const pointers = await readInSlices<{ id: string; journal_entry_id: string | null }>(rowIds, (slice) =>
    supabase.from(rowTable).select('id, journal_entry_id').eq('company_id', companyId).in('id', slice),
  )
  if (pointers.error) throw new Error(`${rowTable} read failed: ${pointers.error.message}`)
  for (const row of pointers.data) addLink(row.id, row.journal_entry_id)

  if (account.kind === 'bank') {
    // A split row holds one bank_line link per verifikat: paged, as a slice of
    // rows can hold more links than one page.
    const links = await readInSlices<{ transaction_id: string; journal_entry_id: string }>(rowIds, async (slice) => ({
      data: await fetchAllRows<{ transaction_id: string; journal_entry_id: string }>(({ from, to }) =>
        supabase
          .from('transaction_voucher_links')
          .select('id, transaction_id, journal_entry_id')
          .eq('company_id', companyId)
          .in('transaction_id', slice)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      error: null,
    }))
    if (links.error) throw new Error(`transaction_voucher_links read failed: ${links.error.message}`)
    for (const link of links.data) addLink(link.transaction_id, link.journal_entry_id)
  }

  // Verifikat -> the live settlement it is in.
  const settlementOf = new Map<string, string>()
  const settlements = await readInSlices<{ settlement_id: string; journal_entry_id: string }>(settledEntryIds, (slice) =>
    supabase
      .from(LEDGER_SETTLEMENT_TABLE)
      .select('settlement_id, journal_entry_id')
      .eq('company_id', companyId)
      .in('journal_entry_id', slice)
      .is('undone_at', null),
  )
  if (settlements.error) throw new Error(`${LEDGER_SETTLEMENT_TABLE} read failed: ${settlements.error.message}`)
  for (const member of settlements.data) settlementOf.set(member.journal_entry_id, member.settlement_id)

  let any = false
  const linked = pairs.map((pair) => {
    if (pair.external_ids.length === 0) {
      const held = pair.journal_entry_ids.map((id) => settlementOf.get(id))
      const settled = held.every((id) => id !== undefined && id === held[0])
      any ||= settled
      return settled
    }
    const entries = new Set(pair.journal_entry_ids)
    const rowsLinked = pair.external_ids.filter((id) => [...(linkedTo.get(id) ?? [])].some((je) => entries.has(je))).length
    any ||= rowsLinked > 0
    return rowsLinked === pair.external_ids.length
  })
  return { linked, any }
}
