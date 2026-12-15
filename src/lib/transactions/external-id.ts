/**
 * Shared helpers for deriving stable bank-transaction `external_id`s and for
 * normalizing monetary amounts used in dedup keys.
 *
 * Why this exists
 * ---------------
 * The transactions table is deduplicated on `(company_id, external_id)` (a
 * partial unique index, see migration 20260330130000). The dedup is therefore
 * only as good as the stability of `external_id` across re-syncs.
 *
 * For Enable Banking (PSD2 / Berlin Group) the previous scheme keyed
 * `external_id` off the bank's `entry_reference` / `transaction_id`
 * (`eb_{account}_{tx.id}`). Many Swedish ASPSPs do NOT return those fields
 * stably across requests: a later "synka nu" can return the same underlying
 * transaction with a different id, which produced a *new* `external_id` and
 * therefore a duplicate row (including for transactions the user had already
 * booked). See `buildStableExternalIds` for the content-derived replacement.
 */

import { daysBetweenIso } from '@/lib/dates/iso'
import { TRANSACTION_FALLBACK_DESCRIPTION } from '@/types'

/**
 * Normalize a monetary amount to integer öre (hundredths) for stable,
 * representation-agnostic comparison.
 *
 * PostgREST may return a `numeric` column as a JS number OR as a string
 * (preserving precision), so `1234.5` and the string `"1234.50"` can describe
 * the same amount. Interpolating either directly into a dedup key yields
 * different strings (`"1234.5"` vs `"1234.50"`), silently breaking content
 * dedup. Rounding to integer öre collapses both to `123450`.
 *
 * Uses the project-standard `Math.round(x * 100)` (never `toFixed`).
 */
export function amountToOre(amount: number | string): number {
  return Math.round(Number(amount) * 100)
}

/**
 * Swedish-first placeholder for transactions a bank/import source gives no
 * usable title. Centralized so every import path and the tests agree; the
 * text is defined beside the Transaction type, where the ledger's
 * counterparty matcher reads it too.
 */
export const FALLBACK_DESCRIPTION = TRANSACTION_FALLBACK_DESCRIPTION

/**
 * Normalize an imported transaction title for storage and display.
 *
 * Maps both an empty/whitespace title AND the legacy English 'Unknown'
 * sentinel (still emitted by the bank-file format parsers and as the Enable
 * Banking converter's last resort) to a Swedish-first neutral. Applied once at
 * the ingest boundary so every source (PSD2 sync + CSV/CAMT import) inherits
 * it; the bank's verbatim text is preserved separately in
 * `transactions.original_description`. Match on the exact 'unknown' sentinel
 * (case-insensitive) so a real description that merely contains the word is
 * never clobbered.
 */
export function normalizeImportedDescription(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed || trimmed.toLowerCase() === 'unknown') return FALLBACK_DESCRIPTION
  return trimmed
}

/**
 * Whether a text from the bank is the bank's own words: not one ingest stores
 * as FALLBACK_DESCRIPTION (empty, 'Unknown', or the placeholder itself, which
 * the bank-feed service gives a row whose message and counterparty name it
 * found empty).
 */
export function isBankText(text: string | null | undefined): text is string {
  return normalizeImportedDescription(text).toLowerCase() !== FALLBACK_DESCRIPTION.toLowerCase()
}

/**
 * A bank-feed row's title: the bank's message, else the counterparty's name,
 * else the structured remittance (`reference`). Swedbank and the savings
 * banks read through it send the only text of a bank fee, an interest
 * posting or a transfer there ("Pris banktjänster enligt faktura",
 * "Utlåningsränta"). FALLBACK_DESCRIPTION only when the bank sent no text.
 *
 * The one definition of the Open Payments feed's title (mapBankFeedRows in
 * lib/bank-feed/sync.ts), and of the text dedup compares a row that feed
 * stored under the placeholder by, read from the name and the remittance
 * stored beside it (IngestFeed.titlesFromRemittance, storedDedupText in
 * lib/transactions/ingest.ts).
 */
export function bankFeedRowTitle(row: {
  message: string | null | undefined
  counterpartyName: string | null | undefined
  reference: string | null | undefined
}): string {
  if (isBankText(row.message)) return row.message
  if (isBankText(row.counterpartyName)) return row.counterpartyName
  if (isBankText(row.reference)) return row.reference.trim()
  return FALLBACK_DESCRIPTION
}

/**
 * Build stable, collision-safe `external_id`s for a batch of bank transactions
 * whose provider does not supply a reliable stable id (e.g. Enable Banking).
 *
 * The id is derived from content: `{prefix}_{accountScope}_{date}_{öre}_{n}`,
 * where `n` is an occurrence index that disambiguates genuinely identical
 * transactions (same account, date and amount) within the batch.
 *
 * ⚠️ THE FORMAT STRING IS A STORED KEY. It is persisted to
 * `transactions.external_id` and dedup compares incoming ids against the stored
 * ones byte-for-byte. Changing this template silently orphans every prior row
 * (its stored id no longer matches the new scheme) and re-imports them all on
 * the next sync: this is exactly what happened in the June 2026 fleet-wide
 * incident. Any format change MUST ship a coordinated backfill of existing rows
 * and is locked by a frozen-format test (see `external-id.test.ts`).
 *
 * Properties this guarantees:
 * - **Re-sync dedupe**: the same set of transactions produces the same *set*
 *   of ids regardless of the order the ASPSP returns them in, so a repeat sync
 *   collides with the existing rows on `(company_id, external_id)` and is
 *   skipped, even after the user has booked them. (The id *set* is what the
 *   unique index enforces; which physical row maps to `..._0` vs `..._1` need
 *   not be stable, only the set.)
 * - **No false dedupe**: two legitimately distinct transactions that share a
 *   date and amount get different ids (`..._0`, `..._1`) and are both kept.
 *   This is the safeguard the bank-file importer already relies on via its
 *   `rowIndex` component (see `lib/import/bank-file/parser.ts`).
 *
 * Why description is NOT an input here (but IS in the content bridge): the
 * `external_id` must be a *stable unique key*, so it cannot depend on a field
 * that drifts: PSD2 enriches/reorders descriptions between a transaction's
 * pending and booked states. The occurrence index gives uniqueness without
 * that fragility. The content bridge (`contentBucketKey` + `descriptionsBridge`)
 * has the opposite job: it is a best-effort *bridge* that must avoid dropping
 * real transactions, so it keeps the description (see those for the trade-off).
 *
 * @param prefix       Source tag, e.g. `'eb'` for Enable Banking.
 * @param accountScope Stable per-account scope (prefer IBAN, fall back to the
 *                     provider account uid). Keeps ids unique across accounts.
 *                     Callers should pass a whitespace/case-normalized IBAN so
 *                     formatting variants ("SE45 5000…" vs "SE455000…") don't
 *                     produce different ids for the same account.
 * @param txns         Batch in provider order; each needs `date` + `amount`.
 */
export function buildStableExternalIds(
  prefix: string,
  accountScope: string,
  txns: Array<{ date: string; amount: number | string }>
): string[] {
  const occurrences = new Map<string, number>()
  const head = stableExternalIdHead(prefix, accountScope)
  return txns.map((tx) => {
    const fingerprint = `${tx.date}_${amountToOre(tx.amount)}`
    const n = occurrences.get(fingerprint) ?? 0
    occurrences.set(fingerprint, n + 1)
    return `${head}${fingerprint}_${n}`
  })
}

/**
 * The start every stable id of one account shares (`eb_{accountScope}_`):
 * how a read finds the rows one account of a connection has stored.
 */
export function stableExternalIdHead(prefix: string, accountScope: string): string {
  return `${prefix}_${accountScope}_`
}

/**
 * The IBAN a bank-feed row was fetched for, read back from its stored
 * `external_id` (`eb_{accountScope}_{date}_{öre}_{n}`, both aggregators).
 * The scope is the account's pinned dedup scope, else its normalized IBAN,
 * so for an account with an IBAN it names the physical account the row
 * belongs to, whichever cash account the row sits on now. Null for every
 * other id (bank files, a uid scope, legacy provider ids): the origin is
 * then unknown and callers must not guess.
 */
export function bankFeedIbanOf(externalId: string | null | undefined): string | null {
  const match = /^eb_([A-Z]{2}\d{2}[A-Z0-9]{1,30})_\d{4}-\d{2}-\d{2}_-?\d+_\d+$/.exec(externalId ?? '')
  return match ? match[1] : null
}

/** What `dropRepeatedBankRows` reads from a fetched row. */
export interface BankRowIdentity {
  /** The bank's own id for the row (entry_reference / transaction_id), when it sent one. */
  providerTransactionId?: string | null
  date: string
  amount: number | string
  description: string
}

/**
 * Drop the repeats of a bank row that ONE fetched response served more than
 * once, keeping the first.
 *
 * Some banks page their transaction lists unstably: a later page repeats rows
 * an earlier page already served and leaves others out (observed at Nordea
 * through Enable Banking, crm#1295). `buildStableExternalIds` gives each copy
 * its own occurrence index, so every copy was stored as a transaction of its
 * own. A stored copy then also swallows a genuinely new row in a later sync:
 * no incoming row bridges the copy, so `reconcileStableExternalIds` pairs the
 * new row with it by id alone and Layer 1 skips it as a duplicate.
 *
 * A repeat carries the same non-empty bank id AND the same booking date,
 * amount (öre) and description as an earlier row of the response: one bank
 * entry, not two payments. Rows without a bank id are never dropped: two
 * equal payments on the same day are real, and only the bank's id tells them
 * apart from a repeat. The id is compared only within one response, so a bank
 * that changes its ids between requests (the reason the stored key is not the
 * bank's id) is unaffected. Callers apply this before building the ids, so
 * the occurrence index counts each entry once.
 */
export function dropRepeatedBankRows<T>(rows: readonly T[], identity: (row: T) => BankRowIdentity): T[] {
  const seen = new Set<string>()
  return rows.filter((row) => {
    const { providerTransactionId, date, amount, description } = identity(row)
    const bankId = (providerTransactionId ?? '').trim()
    if (bankId === '') return true
    const key = JSON.stringify([bankId, date, amountToOre(amount), description])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Splits a `buildStableExternalIds` id into its `{prefix}_{scope}_{date}_{öre}` family and index. */
const STABLE_EXTERNAL_ID = /^(.+_\d{4}-\d{2}-\d{2}_-?\d+)_(\d+)$/

/**
 * Calendar days a bank may move a booked entry between two reads and still
 * have it paired with its stored row by the bank's own id. One day is what
 * has been seen (crm#2024: the same entry, same id and amount, dated one day
 * later on a later read); four covers a long weekend.
 */
export const BANK_REDATE_MAX_DAYS = 4

/** The bank's own id for a row and the feed and connection it came through. */
export interface BankEntryRef {
  /** import_source of the row. */
  source?: string | null
  bankConnectionId?: string | null
  /** The bank's own id for the entry (provider_transaction_id). */
  providerTransactionId?: string | null
}

/** A bank-feed row's stable id read apart, with the key its bank id gives it. */
interface BankIdKey {
  head: string
  date: string
  ore: string
  family: string
  /**
   * Connection, account scope and bank id: one bank entry. The feed is not
   * part of it: both aggregators (BOOKING_DATE_ID_SOURCES) write the one
   * 'eb' key, and a switch hands the Enable Banking rows over to the Open
   * Payments connection, so an entry the bank re-dates across the switch is
   * still the row the switch took over.
   */
  key: string
}

function bankIdKey(externalId: string | null, ref: BankEntryRef): BankIdKey | null {
  const source = ref.source ?? null
  const bankId = ref.providerTransactionId?.trim() || null
  if (!externalId || !source || !bankId || !BOOKING_DATE_ID_SOURCES.has(source)) return null
  const match = BOOKING_DATE_ID.exec(externalId)
  if (!match) return null
  const [, head, date, ore] = match
  return { head, date, ore, family: `${head}_${date}_${ore}`, key: JSON.stringify([ref.bankConnectionId ?? null, head, bankId]) }
}

/**
 * Incoming bank-feed rows the bank's own id pairs with a stored row: incoming
 * index to the stored row's external_id.
 *
 * A pair needs one bank entry on both sides: a bank-feed row of either
 * aggregator (see BankIdKey.key), the same bank connection, account scope
 * and bank id, an id that occurs once among the incoming rows and once among
 * the stored ones (a bank that repeats an id in a response, or two stored
 * rows under one id, prove nothing), and the same amount. On the same day
 * that is the pair. On another day it is the same entry re-dated by the bank
 * (crm#2024) only when all of this holds:
 * the days are at most BANK_REDATE_MAX_DAYS apart, the descriptions bridge,
 * the read covers the stored row's day, and every incoming row on that day
 * and amount is paired with another stored row. Otherwise a row on the stored
 * row's day could be the stored entry under a new id, and pairing across
 * days could swallow a real payment: the incoming row then stays new, a
 * visible duplicate rather than a lost row.
 */
function pairByBankId(
  incoming: ReadonlyArray<{ external_id: string; description: string; wasPlaceholderTitled?: boolean } & BankEntryRef>,
  stored: ReadonlyArray<{ externalId: string | null; desc: string; originalDesc?: string } & BankEntryRef>,
): Map<number, string> {
  const incomingKeys = incoming.map((tx) => bankIdKey(tx.external_id, tx))
  const storedKeys = stored.map((row) => bankIdKey(row.externalId, row))
  const occurrences = (keys: ReadonlyArray<BankIdKey | null>) => {
    const counts = new Map<string, number>()
    for (const k of keys) if (k) counts.set(k.key, (counts.get(k.key) ?? 0) + 1)
    return counts
  }
  const incomingCount = occurrences(incomingKeys)
  const storedCount = occurrences(storedKeys)
  const storedByKey = new Map<string, number>()
  storedKeys.forEach((k, j) => {
    if (k && storedCount.get(k.key) === 1) storedByKey.set(k.key, j)
  })

  const pairs = new Map<number, string>()
  const redated: Array<{ i: number; j: number }> = []
  incomingKeys.forEach((k, i) => {
    if (!k || incomingCount.get(k.key) !== 1) return
    const j = storedByKey.get(k.key)
    if (j === undefined || storedKeys[j]!.ore !== k.ore) return
    if (storedKeys[j]!.date === k.date) pairs.set(i, stored[j].externalId!)
    else redated.push({ i, j })
  })
  if (redated.length === 0) return pairs

  // What the read covers, per account scope, and which incoming rows sit on
  // each (day, amount): every incoming bank-feed id counts, with or without a
  // bank id.
  const rangeByHead = new Map<string, { from: string; to: string }>()
  const incomingByFamily = new Map<string, number[]>()
  incoming.forEach((tx, i) => {
    const match = BOOKING_DATE_ID.exec(tx.external_id)
    if (!match) return
    const [, head, date, ore] = match
    const range = rangeByHead.get(head)
    if (!range) rangeByHead.set(head, { from: date, to: date })
    else {
      if (date < range.from) range.from = date
      if (date > range.to) range.to = date
    }
    const family = `${head}_${date}_${ore}`
    incomingByFamily.set(family, [...(incomingByFamily.get(family) ?? []), i])
  })

  // Repeat until nothing changes, so the outcome does not depend on the
  // order the bank listed the rows in.
  for (let added = true; added; ) {
    added = false
    for (const { i, j } of redated) {
      if (pairs.has(i)) continue
      const row = incomingKeys[i]!
      const twin = storedKeys[j]!
      const gap = Math.abs(daysBetweenIso(twin.date, row.date))
      if (gap > BANK_REDATE_MAX_DAYS) continue
      if (
        !descriptionsBridge(incoming[i].description, stored[j].desc) &&
        !bridgesFormerPlaceholder(incoming[i].wasPlaceholderTitled, stored[j].originalDesc ?? stored[j].desc)
      ) continue
      const range = rangeByHead.get(twin.head)
      if (!range || twin.date < range.from || twin.date > range.to) continue
      if ((incomingByFamily.get(twin.family) ?? []).some((k) => !pairs.has(k))) continue
      pairs.set(i, stored[j].externalId!)
      added = true
    }
  }
  return pairs
}

/**
 * Re-key incoming stable ids so each one names the SAME physical transaction
 * as the stored row that carries it.
 *
 * The occurrence index in `buildStableExternalIds` follows the order the ASPSP
 * returns rows in, so it identifies a transaction only while the set of
 * same-(account, date, amount) rows never changes. When the bank books one
 * more such transaction after an earlier sync stored the others, the newcomer
 * can land on an index a stored row already holds and be skipped as a Layer-1
 * duplicate, while the displaced stored transaction takes the fresh index and
 * is content-bridged to its own stored twin: the new transaction is lost.
 *
 * First, a bank-feed row whose bank id names exactly one stored bank-feed row
 * of the same connection and amount takes that row's id (pairByBankId): on
 * the same day, or on another day when the bank has re-dated the entry
 * (crm#2024), also across a switch of aggregator.
 * Then, within each id family that already has stored rows, the remaining
 * incoming rows pair with the remaining stored rows by: the same id with a
 * bridging description, then any bridging description (longest stored
 * description first, as in the content bridge), then a stored placeholder copy
 * for a row that was titled with the placeholder before
 * (bridgesFormerPlaceholder), then the same id alone (a
 * description that drifted without bridging dedups exactly as before). Paired
 * rows take the stored row's id; the rest are new and keep their id, or take
 * the lowest index no stored or paired row holds. Ids outside the stable
 * format, and families with no stored rows, pass through unchanged.
 *
 * A stored row marked `notBooked` (the feed reads it as not booked,
 * IngestOptions.isNotBooked: a card hold stored before the feed left holds
 * out, crm#2076) pairs with no incoming row, by any of these. It still holds
 * its index, so an incoming row on its day and amount takes a fresh one
 * instead of being skipped as its duplicate.
 */
export function reconcileStableExternalIds(
  incoming: Array<{ external_id: string; description: string; wasPlaceholderTitled?: boolean } & BankEntryRef>,
  stored: Array<{ externalId: string | null; desc: string; originalDesc?: string; notBooked?: boolean } & BankEntryRef>
): string[] {
  const ids = incoming.map((tx) => tx.external_id)
  const notBookedStored = new Set(stored.filter((row) => row.notBooked && row.externalId).map((row) => row.externalId))
  const bankPairs = pairByBankId(incoming, stored.filter((row) => !row.notBooked))
  for (const [i, storedId] of bankPairs) ids[i] = storedId
  const bankPairedStored = new Set(bankPairs.values())

  const storedByFamily = new Map<string, Map<string, string>>()
  for (const row of stored) {
    const match = row.externalId ? STABLE_EXTERNAL_ID.exec(row.externalId) : null
    if (!match) continue
    const family = storedByFamily.get(match[1]) ?? new Map<string, string>()
    family.set(match[0], row.desc)
    storedByFamily.set(match[1], family)
  }
  const incomingByFamily = new Map<string, number[]>()
  incoming.forEach((tx, i) => {
    if (bankPairs.has(i)) return
    const match = STABLE_EXTERNAL_ID.exec(tx.external_id)
    if (!match || !storedByFamily.has(match[1])) return
    incomingByFamily.set(match[1], [...(incomingByFamily.get(match[1]) ?? []), i])
  })

  for (const [family, members] of incomingByFamily) {
    const storedDesc = storedByFamily.get(family)!
    // A stored row the bank id paired is accounted for, and one the feed
    // reads as not booked is no incoming row's; both still hold their index,
    // so no fresh id below can take it.
    const unpaired = new Set([...storedDesc.keys()].filter((storedId) =>
      !bankPairedStored.has(storedId) && !notBookedStored.has(storedId)))
    const tryPair = (i: number, storedId: string | null): boolean => {
      if (storedId === null || !unpaired.has(storedId)) return false
      ids[i] = storedId
      unpaired.delete(storedId)
      return true
    }
    const bridges = (i: number, storedId: string) => descriptionsBridge(incoming[i].description, storedDesc.get(storedId))
    const longestBridging = (i: number): string | null => {
      let best: string | null = null
      for (const storedId of unpaired) {
        if (bridges(i, storedId) && (best === null || storedDesc.get(storedId)!.length > storedDesc.get(best)!.length)) {
          best = storedId
        }
      }
      return best
    }
    // A row titled from its structured remittance whose copy was stored under
    // the placeholder (bridgesFormerPlaceholder): its own id first, then any.
    // Only after every row has tried its own text, so a row whose text is the
    // placeholder takes a stored placeholder copy before this one can.
    const formerPlaceholderTwin = (i: number): string | null => {
      if (!incoming[i].wasPlaceholderTitled) return null
      const candidates = [ids[i], ...unpaired]
      return candidates.find((storedId) =>
        unpaired.has(storedId) && bridgesFormerPlaceholder(true, storedDesc.get(storedId))) ?? null
    }
    let pending = members.filter((i) => !(unpaired.has(ids[i]) && bridges(i, ids[i]) && tryPair(i, ids[i])))
    pending = pending.filter((i) => !tryPair(i, longestBridging(i)))
    pending = pending.filter((i) => !tryPair(i, formerPlaceholderTwin(i)))
    pending = pending.filter((i) => !tryPair(i, ids[i]))

    const taken = new Set([...storedDesc.keys(), ...members.filter((i) => !pending.includes(i)).map((i) => ids[i])])
    for (const i of pending) {
      let n = 0
      while (taken.has(ids[i])) ids[i] = `${family}_${n++}`
      taken.add(ids[i])
    }
  }
  return ids
}

/**
 * Bucket key for the content-dedup bridge: `{date}|{öre}`, deliberately NO
 * description. Transactions that share a date and amount fall into the same
 * bucket; `descriptionsBridge` then decides, per pair, whether two rows in that
 * bucket are the same transaction. Splitting bucketing (date+öre) from matching
 * (description) is what lets the bridge survive description drift while still
 * keeping genuinely-distinct same-(date,amount) transactions apart.
 *
 * öre via `amountToOre` so a JS number (`-250`) and a PostgREST numeric string
 * (`"-250.00"`) collapse to the same bucket, otherwise dedup silently misses.
 */
export function contentBucketKey(date: string, amount: number | string): string {
  return `${date}|${amountToOre(amount)}`
}

/**
 * Decide whether two normalized descriptions (same date+öre bucket) describe the
 * same underlying transaction, the matching half of the content-dedup bridge.
 *
 * Returns true when either description is a prefix of the other. PSD2 enrichment
 * is **prefix-preserving**: the same transaction's title grows between syncs
 * ("TIC" → "TIC  BG 0000005786439 Bg-bet. via internet", "UTBETALNING" →
 * "UTBETALNING Insättning"), so prefix-containment bridges the two where a
 * fixed-length prefix *equality* check (the pre-June-2026 scheme) missed and
 * re-imported. Whitespace is not part of the signal: both sides are compared
 * with ALL whitespace stripped, because banks reformat spacing between API
 * sessions (see the inline comment). A blank description carries no signal, so it never bridges a
 * *described* row: otherwise an empty title would wildcard-match any
 * same-(date,öre) transaction and could silently consume a real one; only two
 * blanks bridge each other (date+öre identity). In practice every caller
 * normalizes blanks to FALLBACK_DESCRIPTION upstream (see
 * normalizeImportedDescription), so the blank path is defense-in-depth.
 * Genuinely distinct descriptions ("Coffee" vs "Lunch", or two different
 * reference codes that share a date and amount) are NOT prefixes of one another
 * and never bridge, so two real same-(date,amount) transactions are kept apart.
 *
 * This is a *best-effort* signal, consumed with COUNTING semantics in the ingest
 * pipeline (N existing matches consume N incoming): its job is to skip re-imports
 * WITHOUT ever dropping a real transaction. The asymmetry favours keeping a
 * visible, user-deletable duplicate over silently losing a row.
 */
export function descriptionsBridge(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  // Whitespace is stripped ENTIRELY (not collapsed) before comparing: the same
  // bank renders the same transaction with drifting whitespace between API
  // sessions ("BaBylissURSPRUNGLIGT" vs "BaByliss URSPRUNGLIGT", CRLF vs
  // space), and a collapse-only normalization still misses the dropped-space
  // form. Observed in the 2026-08-18 reconnect incident: five historical rows
  // re-imported as twins whose descriptions differed only in whitespace, and
  // every dedup layer missed them. Stripping is safe for the title-prefix
  // bridge too: char-filtering is concatenation-homomorphic, so every existing
  // prefix relation is preserved (it can only ADD bridges, never remove one).
  // The compare stays confined to a (date, öre) bucket, so the widened match
  // can only collapse same-day same-amount rows.
  const x = (a ?? '').toLowerCase().replace(/\s+/g, '')
  const y = (b ?? '').toLowerCase().replace(/\s+/g, '')
  // A blank never wildcards a described row; only two blanks bridge each other.
  if (x === '' || y === '') return x === y
  return x.startsWith(y) || y.startsWith(x)
}

/**
 * The bridge an incoming row keeps from its former title. A bank-feed row
 * whose title now comes from the bank's structured remittance was titled
 * FALLBACK_DESCRIPTION before (RawTransaction.was_placeholder_titled), and a
 * copy stored then keeps that placeholder as its original description. Dedup
 * reads a copy that holds the remittance by it (storedDedupText in ingest.ts),
 * so this bridge is for a copy stored before the bank sent the remittance.
 * Such a row also bridges what the placeholder bridged, so its re-read still
 * pairs with that copy: exactly the pairing it had under its former title,
 * never a wider one. `storedDesc` is the text dedup reads the stored row by,
 * except in the bank-id pairing of a re-dated entry (pairByBankId): the bank
 * id names the entry there, so it is the stored row's own text
 * (BucketEntry.originalDesc), and a copy under a remittance the bank has since
 * changed still pairs. Callers try it only after descriptionsBridge found no
 * twin, so a stored row that carries the row's own text is always the better
 * match.
 */
export function bridgesFormerPlaceholder(
  wasPlaceholderTitled: boolean | null | undefined,
  storedDesc: string | null | undefined,
): boolean {
  return wasPlaceholderTitled === true && descriptionsBridge(FALLBACK_DESCRIPTION, storedDesc)
}

/**
 * Import feeds whose STORED `transactions.external_id` is the provider's own
 * per-booking reference: the same booking always carries the same id, and a
 * different id is a different booking.
 *
 * This is the per-ROW form of `IngestOptions.stableExternalIds`, which a feed
 * states per batch at ingest and which is not stored on the row. Code that
 * meets the row later (the booking-time duplicate guard) reads the statement
 * from here instead. A feed belongs here only when its ingest call passes
 * `stableExternalIds: true`; ids derived from content or position never
 * qualify (the Enable Banking / Open Payments occurrence index from
 * buildStableExternalIds, bank-file row hashes, ids an agent typed into
 * create_transactions), because the same booking can come back under another
 * one of those.
 *
 * - 'stripe': `stripe_{account}_{balance_txn}` and its `_fee` row
 *   (extensions/general/stripe/lib/transaction-sync.ts). A Stripe balance
 *   transaction id names one movement on the Stripe balance for good.
 * - 'payment_feed': `pf_{provider}_{merchant}_{account}_{id}`
 *   (lib/webshop-orders/payment-feeds/mapping.ts). The id is the provider's
 *   own for one movement of a balance it keeps for the company, the same on
 *   every read.
 */
export const PROVIDER_BOOKING_ID_SOURCES: ReadonlySet<string> = new Set(['stripe', 'payment_feed'])

/**
 * Bank feeds whose stored external_id is the buildStableExternalIds key
 * `{prefix}_{scope}_{booking date}_{öre}_{n}` (one 'eb' namespace for both
 * aggregators, lib/bank-feed/sync.ts). The id is derived, so a different id
 * alone proves nothing, but two of its parts do (crm#1312):
 *
 * - the booking date: both feeds store booked entries only (pending ones are
 *   skipped until the bank books them), and a booked entry nearly always
 *   keeps its booking date. A bank can still re-date one between reads, with
 *   the same bank id and amount (crm#2024): two rows with one bank id are
 *   then one entry under two dates, whatever the dates say;
 * - within one date and amount, the bank's own id (provider_transaction_id):
 *   a page the bank served twice repeats the entry WITH its id (crm#1295), so
 *   two stored rows with two different bank ids are two entries.
 */
export const BOOKING_DATE_ID_SOURCES: ReadonlySet<string> = new Set(['enable_banking', 'open_payments'])

/** `{prefix}_{scope}`, booking date, öre and occurrence index of a buildStableExternalIds id. */
const BOOKING_DATE_ID = /^(.+)_(\d{4}-\d{2}-\d{2})_(-?\d+)_(\d+)$/

/** The `transactions` columns that say which feed a row came from and under which id. */
export interface TransactionIdentity {
  external_id?: string | null
  import_source?: string | null
  bank_connection_id?: string | null
  /** The bank's own id for the entry, as the bank feed sent it (not stable between requests at every bank). */
  provider_transaction_id?: string | null
  /** The uploaded bank file a file-import row came from (bank_file_imports). */
  bank_file_import_id?: string | null
}

/**
 * True when the ids ALONE prove two rows are different bookings. Both rows
 * must come from the same feed (same import_source and bank connection) and
 * carry an id, and then:
 *
 * - a feed whose ids are per-booking references (PROVIDER_BOOKING_ID_SOURCES):
 *   the ids differ;
 * - a bank feed keyed on the booking date (BOOKING_DATE_ID_SOURCES): both ids
 *   have that shape under the same account scope, the two rows do not carry
 *   one and the same bank id (a re-dated entry, crm#2024), and either the
 *   booking dates (or amounts) in them differ, or both rows carry a bank id
 *   and the bank ids differ;
 * - a file import: both rows came from the same uploaded file under
 *   different ids. One statement lists each booked movement once, and the
 *   importer already keeps every row of a file as its own (the row index in
 *   its id); a second upload of the same period is another file and still
 *   dedups on content.
 *
 * False whenever the ids cannot speak: a missing id on either side, rows from
 * two different feeds (a bank file and the feed, a hand-entered row, a
 * reconnected bank under a new connection), an id of another shape (the
 * pre-June-2026 Enable Banking ids), same-day rows of one amount without two
 * bank ids, two bank-feed rows under one bank id, or two uploads. Callers then
 * judge on content, as before.
 * Mirrors the ingest-time identity guard (isOtherBookingOfSameFeed in
 * lib/transactions/ingest.ts), so a row the ingest kept apart from its
 * look-alike is not called that look-alike's copy at booking time.
 */
export function idsProveDistinctBookings(a: TransactionIdentity, b: TransactionIdentity): boolean {
  const source = a.import_source ?? null
  if (source === null) return false
  if ((b.import_source ?? null) !== source) return false
  if ((a.bank_connection_id ?? null) !== (b.bank_connection_id ?? null)) return false
  const idA = a.external_id ?? null
  const idB = b.external_id ?? null
  if (!idA || !idB || idA === idB) return false
  if (PROVIDER_BOOKING_ID_SOURCES.has(source)) return true
  if (BOOKING_DATE_ID_SOURCES.has(source)) {
    const keyA = BOOKING_DATE_ID.exec(idA)
    const keyB = BOOKING_DATE_ID.exec(idB)
    if (!keyA || !keyB || keyA[1] !== keyB[1]) return false
    const bankA = a.provider_transaction_id?.trim() || null
    const bankB = b.provider_transaction_id?.trim() || null
    if (bankA !== null && bankA === bankB) return false
    if (keyA[2] !== keyB[2] || keyA[3] !== keyB[3]) return true
    return bankA !== null && bankB !== null && bankA !== bankB
  }
  const fileA = a.bank_file_import_id ?? null
  return fileA !== null && fileA === (b.bank_file_import_id ?? null)
}
