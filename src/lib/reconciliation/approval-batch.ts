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
 * stuck in 'committing'. So the proposals in a batch take at most
 * MAX_LINK_REQUEST_PAIRS links, the cap explicit pairs already have, and the
 * proposals after them are staged by the next call, once this batch is
 * approved and its rows are no longer proposed.
 *
 * A pair the caller named (`named`) always stays: it is what the caller
 * chose, capped by the request schema, and a proposal never brings it back.
 * Its links count first. A link is one outside row: an N:1 pair links each of
 * its rows, and a pair of verifikat settled against each other counts as one.
 * The pairs keep their order and a pair is never divided (a skattekonto group
 * and a 1:N split are all or nothing), so the proposals end before the first
 * one that does not fit. With nothing named, the first proposal always goes
 * in, so every call moves the work forward.
 */
export function oneApprovalBatch<P extends { external_ids: readonly string[] }>(
  pairs: readonly P[],
  options: { named?: (pair: P) => boolean; maxLinks?: number } = {},
): { batch: P[]; left: P[] } {
  const named = options.named ?? (() => false)
  const maxLinks = options.maxLinks ?? MAX_LINK_REQUEST_PAIRS
  const linksOf = (pair: P) => Math.max(1, pair.external_ids.length)
  let links = pairs.filter(named).reduce((sum, pair) => sum + linksOf(pair), 0)
  const batch: P[] = []
  const left: P[] = []
  for (const pair of pairs) {
    if (named(pair)) {
      batch.push(pair)
    } else if (left.length === 0 && (links === 0 || links + linksOf(pair) <= maxLinks)) {
      batch.push(pair)
      links += linksOf(pair)
    } else {
      left.push(pair)
    }
  }
  return { batch, left }
}

/** A pair as a staged reconciliation_match stores it in params.pairs. */
export interface StagedMatchPair {
  external_ids: string[]
  journal_entry_ids: string[]
  allocations?: unknown
  allow_remainder?: unknown
}

/**
 * The staged pairs of an operation's params, as staged (allocations and
 * allow_remainder kept), or null when they are not the shape the tool stages
 * (then nothing can be said about them).
 */
export function stagedMatchPairs(value: unknown): StagedMatchPair[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const pairs: StagedMatchPair[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const pair = raw as Record<string, unknown>
    const externalIds = pair.external_ids ?? []
    const journalEntryIds = pair.journal_entry_ids
    if (!Array.isArray(externalIds) || !Array.isArray(journalEntryIds) || journalEntryIds.length === 0) return null
    if (![...externalIds, ...journalEntryIds].every(isUuid)) return null
    pairs.push({ ...pair, external_ids: externalIds, journal_entry_ids: journalEntryIds })
  }
  return pairs
}

export interface StagedPairsLinked {
  /** Per staged pair, in order: it stands linked as staged. */
  linked: boolean[]
  /** Some row of the batch, or some pair of verifikat, stands linked as staged. */
  any: boolean
}

/** The bank account's ledger account, where its settlements are recorded; null when the account is gone. */
async function bankLedgerAccount(supabase: SupabaseClient, companyId: string, cashAccountId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('ledger_account')
    .eq('company_id', companyId)
    .eq('id', cashAccountId)
    .maybeSingle<{ ledger_account: string }>()
  if (error) throw new Error(`cash_accounts read failed: ${error.message}`)
  return data?.ledger_account ?? null
}

/**
 * Which staged pairs stand linked as staged, read from where the links are
 * written: a bank row's pointer (1:1 and N:1) or its bank_line links (1:N), a
 * skattekonto row's pointer, and one live settlement holding verifikat
 * settled against each other (on the bank's own account) or the rest of a
 * skattekonto row split over several verifikat. A pair stands linked when
 * every outside row of it is linked to one of its verifikat (and a split's
 * other verifikat are settled); an N:1 bank pair links its rows one by one
 * unless the verifikat books their net, so some of them may be. Whoever linked them, the batch or a person since:
 * what stands is what the person need not do again.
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

  // Row id -> the verifikat it is linked to.
  const linkedTo = new Map<string, Set<string>>()
  const addLink = (rowId: string, journalEntryId: string | null) => {
    if (!journalEntryId) return
    const entries = linkedTo.get(rowId) ?? new Set<string>()
    entries.add(journalEntryId)
    linkedTo.set(rowId, entries)
  }
  const rowIds = [...new Set(pairs.flatMap((p) => p.external_ids))]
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

  // Pairs a settlement completes: verifikat settled against each other (no
  // outside row), and a skattekonto row split over several verifikat, whose
  // pointer names one of them and whose settlement holds the others.
  const settles = (pair: StagedMatchPair) =>
    pair.external_ids.length === 0 || (account.kind === 'skattekonto' && pair.journal_entry_ids.length > 1)
  // Verifikat -> the live settlements it is in: a verifikat may be settled on
  // more than one account (a transfer between two bank accounts), so a pair
  // asks for one settlement holding all of it.
  const settlementsOf = new Map<string, Set<string>>()
  const settledEntryIds = [...new Set(pairs.filter(settles).flatMap((p) => p.journal_entry_ids))]
  // A bank pair's settlement is one on the bank's own ledger account; a
  // skattekonto split's is the one that holds the split's other verifikat.
  const ownAccount =
    account.kind === 'bank' && settledEntryIds.length > 0 ? await bankLedgerAccount(supabase, companyId, account.cashAccountId) : null
  if (settledEntryIds.length > 0 && (account.kind === 'skattekonto' || ownAccount)) {
    const settlements = await readInSlices<{ settlement_id: string; journal_entry_id: string; account_number: string }>(
      settledEntryIds,
      (slice) =>
        supabase
          .from(LEDGER_SETTLEMENT_TABLE)
          .select('settlement_id, journal_entry_id, account_number')
          .eq('company_id', companyId)
          .in('journal_entry_id', slice)
          .is('undone_at', null),
    )
    if (settlements.error) throw new Error(`${LEDGER_SETTLEMENT_TABLE} read failed: ${settlements.error.message}`)
    for (const member of settlements.data) {
      if (ownAccount && member.account_number !== ownAccount) continue
      const held = settlementsOf.get(member.journal_entry_id) ?? new Set<string>()
      held.add(member.settlement_id)
      settlementsOf.set(member.journal_entry_id, held)
    }
  }
  const oneSettlement = (journalEntryIds: string[]) => {
    const [first, ...rest] = journalEntryIds.map((id) => settlementsOf.get(id) ?? new Set<string>())
    return first !== undefined && [...first].some((settlementId) => rest.every((held) => held.has(settlementId)))
  }

  let any = false
  const linked = pairs.map((pair) => {
    if (pair.external_ids.length === 0) {
      const settled = oneSettlement(pair.journal_entry_ids)
      any ||= settled
      return settled
    }
    const entries = new Set(pair.journal_entry_ids)
    const linkedEntry = (rowId: string) => [...(linkedTo.get(rowId) ?? [])].find((je) => entries.has(je))
    const rowsLinked = pair.external_ids.filter((id) => linkedEntry(id) !== undefined).length
    any ||= rowsLinked > 0
    if (rowsLinked < pair.external_ids.length) return false
    if (!settles(pair)) return true
    // The split's settlement holds its other verifikat, and the primary too
    // when the primary keeps a remainder, which it always does beside a
    // single other verifikat: then one verifikat alone proves nothing.
    const primary = linkedEntry(pair.external_ids[0])
    const others = pair.journal_entry_ids.filter((id) => id !== primary)
    return oneSettlement(others.length === 1 ? pair.journal_entry_ids : others)
  })
  return { linked, any }
}
