/**
 * Which skattekonto rows are open work: the one definition behind Att göra
 * (Bokför skattekontohändelser), the Hem step, the Transaktioner inbox, the
 * skattekonto page and the reconciliation's before_history list
 * (scripts/checks/one-definition/skattekonto-row-open.mjs).
 *
 * A row is open work when
 *   - Skatteverket has carried it out (status 'booked', its "tidigare";
 *     'upcoming' is a charge still to come, with nothing to book yet),
 *   - no verifikat holds it (journal_entry_id is the booked marker here,
 *     unlike bank rows) and the user has not ignored it, and
 *   - it is dated on or after the latest ingående balans on the skattekonto
 *     account (1630, or 2012 for an enskild firma that runs it there).
 *
 * The IB restates everything booked before it (findOpeningBalanceFloor): a
 * migrated company's time at its previous system, and every year closed in
 * the app, is in that balance. A row dated before it is history the IB
 * carries, not an event to book: booking it would put it on the account a
 * second time. Such a row is listed apart (before_history in the
 * reconciliation), outside every sum and count, and may still be linked to
 * the verifikat that holds it or ignored; nothing asks for either
 * (crm#1153, crm#2010). Whether the IB itself agrees with Skatteverket is
 * the reconciliation's opening difference, a line of its own.
 *
 * Client-safe: the reader only takes a client as an argument, the browser
 * client included (it reads through two RPCs).
 */
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { findOpeningBalanceFloor } from '@/lib/bookkeeping/ledger-balance'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { resolveSkattekontoAccount, type SkattekontoLedgerAccount } from './skattekonto-account'

/**
 * A Kronofogden-only row: an event on Kronofogden's side of the skattekonto
 * that leaves Skatteverket's side untouched, such as "Inbetalt till KFM" or
 * kostnadsränta charged at Kronofogden. Skatteverket's answer carries an
 * amount at Kronofogden (beloppKronofogden) and none at Skatteverket
 * (beloppSkatteverket). The sync stores such a row with this status,
 * belopp_skatteverket 0 and belopp_kronofogden as given, so the mirror holds
 * every event Skatteverket reported (its saldoKronofogden is the sum of the
 * rows' belopp_kronofogden).
 *
 * It is no Skatteverket event: nothing to book on the skattekonto account,
 * match, ignore or reconcile against it. Every reader of Skatteverket's side
 * reads status 'booked' or 'upcoming' (whereSkatteverketRow when it reads
 * every status), so the row stays out of the work lists, counts, bookings,
 * proposals and the reconciliation; a database CHECK keeps it unlinked,
 * unproposed and unignored (migration 20261216174513). How such an event is
 * booked waits on an account decision.
 */
export const KRONOFOGDEN_ROW_STATUS = 'kronofogden'

/** The statuses of a row on Skatteverket's side: carried out ('booked') or to come ('upcoming'). */
const SKATTEVERKET_ROW_STATUSES = ['booked', 'upcoming'] as const

/** The fields of a transaktioner row from Skatteverket the reading uses. */
interface SkattekontoIncomingAmounts {
  transaktionsidentitet?: number | null
  transaktionsdatum?: unknown
  transaktionstext?: unknown
  beloppSkatteverket?: unknown
  beloppKronofogden?: unknown
}

const isAmount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/**
 * Whether a carried-out row of Skatteverket's answer (tidigareTransaktioner)
 * is Kronofogden-only (see KRONOFOGDEN_ROW_STATUS): no amount at
 * Skatteverket, an amount other than 0 at Kronofogden, and the identity,
 * date and text a stored row needs. A row missing both amounts is not one.
 */
export function isKronofogdenOnlyTransaction(tx: SkattekontoIncomingAmounts): boolean {
  return (
    tx.transaktionsidentitet != null &&
    typeof tx.transaktionsdatum === 'string' &&
    tx.transaktionsdatum.length > 0 &&
    typeof tx.transaktionstext === 'string' &&
    tx.transaktionstext.length > 0 &&
    !isAmount(tx.beloppSkatteverket) &&
    isAmount(tx.beloppKronofogden) &&
    tx.beloppKronofogden !== 0
  )
}

/** Whether a stored row is Kronofogden-only (see KRONOFOGDEN_ROW_STATUS). */
export function isKronofogdenOnlyRow(row: { status: string }): boolean {
  return row.status === KRONOFOGDEN_ROW_STATUS
}

/** Swedish, shown as is: the refusal when a Kronofogden-only row is asked to be booked, linked or ignored. */
export const KRONOFOGDEN_ROW_REFUSAL =
  'Händelsen hör till Kronofogden, inte till Skatteverket, och hanteras inte här.'

/**
 * A read of skattekonto_transactions narrowed to Skatteverket's side: for a
 * reader that takes every status, so a Kronofogden-only row never reaches it.
 */
export function whereSkatteverketRow<Query>(query: Query): Query {
  return (query as unknown as { in(column: string, values: readonly string[]): Query }).in('status', SKATTEVERKET_ROW_STATUSES)
}

/** The fields of a skattekonto_transactions row the reading uses. */
export interface SkattekontoWorkRow {
  status: string
  journal_entry_id: string | null
  is_ignored: boolean | null
  transaktionsdatum: string
}

/** Carried out at Skatteverket, and neither linked nor ignored here. */
function settledAndUnhandled(row: SkattekontoWorkRow): boolean {
  return row.status === 'booked' && !row.journal_entry_id && !row.is_ignored
}

/**
 * Whether the ingående balans dated `openingDate` carries the row: it is
 * dated before it. No IB (null) carries nothing.
 */
function carriedByOpeningBalance(row: Pick<SkattekontoWorkRow, 'transaktionsdatum'>, openingDate: string | null): boolean {
  return openingDate !== null && row.transaktionsdatum < openingDate
}

/** A row that is open work (see the module doc). */
export function isOpenSkattekontoRow(row: SkattekontoWorkRow, openingDate: string | null): boolean {
  return settledAndUnhandled(row) && !carriedByOpeningBalance(row, openingDate)
}

/**
 * A row that would be open work but for the date: unlinked, not ignored and
 * carried by the IB. The reconciliation lists these as before_history and
 * the skattekonto page marks them as part of the opening balance.
 */
export function isSkattekontoRowBeforeHistory(row: SkattekontoWorkRow, openingDate: string | null): boolean {
  return settledAndUnhandled(row) && carriedByOpeningBalance(row, openingDate)
}

/** The filter methods the reading uses, on any query of skattekonto_transactions. */
interface OpenRowFilter {
  eq(column: string, value: string | boolean): OpenRowFilter
  is(column: string, value: null): OpenRowFilter
  gte(column: string, value: string): OpenRowFilter
}

/** isOpenSkattekontoRow as a filter on a query of skattekonto_transactions. */
export function whereSkattekontoRowOpen<Query>(query: Query, openingDate: string | null): Query {
  const open = (query as unknown as OpenRowFilter)
    .eq('status', 'booked')
    .is('journal_entry_id', null)
    .eq('is_ignored', false)
  return (openingDate ? open.gte('transaktionsdatum', openingDate) : open) as unknown as Query
}

/**
 * The rows of a read of GET /api/extensions/ext/skatteverket/skattekonto/
 * transaktioner that can be work here: none when the read says the company
 * keeps its skattekonto outside the books (in_books false,
 * lib/company/skattekonto-in-books.ts), else every row it holds. The
 * caller narrows them to open work with isOpenSkattekontoRow.
 */
export function skattekontoRowsInBooks<Row>(data: { booked?: Row[] | null; in_books?: unknown } | null | undefined): Row[] {
  if (data?.in_books === false) return []
  return data?.booked ?? []
}

/**
 * The date of the latest ingående balans on the company's skattekonto
 * account through `through` (today in Sweden when absent), or null when the
 * account has none. Throws when it cannot be read: a caller that guesses
 * null shows every row as work, which is the safe side, and says so.
 */
export async function readSkattekontoOpeningDate(
  supabase: SupabaseDataClient,
  companyId: string,
  options: { account?: SkattekontoLedgerAccount; through?: string } = {},
): Promise<string | null> {
  const account = options.account ?? (await resolveSkattekontoAccount(supabase, companyId))
  const floor = await findOpeningBalanceFloor(supabase, companyId, account, options.through ?? todayIsoStockholm())
  return floor?.date ?? null
}
