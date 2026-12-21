import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import type { VoucherMovements } from '@/lib/reports/kassaflodesanalys-statement'
import type { CashFlowK3TransitionEntry } from '@/lib/reports/cash-flow-k3-transition'

/**
 * The journal reads of the kassaflödesanalys. Its balances come from
 * generateTrialBalance; what account totals cannot keep is which movements
 * happened together in one voucher, and that is all these reads are for: the
 * income-tax bridge's 2510 evidence (cash-flow-tax.ts), the statement's
 * gross split of loans and acquisitions and its exchange differences on
 * likvida medel, and the verifikat the transition to K3 booked.
 */

/**
 * The entries a kassaflödesanalys reads, beyond company and period: posted
 * and reversed entries (a storno nets its original), less the opening-balance
 * entry (already in IB) and `excludedEntryIds`, the same set the trial balance
 * the statement is built from leaves out.
 */
export interface CashFlowEntryScope {
  openingEntryId: string | null
  excludedEntryIds: readonly string[]
}

/** `scope` as filters on a journal_entries query. */
export function scopeCashFlowEntries(
  query: EntryLinesQuery,
  companyId: string,
  fiscalPeriodId: string,
  scope: CashFlowEntryScope,
): EntryLinesQuery {
  let scoped = query.eq('company_id', companyId).eq('fiscal_period_id', fiscalPeriodId)
    .in('status', ['posted', 'reversed'])
  if (scope.excludedEntryIds.length > 0) scoped = scoped.not('id', 'in', `(${scope.excludedEntryIds.join(',')})`)
  return scope.openingEntryId ? scoped.neq('id', scope.openingEntryId) : scoped
}

/**
 * Net debit per account and voucher. A storno is grouped with the entry it
 * reverses, so a reversed borrowing is neither a borrowing nor an
 * amortisation. In the order of the verifikat's dates, a group on the day of
 * the entry that was reversed. With `isBank`, the payments out of the bank come
 * first on a day: voucher numbers of different series tell no order.
 */
export async function fetchVoucherMovements(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  scope: CashFlowEntryScope,
  isBank: (account: string) => boolean = () => false,
): Promise<VoucherMovements[]> {
  type Line = {
    account_number: string
    debit_amount: number
    credit_amount: number
    entry?: { id: string; reverses_id: string | null; entry_date: string }
  }
  const lines = await fetchEntryLines<Line>({
    supabase,
    entryColumns: 'id, reverses_id, entry_date',
    lineColumns: 'account_number, debit_amount, credit_amount',
    attachEntriesAs: 'entry',
    filterEntries: (query) => scopeCashFlowEntries(query, companyId, fiscalPeriodId, scope),
  })
  const groups = new Map<string, Map<string, number>>()
  const bookedOn = new Map<string, string>()
  for (const line of lines) {
    const key = line.entry?.reverses_id ?? line.entry?.id ?? ''
    const group = groups.get(key) ?? new Map<string, number>()
    if (!bookedOn.has(key) || line.entry?.id === key) bookedOn.set(key, line.entry?.entry_date ?? '')
    const net = (group.get(line.account_number) ?? 0)
      + (Number(line.debit_amount) || 0) - (Number(line.credit_amount) || 0)
    group.set(line.account_number, net)
    groups.set(key, group)
  }
  const paysOut = (group: VoucherMovements) => [...group].some(([account, netDebit]) => netDebit < 0 && isBank(account))
  return [...groups]
    .sort(([a, one], [b, other]) =>
      (bookedOn.get(a) ?? '').localeCompare(bookedOn.get(b) ?? '') || Number(paysOut(other)) - Number(paysOut(one)))
    .map(([, group]) => group)
}

/** A line of a verifikat as the trial balance sums it. */
export interface CashFlowEntryLine {
  account_number: string
  debit_amount: number
  credit_amount: number
}

/**
 * The verifikat the transition to K3 booked in the year, among the entries
 * `scope` reads: the ones on the transition date that `booked` recognises
 * (the transition's own recogniser, lib/reports/cash-flow-k3-transition.ts),
 * and every storno of them, whatever day it carries (a storno is never
 * reversed in its turn, engine.ts). Their ids and lines; none when the
 * transition booked nothing in the year. Read only when the transition date
 * falls in the year.
 */
export async function fetchK3TransitionVouchers(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  scope: CashFlowEntryScope,
  transitionDate: string,
  booked: (entry: CashFlowK3TransitionEntry) => boolean,
): Promise<{ entryIds: string[]; lines: CashFlowEntryLine[] }> {
  type Line = CashFlowEntryLine & { journal_entry_id: string; entry?: CashFlowK3TransitionEntry }
  const lineColumns = 'journal_entry_id, account_number, debit_amount, credit_amount'
  const onTheDay = await fetchEntryLines<Line>({
    supabase,
    entryColumns: 'id, entry_date, source_type, description',
    lineColumns,
    attachEntriesAs: 'entry',
    filterEntries: (query) =>
      scopeCashFlowEntries(query, companyId, fiscalPeriodId, scope).eq('entry_date', transitionDate),
  })
  const transitionLines = onTheDay.filter((line) => line.entry !== undefined && booked(line.entry))
  const bookedIds = [...new Set(transitionLines.map((line) => line.journal_entry_id))]
  if (bookedIds.length === 0) return { entryIds: [], lines: [] }
  const stornos = await fetchEntryLines<Line>({
    supabase,
    lineColumns,
    attachEntriesAs: null,
    filterEntries: (query) => scopeCashFlowEntries(query, companyId, fiscalPeriodId, scope).in('reverses_id', bookedIds),
  })
  return {
    entryIds: [...bookedIds, ...new Set(stornos.map((line) => line.journal_entry_id))],
    lines: [...transitionLines, ...stornos],
  }
}
