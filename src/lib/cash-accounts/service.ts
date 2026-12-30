import type { SupabaseClient } from '@supabase/supabase-js'
import type { CashAccount, CashAccountSource, MappingResult } from '@/types'
import { createLogger } from '@/lib/logger'
import { dbError } from '@/lib/errors/db-error'
import { isUuid } from '@/lib/invariants/uuid'
import { isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { syncMappedAccounts } from '@/lib/import/account-sync'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'
import { ledgersWithPostedLines, pickKeeper, type TwinCandidate } from '@/lib/cash-accounts/twins'
import { cardRowOfAccount } from '@/lib/cash-accounts/card-ledger'
import {
  bankLedgerName,
  defaultLedgerForCurrency,
  holderAdoptableBy,
  seededRowBelongsToAnother,
  type ConsentAccountRef,
  normalizeIban,
  currencyKey,
  physicalAccountKey,
  sameCashAccount,
  overflowLedgerSlots,
} from '@/lib/cash-accounts/ledger-slots'

const log = createLogger('cash-accounts')

/**
 * Canonical read/write surface for cash_accounts.
 *
 * Replaces ad-hoc reads of bank_connections.accounts_data for routing decisions.
 * UI panels that just display balances may still read accounts_data until the
 * follow-up migration drops that column.
 *
 * All methods accept an authenticated SupabaseClient and rely on RLS for tenancy
 * isolation. Defense-in-depth filter by company_id is applied regardless.
 */

export interface ListCashAccountsOptions {
  enabledOnly?: boolean
}

export interface UpsertFromPsd2Input {
  bank_connection_id: string
  external_uid: string
  currency: string
  ledger_account: string
  iban?: string | null
  /** Raw BBAN from the ASPSP (Swedish: clearing + account number). */
  bban?: string | null
  name?: string | null
  balance?: number | null
  available_balance?: number | null
  balance_updated_at?: string | null
  enabled?: boolean
  /**
   * Existing cash_accounts row this PSD2 account was matched to by IBAN
   * (see resolvePsd2LedgerAccount). The row is promoted in place: it keeps its
   * id, its ledger_account and its linked transactions, and is re-pointed at
   * this connection + external_uid. Without this the reconnect path would try
   * to INSERT a second row on the same ledger and trip the
   * (company_id, ledger_account) UNIQUE constraint.
   */
  reuse_cash_account_id?: string | null
  /** Reject a callback or selection saved for a replaced bank session. */
  expected_session_id?: string
}

// They live with the slot rule, which compares IBANs and must stay client-safe.
export { normalizeIban, physicalAccountKey, sameCashAccount }

export async function listForCompany(
  supabase: SupabaseClient,
  companyId: string,
  opts: ListCashAccountsOptions = {},
): Promise<CashAccount[]> {
  let q = supabase
    .from('cash_accounts')
    .select('*')
    .eq('company_id', companyId)
    .order('is_primary', { ascending: false })
    .order('ledger_account', { ascending: true })

  if (opts.enabledOnly) q = q.eq('enabled', true)

  const { data, error } = await q
  if (error) {
    log.error('listForCompany failed', { companyId, error: error.message })
    return []
  }
  return (data ?? []) as CashAccount[]
}

/**
 * One in-memory picture of the company's cash_accounts rows and the status of
 * the bank connections holding them. Every #1643 helper below derives from it,
 * so "orphaned", "live" and "same physical account" mean the same thing in the
 * transfer detector, the match/link flows and the commit guards.
 */
interface CashAccountTopology {
  rows: CashAccount[]
  /** bank_connection_id -> bank_connections.status */
  statuses: Map<string, string>
  /** Ledger accounts that must never be PROPOSED or accepted as a counter leg. */
  orphaned: Set<string>
  /** A row on an ACTIVE connection: the live claim on that physical account. */
  isLive: (row: CashAccount) => boolean
  /**
   * A row no connection holds a claim on any more: demoted to manual
   * (bank_connection_id null) or still pointing at a REVOKED connection.
   * Distinct from "not live": an expired/error/pending connection still
   * holds the row and can come back through re-auth.
   */
  isReleased: (row: CashAccount) => boolean
}

/**
 * Load the topology, or null when the row lookup fails. A failed connection
 * lookup degrades to "no connection is known to be active": nothing is
 * flagged orphaned (the conservative pre-fix behavior) and no row ranks as
 * live.
 */
async function loadCashAccountTopology(
  supabase: SupabaseClient,
  companyId: string,
): Promise<CashAccountTopology | null> {
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('*')
    .eq('company_id', companyId)
  if (error) {
    log.warn('cash_accounts topology lookup failed', { companyId, error: error.message })
    return null
  }
  const rows = (data ?? []) as CashAccount[]
  const connectionIds = [
    ...new Set(rows.map((r) => r.bank_connection_id).filter((id): id is string => id !== null)),
  ]
  const statuses = await getConnectionStatuses(supabase, companyId, connectionIds)

  // Two enabled rows on ONE active connection sharing (IBAN, currency) are
  // deliberately BOTH live: no liveness signal has held up in production (see
  // DECISIONS.md, #1643), so nothing ranks them here.
  const isLive = (r: CashAccount): boolean =>
    r.enabled && r.bank_connection_id !== null && statuses.get(r.bank_connection_id) === 'active'
  const isReleased = (r: CashAccount): boolean =>
    r.bank_connection_id === null || statuses.get(r.bank_connection_id) === 'revoked'

  const orphaned = new Set<string>()
  // Stale IBAN twins of a live row: the live row IS that physical account
  // now, so a demoted-to-manual, disabled, revoked-held, or expired/error-
  // connection row carrying the same IBAN in the same currency is a leftover
  // of a broken reconnect. A row held by a REVOKED connection is NOT orphaned
  // on its own: the disconnect and supersede paths demote such rows to
  // manual holders (bank_connection_id null, #916), and a row revoked bank-
  // side or before that demotion existed is the same thing with the stale
  // FK kept, i.e. a real account the user still tracks (commonly the
  // company's only 1930). The key is (IBAN, currency), never the IBAN alone: multi-
  // currency accounts (Revolut, Wise) copy one IBAN onto every currency
  // pocket, and a manual or deselected GBP pocket beside a live SEK pocket is
  // a distinct account the user still tracks, not an orphan.
  const liveByAccount = new Map<string, CashAccount>()
  for (const row of rows) {
    const key = physicalAccountKey(row)
    if (key && isLive(row)) liveByAccount.set(key, row)
  }
  for (const row of rows) {
    if (isLive(row)) continue
    const key = physicalAccountKey(row)
    if (!key) continue
    const live = liveByAccount.get(key)
    if (live && live.ledger_account !== row.ledger_account) orphaned.add(row.ledger_account)
  }

  return { rows, statuses, orphaned, isLive, isReleased }
}

/**
 * Ledger accounts of the OTHER rows that represent the same physical account
 * as `own` (same normalized IBAN, same currency), whatever their liveness.
 * The row on `settlementAccount` is never a twin of itself.
 */
function twinLedgersOf(
  topology: CashAccountTopology,
  own: CashAccount | null,
  settlementAccount: string,
): Set<string> {
  const twins = new Set<string>()
  const ownKey = own ? physicalAccountKey(own) : null
  if (!own || !ownKey) return twins
  for (const row of topology.rows) {
    if (row.id === own.id || row.ledger_account === settlementAccount) continue
    if (physicalAccountKey(row) !== ownKey) continue
    twins.add(row.ledger_account)
  }
  return twins
}

/**
 * Whether money may be proposed to have moved to or from this account: it is
 * switched on and no live account has taken its place (the orphaned set the
 * commit guards refuse, so a proposal is never refused later). An account no
 * connection reads, such as one fed by bank files, counts.
 */
function isTransferEnd(topology: CashAccountTopology, row: CashAccount): boolean {
  return row.enabled && !topology.orphaned.has(row.ledger_account)
}

/**
 * Find the cash account an own-account TRANSFER may pair with, by IBAN.
 *
 * Replaces the old findByIban for this purpose (issue #1643): a broken reconnect
 * can leave several rows carrying the same IBAN (the live account plus orphans
 * held by a revoked connection, or demoted to manual), and proposing an orphan
 * as the transfer's counter-account books real money onto a junk balance-sheet
 * ledger. This finder therefore:
 *   - tolerates multiple rows on one IBAN (the old single-row lookup errored),
 *   - drops disabled rows and every row in the orphaned set (the same
 *     definition the commit guards use, so a proposal is never rejected later),
 *   - treats the transaction's OWN IBAN as "not a transfer": when the bank
 *     stamps the account's own IBAN as counterparty (interest, fees) every
 *     row on that IBAN in the same currency is the same physical account,
 *     whichever of them happens to be live. Only a pocket in ANOTHER currency
 *     on that IBAN (a multi-currency account exchanging between pockets) can
 *     still pair.
 * When more than one candidate survives (two active twins of one account, or
 * several currency pockets with nothing to pick between them) the finder
 * returns null rather than guessing by ledger number: no proposal beats a
 * wrong one, and that is also what the single-row lookup did before.
 */
export async function findPairableCashAccountByIban(
  supabase: SupabaseClient,
  companyId: string,
  iban: string,
  opts: { excludeCashAccountId?: string | null } = {},
): Promise<CashAccount | null> {
  const wanted = normalizeIban(iban)
  if (!wanted) return null
  const topology = await loadCashAccountTopology(supabase, companyId)
  if (!topology) return null

  const onIban = topology.rows.filter((row) => normalizeIban(row.iban) === wanted)
  if (onIban.length === 0) return null

  const ownId = opts.excludeCashAccountId ?? null
  const own = ownId ? (onIban.find((row) => row.id === ownId) ?? null) : null

  let rows = onIban.filter((row) => row.id !== ownId && isTransferEnd(topology, row))
  if (own) {
    const ownCurrency = currencyKey(own.currency)
    rows = rows.filter((row) => currencyKey(row.currency) !== ownCurrency)
  }
  if (rows.length === 0) return null
  if (rows.length > 1) {
    log.warn('several pairable cash accounts share the counterparty IBAN: not pairing', {
      companyId,
      ledgers: rows.map((row) => row.ledger_account),
    })
    return null
  }
  return rows[0]
}

export interface SiblingCashAccount {
  id: string
  ledger_account: string
  currency: string | null
  /** Held by an ACTIVE bank connection and enabled. */
  live: boolean
  /**
   * No connection holds the row any more (bank_connection_id null or the
   * connection is revoked). False for an expired/error/pending connection,
   * which can still be renewed onto this row.
   */
  released: boolean
}

export interface CashAccountSiblings {
  own: SiblingCashAccount
  siblings: SiblingCashAccount[]
}

/**
 * The transaction's own cash_accounts row plus the OTHER rows that carry the
 * same (normalized) IBAN in the same currency, i.e. the same physical bank
 * account on a different ledger. Multi-currency accounts (Revolut, Wise) copy
 * one IBAN onto every currency pocket, so an IBAN match alone would present a
 * EUR pocket as a sibling of the SEK pocket; the currency key keeps those
 * apart.
 *
 * A broken reconnect strands transactions on an orphaned row (e.g. 1931) while
 * the live claim on the same underlying account sits on another row (e.g.
 * 1940). Matching and linking against "the transaction's own ledger" then
 * permanently misses vouchers booked on the live ledger; this helper names the
 * sibling rows such flows may additionally consider, and lets manualLink
 * re-point a stranded row at the live sibling (issue #1643).
 *
 * Returns null when the row cannot be found or on any lookup failure, and an
 * empty sibling list when the row has no IBAN (manual/CSV accounts):
 * broadening is an enhancement, never a requirement.
 */
export async function describeCashAccountSiblings(
  supabase: SupabaseClient,
  companyId: string,
  cashAccountId: string,
): Promise<CashAccountSiblings | null> {
  const topology = await loadCashAccountTopology(supabase, companyId)
  if (!topology) return null
  const ownRow = topology.rows.find((row) => row.id === cashAccountId)
  if (!ownRow) return null
  return describeSiblingsFromTopology(topology, ownRow)
}

function describeSiblingsFromTopology(
  topology: CashAccountTopology,
  ownRow: CashAccount,
): CashAccountSiblings {
  const toSibling = (row: CashAccount): SiblingCashAccount => ({
    id: row.id,
    ledger_account: row.ledger_account,
    currency: row.currency ?? null,
    live: topology.isLive(row),
    released: topology.isReleased(row),
  })
  const own = toSibling(ownRow)
  const wanted = normalizeIban(ownRow.iban)
  if (!wanted) return { own, siblings: [] }

  const ownCurrency = currencyKey(ownRow.currency)
  const seenLedgers = new Set<string>()
  const siblings: SiblingCashAccount[] = []
  for (const row of topology.rows) {
    if (row.id === ownRow.id) continue
    if (row.ledger_account === ownRow.ledger_account) continue
    // A row the user deselected is never a destination (round 5): an
    // automatic move must not land on a row the transactions page hides.
    // A voucher booked only there is then refused as a cross-account link.
    if (!row.enabled) continue
    if (normalizeIban(row.iban) !== wanted) continue
    if (currencyKey(row.currency) !== ownCurrency) continue
    // UNIQUE (company_id, ledger_account) makes this a no-op in practice;
    // kept so a duplicate row can never yield two siblings on one ledger.
    if (seenLedgers.has(row.ledger_account)) continue
    seenLedgers.add(row.ledger_account)
    siblings.push(toSibling(row))
  }
  return { own, siblings }
}

/**
 * Whether a link against a voucher booked on `sibling` should MOVE the
 * transaction's cash_account_id there (manualLink) and, equivalently, whether
 * that sibling's vouchers should be offered to the row at all
 * (unmatched-entries). The decision is about the destination: move onto a
 * live sibling always; onto a dead one only when the own row's holder is
 * definitively gone (released) and no sibling is live. An own row on an
 * expired/error/pending connection is still the syncing account, so its
 * transactions never leave it for a dead twin (issue #1643, round 3).
 */
export function shouldRepointToSibling(
  described: CashAccountSiblings,
  sibling: SiblingCashAccount,
): boolean {
  if (sibling.live) return true
  if (!described.own.released) return false
  return !described.siblings.some((row) => row.live)
}

/**
 * The first account in a mapping result that would book the COUNTER leg onto
 * an orphaned cash-account ledger, or null when the result is clean. The
 * settlement account itself is exempt: a transaction stranded on an orphaned
 * row still books its own bank leg there (the only leg that belongs there).
 */
export function findOrphanedCounterLedger(
  accounts: Array<string | null | undefined>,
  settlementAccount: string,
  orphanedLedgers: ReadonlySet<string>,
): string | null {
  for (const account of accounts) {
    if (!account || account === settlementAccount) continue
    if (!/^19\d{2}$/.test(account)) continue
    if (orphanedLedgers.has(account)) return account
  }
  return null
}

/** A counter leg on the ledger of a cash account kept in another currency. */
export interface CurrencyCounterLeg {
  account_number: string
  /** The currency the cash account is kept in. */
  currency: string
}

export interface CounterLegGuardResult {
  mappingResult: MappingResult
  /** The 19xx ledger the result must not book its counter leg on, or null. */
  refusedLedger: string | null
  /**
   * The counter legs on a cash account kept in another currency (an own
   * transfer to or from it). Their lines are booked in kronor only: the
   * engine stamps the currency figure on the line of the row being booked
   * (withBankLegCurrency), and that account's own row is another row. The
   * line counts in the currency once that row is linked to the verifikat
   * (account_line_amounts_from_bank_rows), so a door can say so.
   */
  currencyLegs: CurrencyCounterLeg[]
}

/**
 * Commit-time guard shared by every categorize path (issue #1643 problem 4).
 * Runs after applySettlementAccount, on the legs that are NOT the settlement
 * account:
 *   1. A 19xx leg that is a twin of the settlement row (same IBAN, same
 *      currency) is that same physical account's bank leg learned on another
 *      ledger (a counterparty template learned while the account sat on 1931,
 *      replayed after the reconnect moved it to 1940). It is rewritten to the
 *      settlement account rather than refused: the business account is fine,
 *      only the bank side is stale.
 *   2. If that leaves the result booking the settlement account against
 *      itself (a "transfer" between two ledgers of one physical account, e.g.
 *      interest whose counterparty IBAN is the account's own), the twin is
 *      refused: no revenue or expense would reach the P&L.
 *   3. Any remaining 19xx counter leg in the orphaned set is refused.
 * The cash_accounts lookup only runs when a non-settlement 19xx leg is
 * present, so ordinary bookings pay nothing.
 */
export async function guardCounterLegs(
  supabase: SupabaseClient,
  companyId: string,
  mappingResult: MappingResult,
  settlementAccount: string,
  settlementCashAccountId: string | null | undefined,
): Promise<CounterLegGuardResult> {
  const isCounterCashLeg = (a: string | null | undefined): a is string =>
    !!a && a !== settlementAccount && /^19\d{2}$/.test(a)
  const legs = [
    mappingResult.debit_account,
    mappingResult.credit_account,
    ...mappingResult.vat_lines.map((l) => l.account_number),
  ].filter(isCounterCashLeg)
  if (legs.length === 0) return { mappingResult, refusedLedger: null, currencyLegs: [] }

  const topology = await loadCashAccountTopology(supabase, companyId)
  if (!topology) return { mappingResult, refusedLedger: null, currencyLegs: [] }

  const own = settlementCashAccountId
    ? (topology.rows.find((row) => row.id === settlementCashAccountId) ?? null)
    : null
  const twins = twinLedgersOf(topology, own, settlementAccount)

  let result = mappingResult
  const rewrittenTwin = legs.find((leg) => twins.has(leg)) ?? null
  if (rewrittenTwin) {
    const rewrite = (a: string): string => (twins.has(a) ? settlementAccount : a)
    result = {
      ...mappingResult,
      debit_account: rewrite(mappingResult.debit_account),
      credit_account: rewrite(mappingResult.credit_account),
      vat_lines: mappingResult.vat_lines.map((l) => ({
        ...l,
        account_number: rewrite(l.account_number),
      })),
    }
    if (result.debit_account === settlementAccount && result.credit_account === settlementAccount) {
      return { mappingResult, refusedLedger: rewrittenTwin, currencyLegs: [] }
    }
  }

  const remaining = [
    result.debit_account,
    result.credit_account,
    ...result.vat_lines.map((l) => l.account_number),
  ].filter(isCounterCashLeg)
  const orphaned = findOrphanedCounterLedger(remaining, settlementAccount, topology.orphaned)
  const currencyLegs = [...new Set(remaining)].flatMap((account): CurrencyCounterLeg[] => {
    const currencies = new Set(
      topology.rows.filter((row) => row.ledger_account === account).map((row) => (row.currency ?? 'SEK').toUpperCase()),
    )
    const [currency] = currencies
    return currencies.size === 1 && !isKronorCurrency(currency) ? [{ account_number: account, currency }] : []
  })
  return { mappingResult: result, refusedLedger: orphaned, currencyLegs }
}

export interface CounterLegContext {
  /** Ledger of the transaction's own cash_accounts row, or null when unknown. */
  settlementLedger: string | null
  /** Other ledgers of the same physical account (same IBAN, same currency). */
  twins: ReadonlySet<string>
}

/** One of the company's own kronor accounts a transfer may be proposed to or from. */
export interface TransferAccount {
  /** Its 19xx ledger. */
  ledger: string
  name: string | null
  /** Normalized (normalizeIban); null when the account has none. */
  iban: string | null
  /** The bank account the row stands for (physicalAccountKey). */
  physicalKey: string | null
}

export interface CounterLegTopology {
  /** Ledgers that must never be PROPOSED or accepted as a counter leg. */
  orphaned: ReadonlySet<string>
  /**
   * The accounts a transfer may be proposed between, by cash_accounts id:
   * isTransferEnd, in kronor, on a 19xx ledger. Cards (28xx) and clearing
   * accounts (1686) are booked otherwise and are not among them.
   */
  transferAccounts: ReadonlyMap<string, TransferAccount>
  /** The ledgers of the company's cards: money ledgers besides 19xx (bank-leg.ts). */
  cardLedgers: readonly string[]
  /** The ledgers of the company's accounts in another currency than kronor. */
  foreignLedgers: ReadonlySet<string>
  contextFor: (cashAccountId: string | null | undefined) => CounterLegContext
}

/**
 * One topology load for a batch of transactions (the suggest-categories
 * route), exposing the same twin and orphan rules guardCounterLegs applies at
 * commit: a learned 19xx leg that is a twin of the transaction's own row is
 * that account's stale BANK leg (rewrite it to the settlement ledger, never
 * withhold), and only a true counter-position orphan disqualifies a
 * suggestion. Returns null when the lookup fails (nothing is withheld).
 */
export async function loadCounterLegTopology(
  supabase: SupabaseClient,
  companyId: string,
): Promise<CounterLegTopology | null> {
  const topology = await loadCashAccountTopology(supabase, companyId)
  if (!topology) return null
  const cache = new Map<string, CounterLegContext>()
  return {
    orphaned: topology.orphaned,
    cardLedgers: topology.rows.filter((row) => row.kind === 'card').map((row) => row.ledger_account),
    foreignLedgers: new Set(topology.rows.filter((row) => !isKronorCurrency(row.currency)).map((row) => row.ledger_account)),
    transferAccounts: new Map(
      topology.rows
        .filter((row) => isTransferEnd(topology, row) && isKronorCurrency(row.currency) && isCashLedger(row.ledger_account))
        .map((row) => [
          row.id,
          { ledger: row.ledger_account, name: row.name, iban: normalizeIban(row.iban), physicalKey: physicalAccountKey(row) },
        ]),
    ),
    contextFor: (cashAccountId) => {
      if (!cashAccountId) return { settlementLedger: null, twins: new Set() }
      const cached = cache.get(cashAccountId)
      if (cached) return cached
      const own = topology.rows.find((row) => row.id === cashAccountId) ?? null
      const context: CounterLegContext = own
        ? { settlementLedger: own.ledger_account, twins: twinLedgersOf(topology, own, own.ledger_account) }
        : { settlementLedger: null, twins: new Set() }
      cache.set(cashAccountId, context)
      return context
    },
  }
}

/**
 * Line-level counterpart of guardCounterLegs for the free-form booking
 * dialog (POST /api/transactions/[id]/book), which submits explicit lines
 * instead of a mapping result. Two shapes are covered:
 *   - Two or more distinct 19xx ledgers, one of them the transaction's own
 *     settlement ledger: a 19xx line that is a same-IBAN same-currency twin
 *     of the own row or an orphaned ledger is refused, since such a
 *     "transfer" books one physical account against itself or onto a junk
 *     ledger.
 *   - A single 19xx line that is NOT the own ledger (the user typed the bank
 *     leg where the money physically is, e.g. the live 1940 for a row
 *     stranded on the orphaned 1931): when that ledger is a sibling the row
 *     should move to (shouldRepointToSibling), the caller re-points
 *     transactions.cash_account_id there in the same locked UPDATE that
 *     links the voucher, exactly as manualLink does for the identical
 *     voucher reached through "Matcha mot befintlig verifikation". A twin
 *     the row may not move to (a dead or disabled twin) is refused, since
 *     posting would strand the only bank leg on a ledger no connection
 *     feeds (round 5); a non-twin foreign 19xx line posts as typed.
 * An ordinary booking (single 19xx line on the own ledger) pays one PK read
 * of the own row and nothing more; the topology is only loaded when a twin
 * or foreign 19xx leg is present. Both fields are null when clean, not
 * covered, or when the transaction has no cash_accounts row.
 */
export interface BookedLinesGuardResult {
  /** The 19xx ledger the booking must not put in the counter position, or null. */
  refusedLedger: string | null
  /** cash_accounts row the transaction should be moved to on booking, or null. */
  repointCashAccountId: string | null
}

const CLEAN_BOOKED_LINES: BookedLinesGuardResult = { refusedLedger: null, repointCashAccountId: null }

export async function guardBookedCounterLines(
  supabase: SupabaseClient,
  companyId: string,
  accountNumbers: readonly string[],
  settlementCashAccountId: string | null | undefined,
): Promise<BookedLinesGuardResult> {
  const cashLegs = [...new Set(accountNumbers.filter((a) => /^19\d{2}$/.test(a)))]
  if (cashLegs.length === 0 || !settlementCashAccountId) return CLEAN_BOOKED_LINES

  if (cashLegs.length === 1) {
    const { data: ownRow, error } = await supabase
      .from('cash_accounts')
      .select('ledger_account')
      .eq('id', settlementCashAccountId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) {
      log.warn('cash_accounts own-row lookup failed', { companyId, error: error.message })
      return CLEAN_BOOKED_LINES
    }
    const ownLedger = (ownRow as { ledger_account?: string } | null)?.ledger_account ?? null
    if (!ownLedger || ownLedger === cashLegs[0]) return CLEAN_BOOKED_LINES

    const topology = await loadCashAccountTopology(supabase, companyId)
    const own = topology?.rows.find((row) => row.id === settlementCashAccountId) ?? null
    if (!topology || !own) return CLEAN_BOOKED_LINES
    // A foreign 19xx line that is NOT a twin of the own row (a transfer to
    // another physical account) posts as typed.
    if (!twinLedgersOf(topology, own, ownLedger).has(cashLegs[0])) return CLEAN_BOOKED_LINES
    const described = describeSiblingsFromTopology(topology, own)
    const sibling = described.siblings.find((row) => row.ledger_account === cashLegs[0]) ?? null
    if (sibling && shouldRepointToSibling(described, sibling)) {
      return { refusedLedger: null, repointCashAccountId: sibling.id }
    }
    // A twin the row may not move to (a dead or disabled twin of a live or
    // still-held row): posting would put the only bank leg on a ledger no
    // connection feeds while the transaction stays here (issue #1643
    // problem 4), the shape the categorize paths rewrite and manualLink
    // refuses. Refuse it (round 5).
    return { refusedLedger: cashLegs[0], repointCashAccountId: null }
  }

  const topology = await loadCashAccountTopology(supabase, companyId)
  if (!topology) return CLEAN_BOOKED_LINES
  const own = topology.rows.find((row) => row.id === settlementCashAccountId) ?? null
  if (!own) return CLEAN_BOOKED_LINES
  const settlementAccount = own.ledger_account
  if (!cashLegs.includes(settlementAccount)) return CLEAN_BOOKED_LINES

  const twins = twinLedgersOf(topology, own, settlementAccount)
  const counterLegs = cashLegs.filter((a) => a !== settlementAccount)
  const twin = counterLegs.find((a) => twins.has(a)) ?? null
  if (twin) return { refusedLedger: twin, repointCashAccountId: null }
  return {
    refusedLedger: findOrphanedCounterLedger(counterLegs, settlementAccount, topology.orphaned),
    repointCashAccountId: null,
  }
}

/**
 * bank_connections.status for the given connection ids. Missing ids (and a
 * failed non-strict lookup) read as "status unknown". Strict preparation
 * aborts on lookup failure so it cannot allocate from incomplete status data.
 */
async function getConnectionStatuses(
  supabase: SupabaseClient,
  companyId: string,
  connectionIds: readonly string[],
  options: { strictReads?: boolean } = {},
): Promise<Map<string, string>> {
  if (connectionIds.length === 0) return new Map()

  const { data, error } = await supabase
    .from('bank_connections')
    .select('id, status')
    .eq('company_id', companyId)
    .in('id', [...connectionIds])

  if (error) {
    if (options.strictReads) throw Object.assign(new Error(error.message), { code: error.code })
    log.warn('bank_connections status lookup failed', { companyId, error: error.message })
    return new Map()
  }

  return new Map(
    ((data ?? []) as Array<{ id: string; status: string }>).map((c) => [c.id, c.status]),
  )
}

/**
 * Of the given bank_connection ids, return the subset whose connection row has
 * status 'revoked'. A revoked connection no longer holds a live claim on its
 * cash_accounts rows: the allocator, the picker-save collision guard, and
 * upsertFromPsd2's promote-in-place path all treat those rows like manual
 * holders so a reconnect can land back on its original ledger account.
 *
 * On lookup failure non-strict callers get an empty set (treat every
 * connection as active); strict preparation propagates the failure.
 */
export async function getRevokedConnectionIds(
  supabase: SupabaseClient,
  companyId: string,
  connectionIds: readonly string[],
  options: { strictReads?: boolean } = {},
): Promise<Set<string>> {
  const statuses = await getConnectionStatuses(supabase, companyId, connectionIds, options)
  return new Set([...statuses.entries()].filter(([, status]) => status === 'revoked').map(([id]) => id))
}

/** isHeldByBank for a caller that has only the connection's id. Throws on a failed read. */
export async function readHeldByBank(
  supabase: SupabaseClient,
  companyId: string,
  connectionId: string | null,
): Promise<boolean> {
  if (connectionId === null) return false
  return !(await getRevokedConnectionIds(supabase, companyId, [connectionId], { strictReads: true })).has(connectionId)
}

/**
 * Find a free BAS class-19 slot for a new PSD2 cash account, respecting the
 * UNIQUE (company_id, ledger_account) constraint. A bank returning N
 * same-currency accounts must not map them all to the currency default:
 * that's exactly the collision this prevents.
 *
 * Rules:
 *   - The currency default (1930/1932/1933/1934) is available when no row
 *     holds it, or when its holder can be promoted in place to the incoming
 *     account (holderAdoptableBy, the database's own rule): no live
 *     connection syncs onto it, same currency, and no IBAN or the same one.
 *     The seeded 1930 row (no IBAN) is taken over that way. Rows held by a
 *     REVOKED connection count as manual too: disconnecting a bank releases
 *     its ledger claims, so reconnecting the same bank gets its original
 *     slot back instead of overflowing to 1939. A manual or revoked holder
 *     with ANOTHER IBAN is a different bank account (a personal account left
 *     from an earlier connection, say): the database refuses to promote it,
 *     so the account overflows instead of failing the whole connection.
 *     `options.iban` is the incoming account's IBAN; omitted, it counts as
 *     an account without one, which never takes over a holder that has one.
 *     A seeded row whose payment details (its clearing and account number,
 *     or when those name no account its printed IBAN) name another account
 *     of the same consent (`options.consent`) is left to that account.
 *   - Overflow walks the free-use 1931-1959 sub-account slots, skipping the
 *     four currency defaults (reserved as suggestions for their currencies)
 *     and any slot held by ANY existing row - promoting an unrelated manual
 *     account (SIE-imported, kassa) would silently steal it.
 *   - Overflow ALSO skips 19xx numbers that already exist in the company's
 *     chart of accounts, even when no cash_accounts row holds them. A chart
 *     imported from SIE carries the company's real bank accounts by name
 *     ("1942 Nordnet", "1938 Danske eSett Settlement") without any PSD2 row
 *     behind them, and handing one of those out as "free" is how a SEK
 *     företagskonto ended up proposed as 1942 Nordnet. Only when every
 *     chart-free slot is exhausted do we fall back to chart-occupied numbers,
 *     so a company with a fully populated 19xx chart still gets an answer.
 *   - `exclude` carries slots already assigned earlier in the caller's loop
 *     but not yet visible in the table.
 *
 * Returns null when no slot is free (or the lookup fails) - callers fall back
 * to their previous behavior and surface the error.
 */
export async function findFreeLedgerAccount(
  supabase: SupabaseClient,
  companyId: string,
  currency: string,
  exclude: ReadonlySet<string> = new Set(),
  options: {
    strictReads?: boolean
    iban?: string | null
    bban?: string | null
    /** Every account the caller is placing from the same consent, the incoming one included. */
    consent?: readonly ConsentAccountRef[]
  } = {},
): Promise<string | null> {
  const preferred = defaultLedgerForCurrency(currency)

  const { data: rows, error } = await supabase
    .from('cash_accounts')
    .select('ledger_account, bank_connection_id, iban, currency, clearing_number, account_number, payee_iban')
    .eq('company_id', companyId)

  if (error) {
    if (options.strictReads) throw Object.assign(new Error(error.message), { code: error.code })
    log.error('findFreeLedgerAccount lookup failed', { companyId, error: error.message })
    return null
  }

  // Chart accounts are advisory here: a failed lookup must not block
  // allocation, it just costs us the "don't steal a named bank account" guard.
  const { data: chartRows, error: chartError } = await supabase
    .from('chart_of_accounts')
    .select('account_number')
    .eq('company_id', companyId)
    .like('account_number', '19%')

  if (chartError) {
    if (options.strictReads) throw Object.assign(new Error(chartError.message), { code: chartError.code })
    log.warn('findFreeLedgerAccount chart lookup failed', {
      companyId,
      error: chartError.message,
    })
  }
  const chartTaken = new Set(
    ((chartRows ?? []) as Array<{ account_number: string }>).map(r => r.account_number),
  )

  const typedRows = (rows ?? []) as Array<{
    ledger_account: string
    bank_connection_id: string | null
    iban: string | null
    currency: string
    clearing_number?: string | null
    account_number?: string | null
    payee_iban?: string | null
  }>
  const revokedConnectionIds = await getRevokedConnectionIds(
    supabase,
    companyId,
    [...new Set(typedRows.map(r => r.bank_connection_id).filter((id): id is string => id !== null))],
    options,
  )

  const anyTaken = new Set(typedRows.map(r => r.ledger_account))
  const holder = typedRows.find(r => r.ledger_account === preferred)
  // Also when the named account already has a row of its own: the seeded row
  // and the statement rows on it then stay where they are, never moved to an
  // account its details do not name.
  const preferredFree = !holder || holderAdoptableBy(
    {
      iban: holder.iban,
      currency: holder.currency,
      live: holder.bank_connection_id !== null && !revokedConnectionIds.has(holder.bank_connection_id),
    },
    { iban: options.iban, currency },
  ) && !(options.consent && seededRowBelongsToAnother(
    holder,
    { iban: options.iban ?? null, bban: options.bban ?? null, currency },
    options.consent,
  ))

  if (!exclude.has(preferred) && preferredFree) return preferred

  // The onboarding preview hands out the same order (lib/onboarding-books/ledger.ts).
  const slot = overflowLedgerSlots([...anyTaken, ...exclude], chartTaken)[0]
  if (slot) {
    if (chartTaken.has(slot)) {
      log.warn('findFreeLedgerAccount fell back to a chart-occupied slot', {
        companyId,
        currency,
        ledger: slot,
      })
    }
    return slot
  }

  log.warn('findFreeLedgerAccount exhausted 1931–1959', { companyId, currency })
  return null
}

/**
 * Allocate a ledger slot for a new PSD2 account AND make sure that account
 * number exists in the company's chart of accounts - cash_accounts has no FK
 * to the chart, but booking (and the AccountPicker, which only lists chart
 * accounts) breaks on numbers the chart doesn't know. Sub-accounts outside
 * the BAS reference (1931, …) are created with metadata derived from the
 * account number; standard numbers get their BAS name.
 */
export async function allocatePsd2LedgerAccount(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  // accountName is accepted for caller compatibility but no longer names the
  // chart account: see the BAS-style naming note in the function body (#1643).
  input: {
    currency: string
    /** The account's IBAN: decides whether it may take over the row on its currency default. */
    iban?: string | null
    bban?: string | null
    /** The consent's accounts: the seeded row goes to the one its payment details name. */
    consent?: readonly ConsentAccountRef[]
    accountName?: string | null
    exclude?: ReadonlySet<string>
    prepareOnly?: boolean
  },
): Promise<string | null> {
  const ledger = await findFreeLedgerAccount(supabase, companyId, input.currency, input.exclude ?? new Set(), {
    strictReads: input.prepareOnly,
    iban: input.iban ?? null,
    bban: input.bban ?? null,
    consent: input.consent,
  })
  if (!ledger) return null
  if (input.prepareOnly) return ledger

  // The CHART account always gets a BAS-style name: the BAS reference name
  // when the slot is a standard account (1930 Företagskonto, 1940 Övriga
  // bankkonton, ...), otherwise "Bankkonto <CUR>" for a free-use sub-account
  // (1931, 1935, ...). ASPSPs report the account holder (i.e. the company) as
  // the account name, and every failed reconnect used to persist another 19xx
  // chart account named after the company (issue #1643 problem 3). The bank's
  // display name still lands on cash_accounts.name via upsertFromPsd2, which
  // is what the pickers show; input.accountName is deliberately ignored here.
  const name = getBASReference(ledger)?.account_name ?? bankLedgerName(input.currency)
  const sync = await syncMappedAccounts(
    supabase,
    companyId,
    userId,
    [
      {
        sourceAccount: ledger,
        sourceName: name,
        targetAccount: ledger,
        targetName: name,
        confidence: 1,
        matchType: 'exact',
        isOverride: false,
      },
    ],
    false,
  )
  if (sync.error) {
    log.error('allocatePsd2LedgerAccount chart sync failed', {
      companyId,
      ledger,
      error: sync.error,
    })
    return null
  }
  return ledger
}

export interface Psd2LedgerResolution {
  ledgerAccount: string
  /**
   * Existing row to promote in place, when the IBAN was already known. Null
   * when the ledger was freshly allocated.
   */
  reuseCashAccountId: string | null
  source: 'iban' | 'allocated'
}

/**
 * Decide which BAS account a PSD2 account should book to, IBAN first.
 *
 * The IBAN identifies the physical bank account; the provider's account `uid`
 * does not survive a re-authorization at every ASPSP, and a fresh connect to
 * an already-connected bank mints a new bank_connection row regardless. Both
 * cases used to look like "an account we have never seen", so the allocator
 * handed out the next free 19xx slot and the user's mapping (1930/1940/1941)
 * silently moved to 1942-1946 on every consent renewal.
 *
 * Matching on the IBAN instead means a known account keeps its ledger, its
 * cash_accounts row id and therefore its linked transactions. The previous
 * holder's connection status is deliberately NOT considered: one IBAN is one
 * physical account, so the connection that just authorized it is the one that
 * owns it. This matters for the case that motivated the fix, where the old
 * connection still reads 'active' because its session was killed bank-side
 * without telling us.
 *
 * Returns null only when allocation itself fails; callers keep their existing
 * fallback.
 */
export async function resolvePsd2LedgerAccount(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  input: {
    iban?: string | null
    bban?: string | null
    currency: string
    /**
     * Every account the caller places from the same consent, this one
     * included. The seeded row then goes to the account its onboarding
     * payment details name, whichever order the bank lists them in.
     */
    consent?: readonly ConsentAccountRef[]
    accountName?: string | null
    exclude?: ReadonlySet<string>
    /** The atomic configuration writer creates any missing chart account. */
    prepareOnly?: boolean
  },
): Promise<Psd2LedgerResolution | null> {
  const exclude = input.exclude ?? new Set<string>()
  // (IBAN, currency), never the IBAN alone: multi-currency accounts copy one
  // IBAN onto every currency pocket, and a EUR pocket must not reuse the SEK row.
  const wanted = physicalAccountKey({ iban: input.iban ?? null, currency: input.currency })

  if (wanted) {
    const { data, error } = await supabase
      .from('cash_accounts')
      .select('id, iban, currency, ledger_account, is_primary, created_at')
      .eq('company_id', companyId)
      .not('iban', 'is', null)

    if (error) {
      if (input.prepareOnly) throw Object.assign(new Error(error.message), { code: error.code })
      // Fall through to allocation: a failed lookup must not block the
      // connection, it just costs us the reuse.
      log.warn('resolvePsd2LedgerAccount iban lookup failed', {
        companyId,
        error: error.message,
      })
    } else {
      // A ledger already claimed earlier in the caller's loop cannot be handed
      // out twice, even on an IBAN hit: two rows on one ledger violate the
      // (company_id, ledger_account) UNIQUE constraint.
      const matches = ((data ?? []) as Array<TwinCandidate & Pick<CashAccount, 'iban' | 'currency'>>)
        .filter(row => physicalAccountKey(row) === wanted && !exclude.has(row.ledger_account))
      // A company card that carries the IBAN is the account (a card the bank
      // connection reads, lib/cash-accounts/ledger-change.ts): a renewal or a
      // reconnect keeps it a card, whatever history a bank row left with the
      // same IBAN holds, and on the card the account step's save holds it to
      // (cardRowOfAccount). The database holds a member to the same rule
      // (promote_psd2_cash_account).
      const card = cardRowOfAccount(matches)
      let match: TwinCandidate | null = card ?? matches[0] ?? null
      if (!card && matches.length > 1) {
        // Twin rows left by a broken reconnect: land on the row with the
        // bookkeeping history instead of whichever PostgREST returned first.
        // A group already split across two posted ledgers has no keeper; rank
        // it by primary, then oldest, so the choice is at least stable.
        let posted = new Set<string>()
        try {
          posted = await ledgersWithPostedLines(supabase, companyId, matches.map(r => r.ledger_account))
        } catch (postedError) {
          if (input.prepareOnly) throw postedError
          log.warn('resolvePsd2LedgerAccount posted-lines lookup failed', {
            companyId,
            error: postedError instanceof Error ? postedError.message : String(postedError),
          })
        }
        match = pickKeeper(matches, posted) ?? pickKeeper(matches, new Set())
      }
      if (match) {
        return {
          ledgerAccount: match.ledger_account,
          reuseCashAccountId: match.id,
          source: 'iban',
        }
      }
    }
  }

  const allocated = await allocatePsd2LedgerAccount(supabase, companyId, userId, {
    currency: input.currency,
    iban: input.iban ?? null,
    bban: input.bban ?? null,
    consent: input.consent,
    accountName: input.accountName,
    exclude,
    prepareOnly: input.prepareOnly,
  })
  if (!allocated) return null
  return { ledgerAccount: allocated, reuseCashAccountId: null, source: 'allocated' }
}

/**
 * Promote and mirror a PSD2 account through one database transaction. Routing,
 * movable transactions, retirement and primary handover either all commit or
 * all roll back. Never fall back to independent table writes after an error.
 */
export async function upsertFromPsd2(
  supabase: SupabaseClient,
  companyId: string,
  input: UpsertFromPsd2Input,
): Promise<void> {
  const { data, error } = await supabase.rpc('promote_psd2_cash_account', {
    p_company_id: companyId,
    p_input: input,
  })
  if (error) {
    throw Object.assign(new Error(`cash_accounts upsert failed: ${error.message}`), { code: error.code })
  }
  if (!data || typeof data.cashAccountId !== 'string' || data.cashAccountId.length === 0) {
    throw new Error('cash_accounts upsert failed: missing promotion acknowledgement')
  }
}

/**
 * Turn a disabled cash account back on because transactions are being put on
 * it. One definition for every path that binds rows to an account by ledger:
 * ensureManualCashAccount (bank-file import, create_transactions, Stripe sync)
 * and the move-transaction route.
 *
 * The company turned the account off as unused (setEnabled); rows arriving on
 * it mean it is in use again. Binding them to a hidden account instead would
 * recreate exactly what the disable guard refuses (open transactions on a
 * disabled account), refusing would stall unattended callers, and a second
 * row is impossible under UNIQUE (company_id, ledger_account). A row a bank
 * connection holds is left alone: its flag is the connection's, not ours. A
 * revoked connection left on the row holds nothing (isHeldByBank).
 *
 * The one account it never turns on is an invoice payee. `enabled` is one of
 * isUsableInvoicePayee's conditions and flipping it by hand is owner/admin
 * only: a payee may have been turned off because its printed payment details
 * are stale (an account closed at the bank), and an import must not put them
 * back on customer invoices. That refuses with CASH_ACCOUNT_DISABLED_PAYEE and
 * binds nothing; an owner or admin turns the account on in settings first.
 * Only a giro or bank account (1920-1999) can be a payee, so the unattended
 * Stripe sync (1686) never meets this.
 *
 * Returns whether it wrote. Throws if the write fails or matches no row, so
 * the caller never binds rows to an account that stayed hidden.
 */
export async function reenableIfUnused(
  supabase: SupabaseClient,
  companyId: string,
  row: {
    id: string
    enabled?: boolean | null
    bank_connection_id?: string | null
    invoice_payee?: boolean | null
  },
): Promise<boolean> {
  const connectionId = row.bank_connection_id ?? null
  if (row.enabled !== false || (await readHeldByBank(supabase, companyId, connectionId))) return false
  if (row.invoice_payee === true) {
    throw Object.assign(
      new Error('cash_accounts re-enable refused: the account is an invoice payee, an owner or admin must turn it on'),
      { code: 'CASH_ACCOUNT_DISABLED_PAYEE' },
    )
  }
  const write = supabase.from('cash_accounts').update({ enabled: true }).eq('company_id', companyId).eq('id', row.id)
  const { data, error } = await (
    connectionId === null ? write.is('bank_connection_id', null) : write.eq('bank_connection_id', connectionId)
  ).select('id')
  if (error) throw new Error(`cash_accounts re-enable failed: ${error.message}`)
  // The guarded UPDATE matched nothing: a bank connection claimed the row (or
  // it went away) between the caller's read and this write. Fail closed rather
  // than let the caller bind rows after a re-enable that did not happen; a
  // retry reads the row as connection-held and takes the no-op path above.
  if (!data || data.length === 0) {
    throw new Error('cash_accounts re-enable failed: the account changed while it was being turned back on, try again')
  }
  log.info('re-enabled a disabled cash account: transactions are being put on it', {
    companyId,
    cashAccountId: row.id,
  })
  return true
}

export type CashAccountDisabledPayee = Error & { code: 'CASH_ACCOUNT_DISABLED_PAYEE' }

/**
 * reenableIfUnused's refusal of a turned-off invoice payee, so a caller can
 * answer it as a refusal instead of a failure (the create_transactions
 * approval in commit.ts).
 */
export function isCashAccountDisabledPayee(err: unknown): err is CashAccountDisabledPayee {
  return err instanceof Error && (err as { code?: unknown }).code === 'CASH_ACCOUNT_DISABLED_PAYEE'
}

/** What CASH_ACCOUNT_CURRENCY_MISMATCH names: the ledger, the currency its account holds, the row's. */
export interface CashAccountCurrencyMismatchDetails {
  ledger_account: string
  account_currency: string
  currency: string
}

export type CashAccountCurrencyMismatch = Error & {
  code: 'CASH_ACCOUNT_CURRENCY_MISMATCH'
  details: CashAccountCurrencyMismatchDetails
}

/**
 * A ledger holds one currency: (company_id, ledger_account) is UNIQUE, so a
 * row in another currency can never be bound to the kassakonto already on
 * its ledger. The refusal for that (CASH_ACCOUNT_CURRENCY_MISMATCH), or null
 * when the account is in the row's currency or has none recorded. The one
 * definition (scripts/checks/one-definition/cash-account-one-currency.mjs):
 * ensureManualCashAccount refuses with it, and a door asks it before it
 * stages (findCashAccountCurrencyMismatch).
 */
export function cashAccountCurrencyMismatch(
  ledgerAccount: string,
  accountCurrency: string | null,
  currency: string,
): CashAccountCurrencyMismatch | null {
  if (!accountCurrency || accountCurrency.toUpperCase() === currency.toUpperCase()) return null
  return Object.assign(
    new Error(`Cash account ${ledgerAccount} is denominated in ${accountCurrency}, not ${currency.toUpperCase()}`),
    {
      code: 'CASH_ACCOUNT_CURRENCY_MISMATCH' as const,
      details: { ledger_account: ledgerAccount, account_currency: accountCurrency, currency: currency.toUpperCase() },
    },
  )
}

export function isCashAccountCurrencyMismatch(err: unknown): err is CashAccountCurrencyMismatch {
  return err instanceof Error && (err as { code?: unknown }).code === 'CASH_ACCOUNT_CURRENCY_MISMATCH'
}

/**
 * The refusal ensureManualCashAccount would give a row in `currency` on
 * `ledgerAccount`, read without writing anything. Null when the ledger has
 * no kassakonto yet (the approval creates one in the row's currency) or has
 * one in that currency. A failed read answers null: the approval checks
 * again before it stores anything.
 */
export async function findCashAccountCurrencyMismatch(
  supabase: SupabaseClient,
  companyId: string,
  ledgerAccount: string,
  currency: string,
): Promise<CashAccountCurrencyMismatch | null> {
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('currency')
    .eq('company_id', companyId)
    .eq('ledger_account', ledgerAccount)
    .maybeSingle()
  if (error || !data) return null
  return cashAccountCurrencyMismatch(ledgerAccount, (data as { currency: string | null }).currency, currency)
}

/**
 * Find (or create) a manual cash account for a BAS ledger slot, so transactions
 * ingested outside the PSD2 flow (create_transactions / CSV) can carry a real
 * cash_account_id instead of NULL. Without the link, reconciliation 404s on the
 * account and the match dialog falls back to 1930 (issue #1016).
 *
 * Manual rows (source='manual', bank_connection_id=null) are already first-class:
 * every company is seeded a manual 1930 the same way, and upsertFromPsd2 promotes
 * a manual holder in place if a bank later claims the slot. So pre-creating one
 * here does NOT race the PSD2 sync (the concern noted in lib/transactions/ingest.ts):
 * the worst case is a later connection promoting this row, which is the intended flow.
 *
 * Keyed on the (company_id, ledger_account) UNIQUE constraint: a concurrent
 * insert surfaces as 23505, which we treat as "someone else won the race" and
 * re-read. The row's currency follows the first transaction that created it; a
 * ledger account holds one currency by that same constraint. `marks` are
 * written on a row this makes, never on one it finds (a payment provider's
 * balance names its provider and account: lib/cash-accounts/provider-balance-read.ts).
 * `acceptFound` sees the id of a row this finds (up front or as a race's
 * winner) before it is returned, and refuses it by throwing.
 */
export async function ensureManualCashAccount(
  supabase: SupabaseClient,
  companyId: string,
  ledgerAccount: string,
  currency: string,
  name?: string | null,
  marks: { payment_provider?: string; payment_provider_account?: string } = {},
  acceptFound?: (id: string) => Promise<void>,
): Promise<string> {
  const existing = await supabase
    .from('cash_accounts')
    .select('id, currency, enabled, bank_connection_id, invoice_payee')
    .eq('company_id', companyId)
    .eq('ledger_account', ledgerAccount)
    .maybeSingle()
  if (existing.error) {
    throw new Error(`ensureManualCashAccount lookup failed: ${existing.error.message}`)
  }
  // (company_id, ledger_account) is UNIQUE, so a ledger holds exactly one
  // currency. A different-currency transaction pointing at the same ledger is
  // a real conflict (e.g. a SEK row landing on a ledger already claimed for
  // USD): refuse with CASH_ACCOUNT_CURRENCY_MISMATCH instead of binding it to
  // the wrong-currency account, so a caller can answer it as a refusal.
  // Applied to the row found up front and to the winner of a 23505 race alike.
  const idIfSameCurrency = (row: { id: string; currency: string | null }): string => {
    const mismatch = cashAccountCurrencyMismatch(ledgerAccount, row.currency, currency)
    if (mismatch) throw mismatch
    return row.id
  }
  if (existing.data) {
    const row = existing.data as {
      id: string
      currency: string | null
      enabled: boolean
      bank_connection_id: string | null
      invoice_payee: boolean | null
    }
    const id = idIfSameCurrency(row)
    await acceptFound?.(id)
    await reenableIfUnused(supabase, companyId, { ...row, id })
    return id
  }

  const insert = await supabase
    .from('cash_accounts')
    .insert({
      company_id: companyId,
      ledger_account: ledgerAccount,
      currency: currency.toUpperCase(),
      name: name?.trim() || `Bankkonto ${currency.toUpperCase()}`,
      enabled: true,
      is_primary: false,
      source: 'manual' as CashAccountSource,
      payment_provider: marks.payment_provider,
      payment_provider_account: marks.payment_provider_account,
    })
    .select('id')
    .single()

  if (insert.error) {
    // Lost the (company_id, ledger_account) race: re-read the winner's row.
    if (insert.error.code === '23505') {
      const reread = await supabase
        .from('cash_accounts')
        .select('id, currency')
        .eq('company_id', companyId)
        .eq('ledger_account', ledgerAccount)
        .maybeSingle()
      if (reread.data) {
        const id = idIfSameCurrency(reread.data as { id: string; currency: string | null })
        await acceptFound?.(id)
        return id
      }
    }
    log.error('ensureManualCashAccount insert failed', {
      companyId,
      ledgerAccount,
      error: insert.error.message,
    })
    throw new Error(`ensureManualCashAccount insert failed: ${insert.error.message}`)
  }

  return (insert.data as { id: string }).id
}

/**
 * The cash account a hand-entered transaction settles on when the caller
 * names no ledger account: the only enabled account in the row's currency,
 * else the primary among them. With a bank connection given, only that
 * connection's accounts are candidates, so a row the caller tied to one bank
 * is never bound to another. Null when that leaves no single answer.
 *
 * The one rule for every door that creates a transaction without naming an
 * account: the dashboard's manual form (app/api/transactions), the MCP
 * create_transactions executor (lib/pending-operations/commit.ts) and an
 * ingest batch without a settlement account (lib/transactions/ingest.ts: the
 * v1 ingest and bank-file endpoints).
 *
 * Every bank-feed and bank-file row is bound to an account at ingest; a row
 * staged by gnubok_create_transactions without ledger_account was stored with
 * cash_account_id NULL (crm#1171). The rule picks what the NULL row already
 * meant to its readers: resolveSettlementAccount books a NULL row on the only
 * same-currency account, and scopeTransactionsToAccount lets only the primary
 * account claim NULL rows. Bound, the row also shows under its account's
 * cash_account_id filter, which a NULL row never matched.
 *
 * A failed read answers null (the row stays unassigned, as before) rather
 * than failing the write it rides along with. The ledger account comes back
 * with the id: ingestTransactions binds a batch by its settlement account
 * (readBatchCashAccount), which is unique per company.
 */
export async function resolveDefaultCashAccount(
  supabase: SupabaseClient,
  companyId: string,
  currency: string,
  bankConnectionId?: string | null,
): Promise<{ id: string; ledger_account: string } | null> {
  // Banks only: a row created without naming an account is never a card
  // purchase, and a card must not make the only bank account ambiguous.
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('id, ledger_account, is_primary, bank_connection_id')
    .eq('company_id', companyId)
    .eq('enabled', true)
    .eq('kind', 'bank')
    .eq('currency', currency.toUpperCase())
  if (error) {
    log.warn('resolveDefaultCashAccount lookup failed; row stays unassigned', {
      companyId,
      currency,
      error: error.message,
    })
    return null
  }
  const rows = (data ?? []) as Array<{ id: string; ledger_account: string; is_primary: boolean | null; bank_connection_id: string | null }>
  const candidates = bankConnectionId ? rows.filter((row) => row.bank_connection_id === bankConnectionId) : rows
  const picked = candidates.length === 1 ? candidates[0] : candidates.find((row) => row.is_primary === true)
  return picked ? { id: picked.id, ledger_account: picked.ledger_account } : null
}

/**
 * Whether the id is one of the company's own bank connections: what a row
 * that does not come from the bank feed may be tied to (create_transactions,
 * when it is staged and when it is approved). Throws when it cannot be read.
 */
export async function isBankConnectionOfCompany(
  supabase: SupabaseClient,
  companyId: string,
  connectionId: string,
): Promise<boolean> {
  if (!isUuid(connectionId)) return false
  const { data, error } = await supabase
    .from('bank_connections')
    .select('id')
    .eq('id', connectionId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw dbError(error, 'bank connection lookup failed')
  return !!data
}

/**
 * Toggle the enabled flag of a cash account no bank connection holds: the
 * seeded manual row, a SIE-imported one, or one a disconnect released.
 *
 * The rules live in the UPDATE's own predicate, not in a read before it, so
 * they hold for every caller and cannot go stale between check and write:
 *   - never a row a bank connection holds. Its flag mirrors
 *     bank_connections.accounts_data[].enabled, which is also what the sync
 *     reads; upsertFromPsd2 rewrites it from there. Flipping only this copy
 *     would hide an account that keeps syncing, or show one the picker turned
 *     off because another company claims it. A revoked connection holds
 *     nothing: its id on the row (`endedConnectionId`, which the caller has
 *     read as revoked) is a leftover, and the row is written while it is that.
 *   - never disable the primary: the primary must stay an enabled account
 *     (lib/cash-accounts/primary.ts), not a hidden row.
 *
 * Returns null when no row qualified; the caller re-reads to say why. Open
 * transactions are the caller's check (hasOpenTransactions): they live in
 * another table, and ensureManualCashAccount re-enables on the ingest side.
 */
export async function setEnabled(
  supabase: SupabaseClient,
  companyId: string,
  cashAccountId: string,
  enabled: boolean,
  endedConnectionId: string | null = null,
): Promise<CashAccount | null> {
  let q = supabase
    .from('cash_accounts')
    .update({ enabled })
    .eq('company_id', companyId)
    .eq('id', cashAccountId)
  q = endedConnectionId === null ? q.is('bank_connection_id', null) : q.eq('bank_connection_id', endedConnectionId)
  if (!enabled) q = q.eq('is_primary', false)
  const { data, error } = await q.select('*').maybeSingle()
  if (error) throw new Error(`cash_accounts setEnabled failed: ${error.message}`)
  return (data as CashAccount | null) ?? null
}

/**
 * Whether a cash account still has work pending (open_bank_rows). Disabling an
 * account with open work would hide it from Konton and the booking flows while
 * its rows still need a decision. A head count, so no page cap can wave through
 * an account that still has unbokförda affärshändelser (BFL 5 kap).
 */
export async function hasOpenTransactions(
  supabase: SupabaseClient,
  companyId: string,
  cashAccountId: string,
): Promise<boolean> {
  const { count, error } = await supabase
    .from('open_bank_rows')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('cash_account_id', cashAccountId)
  if (error) throw new Error(`cash_accounts hasOpenTransactions failed: ${error.message}`)
  return (count ?? 0) > 0
}

/**
 * Set or clear the verifikationsserie override for a cash account. null means
 * "follow the per-source-type default"; the engine reads this via
 * resolveCashAccountVoucherSeries() when it books from the account.
 */
export async function setVoucherSeries(
  supabase: SupabaseClient,
  companyId: string,
  cashAccountId: string,
  voucherSeries: string | null,
): Promise<CashAccount | null> {
  const { data, error } = await supabase
    .from('cash_accounts')
    .update({ voucher_series: voucherSeries })
    .eq('company_id', companyId)
    .eq('id', cashAccountId)
    .select('*')
    .maybeSingle()
  if (error) throw new Error(`cash_accounts setVoucherSeries failed: ${error.message}`)
  return (data as CashAccount | null) ?? null
}

/** Set or clear (null) the last four digits of the cards that pay from the account (lib/inkorg/payment-accounts.ts reads them). */
export async function setCardNumbers(
  supabase: SupabaseClient,
  companyId: string,
  cashAccountId: string,
  cardLast4: string[] | null,
): Promise<CashAccount | null> {
  const { data, error } = await supabase
    .from('cash_accounts')
    .update({ card_last4: cardLast4 })
    .eq('company_id', companyId)
    .eq('id', cashAccountId)
    .select('*')
    .maybeSingle()
  if (error) throw new Error(`cash_accounts setCardNumbers failed: ${error.message}`)
  return (data as CashAccount | null) ?? null
}
