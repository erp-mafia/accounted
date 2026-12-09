/**
 * A salary run's net pay that a bank row has already booked.
 *
 * The salary verifikat credits the run's net pay to the bank account on the
 * payment date (salary-entries.ts, buildSalaryLines). The bank row that pays
 * it out is meant to be linked to that verifikat, never booked on its own.
 * The opposite order is guarded: a run booked first is found by the categorize
 * door (detectLedgerDuplicateVoucher) and offered as a link
 * (lib/transactions/salary-run-payouts.ts). This is the same rule asked from
 * the run's side: when the payout row was booked first, as a personnel cost
 * against the bank (for example "Lön (netto)", 7210 against 1930), booking the
 * run would take the net pay out of the bank a second time.
 *
 * A verifikat counts only when all of it points at the payout: posted, not a
 * salary run's own (several runs may share a month and an amount), not a
 * storno or rättelse, dated
 * within SALARY_PAYOUT_WINDOW_DAYS of the payment date, crediting the run's
 * bank account with exactly the net pay, and debiting personnel costs (BAS
 * 70xx to 76xx) with that same amount. Another payment of the same amount
 * is not a personnel cost, so it never stops a run. A reversed verifikat is
 * no longer posted, so a run whose payout row was reversed books as usual.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchEntryLines, fetchLinesByEntryIds, type EntryLinesQuery } from '@/lib/bookkeeping/entry-lines'
import { isBasPersonnelCostAccount } from '@/lib/bookkeeping/result-account-ranges'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { addDaysIso } from '@/lib/dates/iso'
import { equalOre, isZeroOre, sumOre } from '@/lib/money'
import { SALARY_PAYOUT_WINDOW_DAYS } from '@/lib/transactions/salary-run-payouts'

export const NET_PAY_BOOKED_FROM_BANK = 'SALARY_RUN_NET_PAY_BOOKED_FROM_BANK' as const

const NOT_A_DOUBLE = new Set(['salary_payment', 'storno', 'correction'])

export interface NetPayBookedFromBank {
  journal_entry_id: string
  /** "A60" when the verifikat has a number, else null. */
  voucher: string | null
  entry_date: string
  amount: number
}

export interface NetPayBookedFromBankRefusal {
  ok: false
  code: typeof NET_PAY_BOOKED_FROM_BANK
  details: NetPayBookedFromBank & { bank_account: string }
}

type BankLegRow = {
  journal_entry_id: string
  credit_amount: number | string
  journal_entry: {
    id: string
    entry_date: string
    voucher_series: string | null
    voucher_number: number | null
    source_type: string | null
  }
}

/**
 * The verifikat that already books this run's payout from the bank, or null.
 * `netPayout` is what the run's salary verifikat would credit `bankAccount`.
 */
export async function findNetPayBookedFromBank(
  supabase: SupabaseClient,
  companyId: string,
  run: { payment_date: string },
  bankAccount: string,
  netPayout: number,
): Promise<NetPayBookedFromBank | null> {
  if (!(netPayout > 0) || isZeroOre(netPayout)) return null

  const legs = await fetchEntryLines<BankLegRow>({
    supabase,
    entryColumns: 'id, entry_date, voucher_series, voucher_number, source_type, company_id',
    lineColumns: 'journal_entry_id, credit_amount',
    filterEntries: (q: EntryLinesQuery) =>
      q
        .eq('company_id', companyId)
        .eq('status', 'posted')
        .gte('entry_date', addDaysIso(run.payment_date, -SALARY_PAYOUT_WINDOW_DAYS))
        .lte('entry_date', addDaysIso(run.payment_date, SALARY_PAYOUT_WINDOW_DAYS)),
    filterLines: (q: EntryLinesQuery) => q.eq('account_number', bankAccount).gt('credit_amount', 0),
    attachEntriesAs: 'journal_entry',
  })

  // Per verifikat: its whole credit on the bank account must be the payout.
  const bankCredit = new Map<string, { entry: BankLegRow['journal_entry']; amounts: number[] }>()
  for (const leg of legs) {
    // A salary run's own verifikat (this run's on a resumed booking, or
    // another run of the month) is never this run's double, and a storno or
    // rättelse is a valid second verifikat, as the categorize door's guard
    // reads them. Dropped here, not in the query: a filter on source_type
    // there would drop a NULL one too.
    if (NOT_A_DOUBLE.has(leg.journal_entry.source_type ?? '')) continue
    const slot = bankCredit.get(leg.journal_entry_id) ?? { entry: leg.journal_entry, amounts: [] }
    slot.amounts.push(Number(leg.credit_amount))
    bankCredit.set(leg.journal_entry_id, slot)
  }
  const candidates = [...bankCredit.entries()].filter(([, s]) => equalOre(sumOre(s.amounts), netPayout))
  if (candidates.length === 0) return null

  const lines = await fetchLinesByEntryIds<{ id: string; journal_entry_id: string; account_number: string; debit_amount: number | string }>(
    supabase,
    candidates.map(([id]) => id),
    'journal_entry_id, account_number, debit_amount',
    (q: EntryLinesQuery) => q.gt('debit_amount', 0),
  )
  const personnelDebit = new Map<string, number[]>()
  for (const line of lines) {
    if (!isBasPersonnelCostAccount(line.account_number)) continue
    const amounts = personnelDebit.get(line.journal_entry_id) ?? []
    amounts.push(Number(line.debit_amount))
    personnelDebit.set(line.journal_entry_id, amounts)
  }

  // The closest to the payment date first, then the lowest id: stable.
  const distance = (d: string) => Math.abs(new Date(d).getTime() - new Date(run.payment_date).getTime())
  const hit = candidates
    .filter(([id]) => equalOre(sumOre(personnelDebit.get(id) ?? []), netPayout))
    .sort(([aId, a], [bId, b]) => distance(a.entry.entry_date) - distance(b.entry.entry_date) || aId.localeCompare(bId))[0]
  if (!hit) return null
  const [id, { entry }] = hit
  return {
    journal_entry_id: id,
    voucher: entry.voucher_number ? formatVoucher(entry) : null,
    entry_date: entry.entry_date,
    amount: netPayout,
  }
}
