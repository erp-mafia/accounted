import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'

/**
 * Correction-chain depth walker.
 *
 * A rättelse chain is linked in the DB: a correction carries
 * `correction_of_id` and a storno carries `reverses_id`, both pointing at the
 * entry they replace/cancel. Walking those links backwards from an entry
 * gives the number of correction generations between it and the chain root
 * (the original verifikat).
 *
 * Depth is derived from the links, never from description parsing:
 * "Rättelse: Rättelse:" matching breaks the moment a caller supplies a custom
 * verifikationstext (allowed since issue #1031).
 *
 * Used by the chain-depth guard (Christoffer case 2026-08-11: agents looped
 * corrections of corrections 10 deep, drowning the journal in noise vouchers).
 */

/**
 * Depth at which correctEntry/reverseEntry refuse without an explicit
 * override. Original → rättelse → rättelse-av-rättelse is a legitimate flow
 * (someone fixes the fix); a target already 3+ links deep is thrash in
 * practice.
 */
export const CORRECTION_CHAIN_GUARD_DEPTH = 3

/** Hard cap on backward hops so a pathological or cyclic chain cannot loop. */
export const MAX_CHAIN_WALK = 10

interface ChainEntryRow {
  id: string
  correction_of_id?: string | null
  reverses_id?: string | null
  voucher_series?: string | null
  voucher_number?: number | null
  source_type?: string | null
  source_id?: string | null
  status?: string | null
}

export interface CorrectionChainInfo {
  /** Backward hops from the entry to the chain root (0 = not part of a chain). */
  depth: number
  /** Voucher ref of the chain root (e.g. "A113"), when it was reached. */
  rootVoucher: string | null
}

/** The original a rättelse chain starts from, with the source columns it was booked with. */
export interface CorrectionChainRoot {
  id: string
  source_type: string | null
  source_id: string | null
}

/**
 * Walk `correction_of_id`/`reverses_id` backwards from `entry`. One query per
 * hop, capped at MAX_CHAIN_WALK; a broken link (parent not found) or a cycle
 * ends the walk. An entry with no links costs zero queries. `reachedRoot` is
 * true only when the last node has no backward link: when the walk stopped
 * early, `root` is just the last node reached. `withSource` adds the source
 * columns the root walk needs; both selects stay literal so the
 * no-phantom-columns guard can check them. `links` 'correction' follows
 * correction_of_id alone, so the walk ends at a storno instead of passing it.
 * `passed` is every node reached, the nearest first. `readError` is the
 * failed read that ended the walk, other than a parent not found.
 */
async function walkToChainRoot(
  supabase: SupabaseClient,
  companyId: string,
  entry: ChainEntryRow,
  withSource: boolean,
  links: 'both' | 'correction' = 'both',
): Promise<{ depth: number; root: ChainEntryRow; passed: ChainEntryRow[]; reachedRoot: boolean; readError?: { message: string; code?: string } }> {
  const backLink = (row: ChainEntryRow) =>
    links === 'correction' ? (row.correction_of_id ?? null) : (row.correction_of_id ?? row.reverses_id ?? null)
  const visited = new Set<string>([entry.id])
  const passed: ChainEntryRow[] = []
  let root: ChainEntryRow = entry
  let parentId = backLink(entry)
  let readError: { message: string; code?: string } | undefined

  while (parentId && passed.length < MAX_CHAIN_WALK) {
    if (visited.has(parentId)) break
    visited.add(parentId)

    const { data: parent, error } = withSource
      ? await supabase
          .from('journal_entries')
          .select('id, correction_of_id, reverses_id, voucher_series, voucher_number, source_type, source_id, status')
          .eq('id', parentId)
          .eq('company_id', companyId)
          .single()
      : await supabase
          .from('journal_entries')
          .select('id, correction_of_id, reverses_id, voucher_series, voucher_number')
          .eq('id', parentId)
          .eq('company_id', companyId)
          .single()

    if (error || !parent) {
      if (error && (error as { code?: string }).code !== 'PGRST116') readError = error
      break
    }

    root = parent as unknown as ChainEntryRow
    passed.push(root)
    parentId = backLink(root)
  }

  return { depth: passed.length, root, passed, reachedRoot: backLink(root) == null, ...(readError ? { readError } : {}) }
}

/** A verifikat of a chain with the source columns it was booked with. */
const withSourceColumns = ({ id, source_type, source_id }: ChainEntryRow): CorrectionChainRoot => ({
  id,
  source_type: source_type ?? null,
  source_id: source_id ?? null,
})

/**
 * Walk `correction_of_id`/`reverses_id` backwards from `entry` and return the
 * chain depth plus the root voucher ref (walkToChainRoot).
 */
export async function correctionChainDepth(
  supabase: SupabaseClient,
  companyId: string,
  entry: ChainEntryRow
): Promise<CorrectionChainInfo> {
  const { depth, root, reachedRoot } = await walkToChainRoot(supabase, companyId, entry, false)
  // Presenting a node short of the root as the root would mislead.
  const rootVoucher =
    depth > 0 && reachedRoot && root.voucher_series && root.voucher_number != null
      ? formatVoucher(root)
      : null

  return { depth, rootVoucher }
}

/**
 * The read of the posted storno that reverses `originalId`. A storno moved
 * out of a locked year leaves the original 'posted', so its status alone does
 * not say that it is reversed (standingStornoOf, storno-target.ts). It is
 * here because pages in the browser load this file and cannot load that one.
 */
export function postedStornosOf(supabase: SupabaseClient, companyId: string, originalId: string) {
  return supabase
    .from('journal_entries')
    .select('id')
    .eq('company_id', companyId)
    .eq('reverses_id', originalId)
    .eq('status', 'posted')
    .limit(1)
}

export type LiveEntry = { id: string } | { none: true } | { exhausted: true }

/**
 * Follow a verifikat forwards through storno corrections (correctEntry links
 * the replacement by correction_of_id) to the one that stands now: posted,
 * with no posted storno against it (postedStornosOf).
 * `none` when there is no single live one (stornoed without a replacement,
 * never posted, or missing); `exhausted` when the walk would take more hops
 * than MAX_CHAIN_WALK or than `budget` has left (shared by every walk of one
 * resolution).
 *
 * A register that stores a voucher id (a supplier payment row, an accrual
 * installment) keeps pointing at the original after a rättelse, while the
 * books carry the correction: a caller acting on the register's voucher acts
 * on this one.
 */
export async function liveEntryOf(
  supabase: SupabaseClient,
  companyId: string,
  entryId: string,
  budget: { hops: number } = { hops: MAX_CHAIN_WALK + 1 },
): Promise<LiveEntry> {
  const seen = new Set<string>()
  let currentId = entryId
  for (let hop = 0; hop <= MAX_CHAIN_WALK; hop++) {
    if (seen.has(currentId)) return { none: true }
    seen.add(currentId)
    if (budget.hops <= 0) return { exhausted: true }
    budget.hops--

    const { data: entry, error } = await supabase
      .from('journal_entries')
      .select('id, status')
      .eq('company_id', companyId)
      .eq('id', currentId)
      .maybeSingle()
    if (error) throw dbError(error, 'correction chain: live voucher')
    const row = entry as { id: string; status: string } | null
    if (!row) return { none: true }
    if (row.status !== 'posted' && row.status !== 'reversed') return { none: true }
    if (row.status === 'posted') {
      const { data: stornos, error: stornoError } = await postedStornosOf(supabase, companyId, row.id)
      if (stornoError) throw dbError(stornoError, 'correction chain: storno of the voucher')
      if (!stornos?.length) return { id: row.id }
    }

    const { data: corrections, error: correctionError } = await supabase
      .from('journal_entries')
      .select('id')
      .eq('company_id', companyId)
      .eq('correction_of_id', row.id)
      .in('status', ['posted', 'reversed'])
      .limit(2)
    if (correctionError) throw dbError(correctionError, 'correction chain: voucher correction')
    const next = (corrections ?? []) as Array<{ id: string }>
    if (next.length !== 1) return { none: true }
    currentId = next[0].id
  }
  return { exhausted: true }
}

/**
 * The verifikat that correct each of `vouchers`, corrections of corrections
 * included, by the id of the one they correct in the end; one that nothing
 * corrects is left out. One read per generation. Only a reversed one is asked
 * about: a correction takes the underlag of what it reverses with it
 * (relink_documents_to_correction), and leaves one that stays posted alone.
 */
export async function correctionsOf(
  supabase: SupabaseClient,
  companyId: string,
  vouchers: ReadonlyArray<{ id: string; status?: string | null }>,
): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>()
  const corrects = new Map(vouchers.filter(({ status }) => status === 'reversed').map(({ id }) => [id, id]))
  let generation = [...corrects.keys()]
  // To the end, without MAX_CHAIN_WALK: a chain cut short reads as one that ends there, and each verifikat is visited once.
  while (generation.length > 0) {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('id, correction_of_id')
      .eq('company_id', companyId)
      .in('correction_of_id', generation)
      .in('status', ['posted', 'reversed'])
    if (error) throw dbError(error, 'correction chain: corrections of the vouchers')
    generation = []
    for (const { id, correction_of_id: corrected } of (data ?? []) as Array<{ id: string; correction_of_id: string }>) {
      if (corrects.has(id)) continue
      const original = corrects.get(corrected)!
      corrects.set(id, original)
      found.set(original, [...(found.get(original) ?? []), id])
      generation.push(id)
    }
  }
  return found
}

/**
 * The original a storno or correction descends from, with its own source
 * columns: a storno is booked as source_type 'storno' and a correction as
 * 'correction', so what the chain books (an invoice, a periodisering) is read
 * off its root. An entry outside any chain is its own root. Null when the
 * walk stopped before the root (broken link, cycle, MAX_CHAIN_WALK).
 */
export async function correctionChainRoot(
  supabase: SupabaseClient,
  companyId: string,
  entry: ChainEntryRow,
): Promise<CorrectionChainRoot | null> {
  const { root, reachedRoot } = await walkToChainRoot(supabase, companyId, entry, true)
  return reachedRoot ? withSourceColumns(root) : null
}

/**
 * Every verifikat a correction corrects, the nearest first: followed back over
 * correction_of_id alone, through corrections of corrections, to the first one
 * that corrects nothing, each with the source columns it was booked with (a
 * correction itself is booked as 'correction' with no source_id). Unlike
 * correctionChainRoot it does not continue over a storno's reverses_id: a
 * correction of a storno corrects that storno. Empty for an entry that
 * corrects nothing. Null when the walk stopped before the first one (parent
 * not found, cycle, MAX_CHAIN_WALK); throws when a read fails.
 */
export async function correctedVouchersOf(
  supabase: SupabaseClient,
  companyId: string,
  entry: ChainEntryRow,
): Promise<CorrectionChainRoot[] | null> {
  const { passed, reachedRoot, readError } = await walkToChainRoot(supabase, companyId, entry, true, 'correction')
  if (readError) throw dbError(readError, 'correction chain: corrected original')
  return reachedRoot ? passed.map(withSourceColumns) : null
}

/**
 * The verifikat a correction corrects in the end, and the one its records
 * name: the bank row, the payment rows and the invoice, utlägg or inbox item
 * the first verifikat booked.
 *
 * A rättelse moves the records to the correction and marks what it corrects
 * 'reversed'. One moved out of a locked stretch writes nothing there
 * (correctEntry, storno-service.ts): the corrected verifikat stays 'posted'
 * and keeps its records, however the correction is itself corrected later.
 * Null and throws as correctedVouchersOf.
 */
export async function correctedChainOf(
  supabase: SupabaseClient,
  companyId: string,
  entry: ChainEntryRow,
): Promise<{ original: CorrectionChainRoot; recordsEntryId: string } | null> {
  const { passed, reachedRoot, readError } = await walkToChainRoot(supabase, companyId, entry, true, 'correction')
  if (readError) throw dbError(readError, 'correction chain: corrected original')
  if (!reachedRoot) return null
  const oldestFirst = [entry, ...passed].reverse()
  const recordsEntryId = oldestFirst.reduce((holder, { id }, i) => {
    const corrected = oldestFirst[i - 1]
    return corrected && corrected.id === holder && corrected.status !== 'posted' ? id : holder
  }, oldestFirst[0]!.id)
  return { original: withSourceColumns(oldestFirst[0]!), recordsEntryId }
}

/**
 * The verifikat a correction corrects in the end: the last of
 * correctedVouchersOf, which also says when it is null or throws. An entry
 * that corrects nothing is its own.
 */
export async function correctedOriginalOf(
  supabase: SupabaseClient,
  companyId: string,
  entry: ChainEntryRow,
): Promise<CorrectionChainRoot | null> {
  const corrected = await correctedVouchersOf(supabase, companyId, entry)
  return corrected && (corrected.at(-1) ?? withSourceColumns(entry))
}
