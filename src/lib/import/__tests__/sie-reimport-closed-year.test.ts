/**
 * crm#1727: Accounted's SIE export writes #RES 0 of a closed year before the
 * resultatavslut, and keeps that voucher in #VER. Re-importing such a file
 * must book nothing extra. When vouchers are skipped, the migration
 * adjustment compares #RES with the imported movements: without taking the
 * imported resultatavslut out first, every result account's delta was the
 * whole year's result, booked a second time.
 */
import { describe, expect, it } from 'vitest'
import { generateSIEExport } from '@/lib/reports/sie-export'
import { parseSIEFile } from '@/lib/import/sie-parser'
import {
  buildSIEMigrationAdjustmentEntry,
  movementsBeforeResultClosing,
  prepareSIEVouchers,
  resultClosingMovementsOf,
  sourceVouchersOf,
} from '@/lib/import/sie-import'
import type { SIEPreparedEntry } from '@/lib/import/sie-job-contract'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'

const COMPANY = 'company-1'
const entry = (id: string, period: string, date: string, extra: Record<string, unknown> = {}) => ({
  id, company_id: COMPANY, fiscal_period_id: period, entry_date: date, description: id,
  voucher_series: 'A', voucher_number: Number(id.replace(/\D/g, '')) || 1, status: 'posted',
  source_type: 'manual', reverses_id: null, correction_of_id: null, ...extra,
})
const line = (id: string, entryId: string, account: string, debit: number, credit: number) => ({
  id, journal_entry_id: entryId, account_number: account, debit_amount: debit, credit_amount: credit,
  line_description: null, dimensions: {},
})

/**
 * 2024: two sales (A1, A2), depreciation booked as a year_end entry (A3) and
 * the resultatavslut (A4), which zeroes 3001 and 7832 into 2099.
 *
 * 'through-8999' is the year as a previous system closes it (crm#1869): A4
 * books the result as Dr 8999 / Cr 2099 and zeroes no account.
 *
 * 'with-class-9' is a year whose class 9 is not zero (A5), closed by a system
 * that counts it in the result: A4 zeroes 9010 with 3001 and 7832.
 */
async function closedYearExport(closing: 'zeroing' | 'through-8999' | 'with-class-9' = 'zeroing'): Promise<string> {
  const through8999 = closing === 'through-8999'
  const withClass9 = closing === 'with-class-9'
  const elsewhere = closing !== 'zeroing'
  const db = createLedgerFakeDb({
    companyId: COMPANY,
    tables: {
      fiscal_periods: [
        {
          id: 'p-2024', company_id: COMPANY, period_start: '2024-01-01', period_end: '2024-12-31', opening_balance_entry_id: null,
          closing_entry_id: elsewhere ? null : 'e4', is_closed: true, closed_externally: elsewhere,
        },
      ],
      journal_entries: [
        entry('e1', 'p-2024', '2024-03-01'),
        entry('e2', 'p-2024', '2024-06-01'),
        entry('e3', 'p-2024', '2024-12-31', { source_type: 'year_end' }),
        entry('e4', 'p-2024', '2024-12-31', { source_type: elsewhere ? 'import' : 'year_end' }),
        ...(withClass9 ? [entry('e5', 'p-2024', '2024-07-01')] : []),
      ],
      journal_entry_lines: [
        line('l1', 'e1', '1930', 500, 0),
        line('l2', 'e1', '3001', 0, 500),
        line('l3', 'e2', '1930', 300, 0),
        line('l4', 'e2', '3001', 0, 300),
        line('l5', 'e3', '7832', 100, 0),
        line('l6', 'e3', '1229', 0, 100),
        ...(through8999
          ? [line('l7', 'e4', '8999', 700, 0)]
          : withClass9
            ? [line('l7', 'e4', '3001', 800, 0), line('l8', 'e4', '7832', 150, 0), line('l10', 'e4', '9010', 0, 250),
                line('l11', 'e5', '9010', 250, 0), line('l12', 'e5', '7832', 0, 250)]
            : [line('l7', 'e4', '3001', 800, 0), line('l8', 'e4', '7832', 0, 100)]),
        line('l9', 'e4', '2099', 0, 700),
      ],
    },
  })
  return generateSIEExport(db.supabase as never, COMPANY, {
    fiscal_period_id: 'p-2024',
    company_name: 'Test AB',
    org_number: '556677-8899',
    program_name: 'Accounted',
  })
}

function netOf(entries: ReadonlyArray<Pick<SIEPreparedEntry, 'lines'>>): Map<string, number> {
  const net = new Map<string, number>()
  for (const e of entries) for (const l of e.lines) {
    net.set(l.account_number, Math.round(((net.get(l.account_number) ?? 0) + l.debit_amount - l.credit_amount) * 100) / 100)
  }
  return net
}

/** Re-import the file with the sale A2 skipped, the way a skipped voucher triggers the adjustment. */
function reimportSkippingA2(content: string, withGuard: boolean) {
  const parsed = parseSIEFile(content)
  const accounts = new Set(parsed.vouchers.flatMap((v) => v.lines.map((l) => l.account)))
  for (const b of [...parsed.closingBalances, ...parsed.resultBalances]) accounts.add(b.account)
  const accountMap = new Map([...accounts].map((a) => [a, a]))
  const { preparedEntries } = prepareSIEVouchers(parsed, accountMap, 'A', 'import-1', {
    startOrdinal: 0,
    accountIds: new Map([...accounts].map((a) => [a, `acc-${a}`])),
  })
  const booked = preparedEntries.filter((e) => !(e.sourceSeries === 'A' && e.sourceNumber === 2))
  expect(booked).toHaveLength(preparedEntries.length - 1)
  const closing = withGuard
    ? resultClosingMovementsOf(booked, parsed.stats.fiscalYearEnd, '2099')
    : new Map<string, number>()
  const adjustment = buildSIEMigrationAdjustmentEntry(
    'fp-1', parsed, accountMap, netOf(booked),
    [{ voucherId: 'A 2', date: '2024-06-01', reason: 'unmapped' }], 1, closing,
  )
  const lines = new Map(
    (adjustment.input?.lines ?? []).map((l) => [l.account_number, Math.round((l.debit_amount - l.credit_amount) * 100) / 100]),
  )
  return { parsed, closing, lines }
}

describe('re-importing a closed year exported by Accounted (crm#1727)', () => {
  it('the export carries #RES 0 before the resultatavslut and the resultatavslut in #VER', async () => {
    const content = await closedYearExport()
    const records = content.split('\r\n')
    expect(records).toContain('#RES 0 3001 -800.00')
    expect(records).toContain('#RES 0 7832 100.00')
    expect(records).toContain('#UB 0 2099 -700.00')
    expect(records.some((r) => r.startsWith('#VER ') && r.endsWith('"e4"'))).toBe(true)
  })

  it('finds the resultatavslut among the booked vouchers, and not the depreciation on the same day', async () => {
    const { closing } = reimportSkippingA2(await closedYearExport(), true)
    expect(Object.fromEntries(closing)).toEqual({ '3001': 800, '7832': -100, '2099': -700 })
  })

  it('books only the skipped voucher in the migration adjustment, never the year again', async () => {
    const { lines } = reimportSkippingA2(await closedYearExport(), true)
    // A2 was 1930 300 / 3001 -300: that, and nothing on 7832 or 2099.
    expect(Object.fromEntries(lines)).toEqual({ '1930': 300, '3001': -300 })
  })

  it('without the guard the adjustment would book the result accounts again', async () => {
    const { lines } = reimportSkippingA2(await closedYearExport(), false)
    expect(lines.get('3001')).toBe(-1100)
    expect(lines.get('7832')).toBe(100)
  })

  it('keeps the old comparison for a file whose #RES was written after the closing', async () => {
    // The export before crm#1727, and any program that writes #RES that way.
    const postClosing = (await closedYearExport())
      .replace('#RES 0 3001 -800.00', '#RES 0 3001 0.00')
      .replace('#RES 0 7832 100.00', '#RES 0 7832 0.00')
    const { closing, lines } = reimportSkippingA2(postClosing, true)
    expect(closing.size).toBeGreaterThan(0)
    expect(Object.fromEntries(lines)).toEqual({ '1930': 300, '3001': -300 })
  })
})

// crm#1869: the export used to take the Dr 8999 / Cr 2099 booking out of
// #RES and write 8999 as 0.00. The importer reads a closing through 8999 as
// already in #RES, so the two disagreed by the whole result on 8999.
describe('re-importing a year closed through 8999, exported by Accounted (crm#1869)', () => {
  it('the export carries the booked result on 8999 in #RES 0, next to the result accounts as they stand', async () => {
    const records = (await closedYearExport('through-8999')).split('\r\n')
    expect(records).toContain('#RES 0 3001 -800.00')
    expect(records).toContain('#RES 0 7832 100.00')
    expect(records).toContain('#RES 0 8999 700.00')
    expect(records).toContain('#UB 0 2099 -700.00')
  })

  it('books only the skipped voucher in the migration adjustment, nothing on 8999', async () => {
    const { closing, lines } = reimportSkippingA2(await closedYearExport('through-8999'), true)
    expect(Object.fromEntries(closing)).toEqual({ '8999': 700, '2099': -700 })
    expect(Object.fromEntries(lines)).toEqual({ '1930': 300, '3001': -300 })
  })
})

describe('re-importing a year whose class 9 was closed with the result, exported by Accounted', () => {
  it('the export carries #RES 0 before that closing, on class 9 as on the result accounts', async () => {
    const records = (await closedYearExport('with-class-9')).split('\r\n')
    expect(records.filter((record) => record.startsWith('#RES 0')))
      .toEqual(['#RES 0 3001 -800.00', '#RES 0 7832 -150.00', '#RES 0 9010 250.00'])
    expect(records).toContain('#UB 0 2099 -700.00')
  })

  it('books only the skipped voucher in the migration adjustment, nothing on class 9', async () => {
    const { closing, lines } = reimportSkippingA2(await closedYearExport('with-class-9'), true)
    expect(Object.fromEntries(closing)).toEqual({ '3001': 800, '7832': 150, '9010': -250, '2099': -700 })
    expect(Object.fromEntries(lines)).toEqual({ '1930': 300, '3001': -300 })
  })
})

describe('the omföringsverifikation, whatever shape the closing has', () => {
  type Rows = Array<[account: string, amount: number]>
  const SALE: Rows = [['1930', 4000], ['3001', -4000]]
  const PURCHASE: Rows = [['4010', 1000], ['1930', -1000]]
  const ROUNDED: Rows = [['4010', 99], ['1930', -99.5]]
  /** 0099 has no target account, so this one is left out whole. */
  const LEFT_OUT: Rows = [['5010', 80], ['1930', -80], ['0099', 1], ['0099', -1]]
  /** A year with 250 on class 9, closed with the result. */
  const WITH_CLASS_9: Rows[] = [SALE, PURCHASE, [['9010', 250], ['4010', -250]], LEFT_OUT,
    [['3001', 4000], ['4010', -750], ['5010', -80], ['9010', -250], ['2099', -2920]]]

  /** `verifikat` are the file's, `ub` and `res` what it states: net per account of what the import books to make up for the ones it leaves out. */
  function adjustmentFor(verifikat: Rows[], ub: Rows, res: Rows, resultAccount = '2099') {
    const parsed = parseSIEFile(['#FLAGGA 0', '#SIETYP 4', '#RAR 0 20240101 20241231',
      ...ub.map(([account, amount]) => `#UB 0 ${account} ${amount}`), ...res.map(([account, amount]) => `#RES 0 ${account} ${amount}`),
      ...verifikat.flatMap((rows, i) => [`#VER A ${i + 1} 20241231 "V"`, '{', ...rows.map(([account, amount]) => `#TRANS ${account} {} ${amount}`), '}']),
    ].join('\n'))
    const accounts = [...verifikat.flat(), ...ub, ...res].map(([account]) => account).filter((account) => account !== '0099')
    const accountMap = new Map(accounts.map((account) => [account, account]))
    const { preparedEntries, skippedDetails } = prepareSIEVouchers(parsed, accountMap, 'A', 'import-1', { startOrdinal: 0, accountIds: accountMap })
    expect(skippedDetails.length).toBeGreaterThan(0)
    const { input } = buildSIEMigrationAdjustmentEntry('fp-1', parsed, accountMap, netOf(preparedEntries), skippedDetails, 1,
      resultClosingMovementsOf(preparedEntries, '2024-12-31', resultAccount), undefined, sourceVouchersOf(parsed.vouchers, skippedDetails, accountMap))
    return Object.fromEntries([...netOf([{ lines: (input?.lines ?? []) as SIEPreparedEntry['lines'] }])].filter(([, amount]) => amount !== 0))
  }

  it.each<[string, Rows[], Rows, Rows, Record<string, number>, string?]>([
    ['class 9 closed with it, #RES from before the closing', WITH_CLASS_9,
      [['1930', 2920], ['2099', -2920]], [['3001', -4000], ['4010', 750], ['5010', 80], ['9010', 250]], { 1930: -80, 5010: 80 }],
    ['class 9 closed with it in a year whose other accounts come to zero, so nothing is off balance',
      [SALE, [['4010', 4000], ['1930', -4000]], [['9010', 250], ['1930', -250]], [['0099', 50], ['0099', -50]],
        [['3001', 4000], ['4010', -4000], ['9010', -250], ['2099', 250]]],
      [['1930', -250], ['2099', 250]], [['3001', -4000], ['4010', 4000], ['9010', 250]], {}],
    ['closed on 2098 beside a customer\'s payment that the file lacks, which its #UB tell of',
      [SALE, PURCHASE, LEFT_OUT, [['3001', 4000], ['4010', -1000], ['5010', -80], ['2098', -2920]]],
      [['1930', 3420], ['1510', -500], ['2098', -2920]], [['3001', -4000], ['4010', 1000], ['5010', 80]], { 1510: -500, 1930: 420, 5010: 80 }],
    ['not closed, in a file without #RES', [SALE, PURCHASE, LEFT_OUT],
      [['1930', 2920]], [], { 1930: -80, 5010: 80 }],
    ['another verifikat of the closing\'s shape beside it',
      [SALE, PURCHASE, LEFT_OUT, [['4010', 100], ['2099', -100]], [['3001', 4000], ['4010', -1100], ['5010', -80], ['2099', -2820]]],
      [['1930', 2920], ['2099', -2920]], [['3001', -4000], ['4010', 1100], ['5010', 80]], { 1930: -80, 5010: 80 }],
    ['closed on 2019 in an enskild firma, whose own closing account is 2010',
      [SALE, PURCHASE, LEFT_OUT, [['3001', 4000], ['4010', -1000], ['5010', -80], ['2019', -2920]]],
      [['1930', 2920], ['2019', -2920]], [['3001', -4000], ['4010', 1000], ['5010', 80]], { 1930: -80, 5010: 80 }, '2010'],
    ['not closed, but with a verifikat on the last day that #RES is the opposite of',
      [[['1930', 200], ['3001', -200]], [['3001', 100], ['2999', -10], ['2099', -90]], [['0099', 50], ['0099', -50]]],
      [['1930', 200], ['2999', -10], ['2099', -90]], [['3001', -100]], {}],
  ])('never books the year\'s result again: %s', (_what, verifikat, ub, res, booked, resultAccount) => {
    expect(adjustmentFor(verifikat, ub, res, resultAccount)).toEqual(booked)
  })

  it('counts what the left-out verifikat hold on the accounts they are booked on, nothing for one without a target, and what every verifikat is off by', () => {
    const rows = (amounts: Record<string, number>) => Object.entries(amounts).map(([account, amount]) => ({ account, amount }))
    const left = [rows({ 1930: 90, 3010: -80, '0099': -10 }), rows({ 1930: 20, 3011: -25 })]
    const targets = new Map([['1930', '1930'], ['3010', '3001'], ['3011', '3001']])
    const { leftOut, offBalance } = sourceVouchersOf(
      [...left, rows({ 1930: 10.5, 3010: -10 })].map((lines) => ({ lines })), left.map((sourceLines) => ({ sourceLines })), targets)
    expect(Object.fromEntries(leftOut)).toEqual({ 1930: 110, 3001: -105 })
    expect(offBalance).toBe(5.5)
  })

  // The file's balances know more than its verifikat do, so they still decide while they are from the same moment.
  it.each<[string, Rows[], Rows, Rows, Record<string, number>]>([
    ['the row a left-out verifikat lacks', [SALE, [['1930', -1000], ['4010', 400]]],
      [['1930', 3000]], [['3001', -4000], ['4010', 400], ['5010', 600]], { 1930: -1000, 4010: 400, 5010: 600 }],
    ['the same beside a verifikat that is unbalanced in the source too', [SALE, [['1930', -1000], ['4010', 400]], [['1930', -700], ['4010', 200]]],
      [['1930', 2300]], [['3001', -4000], ['4010', 600], ['5010', 600]], { 1930: -1700, 4010: 600, 5010: 600, 3740: 500 }],
    ['a sale the file lacks, beside a verifikat that is unbalanced in the source too', [SALE, [['1930', -1000], ['4010', 400]]],
      [['1930', 3500]], [['3001', -4500], ['4010', 400]], { 1930: -500, 3001: -500, 4010: 400, 3740: 600 }],
    ['a month the file lacks, with class 9 in it', [SALE, PURCHASE, [['0099', 50], ['0099', -50]]],
      [['1930', 4400]], [['3001', -6000], ['4010', 1350], ['9010', 250]], { 1930: 1400, 3001: -2000, 4010: 350, 3740: 250 }],
    ['a verifikat the file lacks, that is unbalanced in the source', [SALE, PURCHASE, [['0099', 50], ['0099', -50]]],
      [['1930', 2600]], [['3001', -4000], ['4010', 1700]], { 1930: -400, 4010: 700, 3740: -300 }],
    ['a move between costs the file lacks, beside three verifikat the import rounded', [SALE, ROUNDED, ROUNDED, ROUNDED, LEFT_OUT],
      [['1930', 3621.5]], [['3001', -4000], ['4010', 247], ['5010', 80], ['6110', 50]], { 1930: -80, 4010: -50, 5010: 80, 6110: 50 }],
    ['the same, where the source\'s own balances are off by öre', [SALE, LEFT_OUT],
      [['1930', 3920]], [['3001', -3999.89], ['4010', -50], ['5010', 80], ['6110', 50]],
      { 1930: -80, 3001: 0.11, 4010: -50, 5010: 80, 6110: 50, 3740: -0.11 }],
  ])('goes by the file\'s balances for %s', (_what, verifikat, ub, res, booked) => {
    expect(adjustmentFor(verifikat, ub, res)).toEqual(booked)
  })
})

describe('movementsBeforeResultClosing', () => {
  it('leaves the movements alone when a closing through 8999 is already in #RES', () => {
    // Fortnox and Visma book 8999 against 2099: #RES 8999 equals its #TRANS.
    const imported = new Map([['8999', 700], ['2099', -700]])
    const result = movementsBeforeResultClosing(new Map([['8999', 700]]), imported, new Map([['8999', 700], ['2099', -700]]))
    expect(result).toBe(imported)
  })

  it('leaves the movements alone without a resultatavslut', () => {
    const imported = new Map([['3001', -800]])
    expect(movementsBeforeResultClosing(new Map([['3001', -800]]), imported, new Map())).toBe(imported)
  })
})
