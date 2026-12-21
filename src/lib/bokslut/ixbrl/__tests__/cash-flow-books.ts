/**
 * Books for the kassaflödesanalys: verifikat in, a year of the chapter 7
 * statement out, built as the report builds it (kassaflodesanalys.ts reads the
 * verifikat only when a line or a part of one needs them). Amounts invented.
 */
import type { TrialBalanceRow } from '@/types'
import { roundOre } from '@/lib/money'
import { k3BrPostForAccount } from '@/lib/bokslut/arsredovisning/k3-presentation'
import type { KassaflodesanalysStatement, KassaflodesanalysYear } from '@/lib/reports/kassaflodesanalys-layout'
import {
  buildKassaflodesanalysYear,
  likvidaMedelDefinition,
  needsDetailVouchers,
  needsVoucherEvidence,
} from '@/lib/reports/kassaflodesanalys-statement'

/** Account and net amount, debit positive. */
export type Verifikat = ReadonlyArray<readonly [account: string, netDebit: number]>

export interface BookedYear {
  start: string
  end: string
  opening?: Verifikat
  entries: readonly Verifikat[]
}

const sumOre = (amounts: readonly number[]) => roundOre(amounts.reduce((sum, amount) => sum + amount, 0)) || 0

function trialBalance({ opening = [], entries }: BookedYear): TrialBalanceRow[] {
  for (const verifikat of [opening, ...entries]) {
    if (sumOre(verifikat.map(([, amount]) => amount)) !== 0) throw new Error(`does not balance: ${JSON.stringify(verifikat)}`)
  }
  const accounts = [...new Set([opening, ...entries].flat().map(([account]) => account))].sort()
  return accounts.map((account) => {
    const on = (lines: Verifikat) => lines.filter(([of]) => of === account).map(([, amount]) => amount)
    const ib = sumOre(on(opening))
    const moved = on(entries.flat())
    const debit = sumOre(moved.filter((amount) => amount > 0))
    const credit = -sumOre(moved.filter((amount) => amount < 0)) || 0
    const ub = sumOre([ib, debit, -credit])
    return {
      account_number: account,
      account_name: account,
      account_class: Number(account[0]),
      opening_debit: Math.max(ib, 0),
      opening_credit: Math.max(-ib, 0),
      period_debit: debit,
      period_credit: credit,
      closing_debit: Math.max(ub, 0),
      closing_credit: Math.max(-ub, 0),
    }
  })
}

const vouchersOf = (entries: readonly Verifikat[]) =>
  entries.map((entry) => {
    const voucher = new Map<string, number>()
    for (const [account, amount] of entry) voucher.set(account, (voucher.get(account) ?? 0) + amount)
    return voucher
  })

/** The year's statement; `withDetails` false is the report under Rapporter. */
export function bookedYear(year: BookedYear, withDetails = true): KassaflodesanalysYear {
  const rows = trialBalance(year)
  const definition = likvidaMedelDefinition(year.start)
  const vouchers = needsVoucherEvidence(rows, definition) ? vouchersOf(year.entries) : null
  return buildKassaflodesanalysYear({
    periodStart: year.start,
    periodEnd: year.end,
    rows,
    tax: { paidIncomeTax: 0, otherTaxLiabilityChange: 0, expenseInOperatingProfit: 0 },
    vouchers,
    definition,
    ...(withDetails
      ? {
          details: {
            postOf: (account: string) => k3BrPostForAccount(account, 'aktiebolag'),
            vouchers: vouchers === null && needsDetailVouchers(rows, definition) ? vouchersOf(year.entries) : null,
          },
        }
      : {}),
  })
}

/**
 * A year whose books have every row of the K3 taxonomy's kassaflödesanalys
 * the books can tell apart: each kind of holding bought and sold (a loan to a
 * koncernföretag made and repaid), shares in a koncernföretag written down on
 * 8070, which BAS names for shares and loans alike.
 */
export const EVERY_ROW_YEAR: BookedYear = {
  start: '2025-01-01',
  end: '2025-12-31',
  opening: [
    ['1010', 100_000], ['1210', 500_000], ['1310', 800_000], ['1320', 400_000], ['1331', 300_000], ['1336', 200_000], ['1350', 150_000],
    ['1460', 60_000], ['1510', 120_000], ['1685', 30_000], ['1810', 50_000], ['1930', 3_000_000],
    ['2350', -600_000], ['2440', -80_000], ['2890', -20_000], ['2091', -5_010_000],
  ],
  entries: [
    // The operating year: customers 45 000.40 higher, suppliers 20 000.70.
    [['1510', 900_000.4], ['3001', -900_000.4]],
    [['1930', 855_000], ['1510', -855_000]],
    [['1685', 12_000.35], ['1930', -12_000.35]],
    [['5010', 300_000.7], ['2440', -300_000.7]],
    [['2440', 280_000], ['1930', -280_000]],
    [['7010', 100_000], ['1930', -95_000.45], ['2890', -4_999.55]],
    [['1460', 15_000], ['1930', -15_000]],
    [['1930', 2_000], ['8310', -2_000]],
    [['8410', 9_000], ['1930', -9_000]],
    // Immateriella and materiella anläggningstillgångar.
    [['1010', 40_000], ['1930', -40_000]],
    [['1930', 25_000], ['1010', -25_000]],
    [['1210', 220_000], ['1930', -220_000]],
    [['1930', 70_000], ['1210', -60_000], ['3973', -10_000]],
    // Each kind of holding.
    [['1310', 250_000.25], ['1930', -250_000.25]],
    [['1930', 130_000], ['1310', -100_000], ['8020', -30_000]],
    [['8070', 10_000], ['1318', -10_000]],
    [['1331', 90_000.4], ['1930', -90_000.4]],
    [['1930', 45_000], ['8121', 5_000], ['1331', -50_000]],
    [['1336', 40_000.4], ['1930', -40_000.4]],
    [['1930', 20_000], ['1336', -20_000]],
    [['1320', 75_000], ['1930', -75_000]],
    [['1930', 25_000], ['1320', -25_000]],
    [['1350', 60_000.3], ['1930', -60_000.3]],
    [['1930', 33_000], ['1350', -30_000], ['8221', -3_000]],
    [['1810', 10_000], ['1930', -10_000]],
    // Finansiering.
    [['1930', 300_000], ['2350', -300_000]],
    [['2350', 120_000], ['1930', -120_000]],
    [['1930', 50_000], ['2081', -50_000]],
    [['1930', 35_000], ['2093', -35_000]],
    [['2091', 80_000], ['2898', -80_000]],
    [['2898', 80_000], ['1930', -80_000]],
  ],
}

/** The year before: kundfordringar, leverantörsskulder and one purchase of shares in a koncernföretag. */
export const YEAR_BEFORE: BookedYear = {
  start: '2024-01-01',
  end: '2024-12-31',
  opening: [['1930', 3_100_000], ['2091', -3_100_000]],
  entries: [
    [['1510', 120_000], ['3001', -120_000]],
    [['5010', 80_000], ['2440', -80_000]],
    [['1310', 100_000], ['1930', -100_000]],
  ],
}

export function everyRowStatement(): KassaflodesanalysStatement {
  return { method: 'indirect', current: bookedYear(EVERY_ROW_YEAR), previous: bookedYear(YEAR_BEFORE), previous_status: 'included' }
}
