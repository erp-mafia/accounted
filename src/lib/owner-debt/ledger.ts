/**
 * The ledger side of kontoförd ränta (credited-interest.ts): which verifikat
 * move the owner's debt, which are booked kontoförd ränta, and which cancel
 * each other out.
 *
 * - A reversed entry and its storno (reverses_id) are left out both: they net
 *   to zero, and on different dates they would charge interest on a debt that
 *   never stood.
 * - Likewise an entry whose description reads "Annullering av <ver>" (an
 *   annulment carried over from an earlier system as a voucher of its own)
 *   together with the voucher it names, when that one's lines are exactly the
 *   mirror image in the same fiscal year.
 * - An entry with lines on 8400-8499, 2710 and an owner account is a booked
 *   kontoförd ränta: gross = net 84xx debit, tax = net 2710 credit, net = net
 *   owner-account credit. One whose description starts with
 *   CORRECTION_PREFIX, or whose gross is 0 or less, is a correction of
 *   earlier ones rather than a period of its own.
 * - Every other owner-account line is a movement, credit minus debit per
 *   entry and account.
 *
 * `adjustments` covers what the ledger cannot say: a line that belongs to
 * someone else (exclude), or a repayment that belongs to an earlier day
 * (effective_date), e.g. a salary booked on the owner's löneskuld account
 * that partly was another employee's.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines, fetchLinesByEntryIds } from '@/lib/bookkeeping/entry-lines'
import { roundOre } from '@/lib/money'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { RANTEFORDELNING_SLR_PCT_BY_INCOME_YEAR } from '@/lib/bokslut/enskild-firma/rantefordelning-calculator'
import type { BookedCreditedInterest, OwnerDebtMovement } from './credited-interest'

/** The description every correction voucher of this module starts with. */
export const CORRECTION_PREFIX = 'Rättelse kontoförd ränta'

export const DEFAULT_OWNER_DEBT_ACCOUNTS = ['2893', '2898', '2829', '2821'] as const

export interface LedgerLine {
  account: string
  debit: number
  credit: number
}

export interface LedgerEntry {
  id: string
  voucher: string
  entryDate: string
  status: string
  reversesId: string | null
  description: string
  /** Stockholm date the entry was created. */
  registeredOn: string
  fiscalPeriodId: string | null
  /** journal_entries.source_type; absent where the reader does not need it. */
  sourceType?: string | null
  lines: LedgerLine[]
}

export interface OwnerDebtAdjustment {
  entryId: string
  account: string
  /** Leave the entry's line on this account out entirely. */
  exclude?: boolean
  /** Count the line on this day instead of the entry date. */
  effectiveDate?: string
}

export interface OwnerDebtLedger {
  openingDebt: number
  movements: OwnerDebtMovement[]
  booked: BookedCreditedInterest[]
  /** Booked corrections of earlier kontoförd ränta (CORRECTION_PREFIX, or a gross of 0 or less). */
  corrections: BookedCreditedInterest[]
  /** Entry ids left out as reversed/annulled pairs. */
  voided: string[]
}

const ANNULMENT = /^\s*Annullering av ([A-ZÅÄÖ]*\d+)\b/i

function netByAccount(lines: readonly LedgerLine[]): Map<string, number> {
  const map = new Map<string, number>()
  for (const l of lines) map.set(l.account, roundOre((map.get(l.account) ?? 0) + l.credit - l.debit))
  return map
}

function mirrors(a: LedgerEntry, b: LedgerEntry): boolean {
  const na = netByAccount(a.lines)
  const nb = netByAccount(b.lines)
  if (na.size !== nb.size) return false
  for (const [account, amount] of na) if (roundOre((nb.get(account) ?? 0) + amount) !== 0) return false
  return true
}

/** Entry ids that cancel out: reversed entries, their stornos, and annulled pairs. */
export function voidedEntryIds(entries: readonly LedgerEntry[]): Set<string> {
  const voided = new Set<string>()
  for (const e of entries) {
    if (e.status === 'reversed') voided.add(e.id)
    if (e.reversesId) {
      voided.add(e.id)
      voided.add(e.reversesId)
    }
  }
  for (const e of entries) {
    const m = ANNULMENT.exec(e.description)
    if (!m || voided.has(e.id)) continue
    const target = entries.find(
      (o) => o.id !== e.id && !voided.has(o.id) && o.voucher === m[1] && o.fiscalPeriodId === e.fiscalPeriodId && o.entryDate <= e.entryDate && mirrors(o, e),
    )
    if (target) {
      voided.add(e.id)
      voided.add(target.id)
    }
  }
  return voided
}

function isInterestAccount(account: string): boolean {
  return account >= '8400' && account <= '8499'
}

export function buildOwnerDebtLedger(
  entries: readonly LedgerEntry[],
  options: { accounts: readonly string[]; from: string; through: string; adjustments?: readonly OwnerDebtAdjustment[] },
): OwnerDebtLedger {
  const owner = new Set(options.accounts)
  const voided = voidedEntryIds(entries)
  const adjustment = (entryId: string, account: string) => options.adjustments?.find((a) => a.entryId === entryId && a.account === account)

  let openingDebt = 0
  const movements: OwnerDebtMovement[] = []
  const booked: BookedCreditedInterest[] = []
  const corrections: BookedCreditedInterest[] = []
  for (const e of entries) {
    if (voided.has(e.id) || e.entryDate > options.through) continue
    const net = netByAccount(e.lines)
    const ownerNet = [...net].filter(([account]) => owner.has(account))
    if (ownerNet.length === 0) continue

    const interestLines = [...net].filter(([a]) => isInterestAccount(a))
    if (interestLines.length > 0 && net.has('2710') && e.entryDate >= options.from) {
      const credit: BookedCreditedInterest = {
        date: e.entryDate,
        gross: roundOre(-interestLines.reduce((n, [, v]) => n + v, 0)),
        tax: net.get('2710') ?? 0,
        net: roundOre(ownerNet.reduce((n, [, v]) => n + v, 0)),
        registeredOn: e.registeredOn,
        ref: `${e.voucher} ${e.entryDate}`,
        entryId: e.id,
      }
      if (e.description.startsWith(CORRECTION_PREFIX) || credit.gross <= 0) corrections.push(credit)
      else booked.push(credit)
      continue
    }

    for (const [account, amount] of ownerNet) {
      if (amount === 0) continue
      const adj = adjustment(e.id, account)
      if (adj?.exclude) continue
      const date = adj?.effectiveDate ?? e.entryDate
      if (date < options.from) openingDebt += amount
      else movements.push({ date, amount, registeredOn: e.registeredOn, ref: `${e.voucher} ${e.entryDate} ${account}` })
    }
  }
  movements.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  booked.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  corrections.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  return { openingDebt: roundOre(openingDebt), movements, booked, corrections, voided: [...voided] }
}

interface EntryRow {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  status: string
  reverses_id: string | null
  description: string | null
  created_at: string
  fiscal_period_id: string | null
  source_type: string | null
}

/**
 * Every posted or reversed entry through `through` that touches an owner
 * account, with all its lines (the 84xx/2710 lines decide whether it is a
 * kontoförd ränta). Throws on a failed read.
 */
export async function loadOwnerDebtEntries(supabase: SupabaseClient, companyId: string, accounts: readonly string[], through: string): Promise<LedgerEntry[]> {
  const touching = await fetchEntryLines<{ journal_entry_id: string; journal_entries: EntryRow }>({
    supabase,
    entryColumns: 'voucher_series, voucher_number, entry_date, status, reverses_id, description, created_at, fiscal_period_id, source_type',
    lineColumns: 'journal_entry_id',
    filterEntries: (q) => q.eq('company_id', companyId).in('status', ['posted', 'reversed']).lte('entry_date', through),
    filterLines: (q) => q.in('account_number', [...accounts]),
  })
  const byEntry = new Map<string, LedgerEntry>()
  for (const l of touching) {
    if (byEntry.has(l.journal_entry_id)) continue
    const e = l.journal_entries
    byEntry.set(l.journal_entry_id, {
      id: l.journal_entry_id,
      voucher: formatVoucher(e),
      entryDate: e.entry_date,
      status: e.status,
      reversesId: e.reverses_id,
      description: e.description ?? '',
      registeredOn: todayIsoStockholm(new Date(e.created_at)),
      fiscalPeriodId: e.fiscal_period_id,
      sourceType: e.source_type,
      lines: [],
    })
  }
  const lines = await fetchLinesByEntryIds<{ id: string; journal_entry_id: string; account_number: string; debit_amount: number | string | null; credit_amount: number | string | null }>(
    supabase,
    [...byEntry.keys()],
    'account_number, debit_amount, credit_amount',
  )
  for (const l of lines) {
    byEntry.get(l.journal_entry_id)?.lines.push({ account: l.account_number, debit: Number(l.debit_amount || 0), credit: Number(l.credit_amount || 0) })
  }
  return [...byEntry.values()]
}

/** The owner's loan rate: statslåneräntan of the inkomstår (30 November the year before) plus `marginPct`. */
export function ownerLoanRatePct(year: number, marginPct = 1): number | null {
  const slr = RANTEFORDELNING_SLR_PCT_BY_INCOME_YEAR[year]
  return slr === undefined ? null : roundOre(slr + marginPct)
}
