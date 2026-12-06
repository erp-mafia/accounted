import { describe, expect, it } from 'vitest'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { sieAccountsCarryingAmounts, sieAccountsOfferedForMapping } from '../sie-amounts-without-target'
import { SIEDatasetTally } from '../sie-dataset'
import { generateImportPreview } from '../sie-import'
import { mergeParsedSIEFiles } from '../sie-merge'
import { parseSIEFile } from '../sie-parser'
import { suggestSIEMappings } from '../sie-preview-mappings'
import { buildTheaterModel, theaterModelFromTally } from '../theater-model'
import type { ParsedSIEFile } from '../types'

/**
 * The provider migration's whole-dataset view built one year's parse at a
 * time (#4545) must be the view the merged parse of every year gives: the
 * accounts, the theater, the mapping decision, the preview and the accounts
 * offered for mapping, each compared whole.
 */

type Lines = Array<[account: string, amount: number, objects?: string]>

function ver(series: string, num: number, date: string, text: string, lines: Lines, struck: Lines = []): string {
  return [
    `#VER ${series} ${num} ${date} "${text}"`,
    '{',
    ...struck.map(([account, amount]) => `#BTRANS ${account} {} ${amount}`),
    ...struck.map(([account, amount]) => `#RTRANS ${account} {} ${amount}`),
    ...lines.map(([account, amount, objects]) => `#TRANS ${account} {${objects ?? ''}} ${amount}`),
    '}',
  ].join('\n')
}

function year(y: number, opts: { names?: Record<string, string>; head?: string[]; vers: string[] }): string {
  const names: Record<string, string> = {
    '0099': 'Systemkonto', '1510': 'Kundfordringar', '1930': 'Företagskonto', '2081': 'Aktiekapital',
    '2440': 'Leverantörsskulder', '2614': 'Utgående moms omvänd', '2645': 'Beräknad ingående moms',
    '2641': 'Ingående moms', '3001': 'Försäljning', '4535': 'Inköp tjänster EU', '4599': 'Motkonto',
    '5420': 'Programvaror', '6540': 'IT-tjänster', '9999': 'Fortnox OBS', '4010': 'Material',
    ...opts.names,
  }
  return [
    '#FLAGGA 0', '#PROGRAM "Fortnox" 3.0', '#SIETYP 4', '#FNAMN "Exempel AB"', '#ORGNR 5566778899',
    `#RAR 0 ${y}0101 ${y}1231`, `#RAR -1 ${y - 1}0101 ${y - 1}1231`,
    '#DIM 6 "Projekt"', '#OBJEKT 6 "P1" "Projekt 1"',
    ...Object.entries(names).map(([n, name]) => `#KONTO ${n} "${name}"`),
    ...(opts.head ?? []),
    ...opts.vers,
  ].join('\n')
}

const rcPair = (date: string, n: number): string =>
  ver('A', n, date, 'Adobe Systems', [['1930', -1000], ['5420', 1000], ['4535', 1000], ['4599', -1000], ['2645', 250], ['2614', -250]])
const rcOwn = (date: string, n: number): string =>
  ver('A', n, date, 'Adobe Systems', [['1930', -400], ['5420', 400], ['2645', 100], ['2614', -100]])

/** Three years with what each consumer reads: pairs, own basis, rättelser, objects, 0099, class 9, series. */
function explicitIbYears(): string[] {
  return [
    year(2024, {
      head: ['#IB 0 1930 5000.00', '#IB 0 2081 -5000.00', '#UB -1 1930 5000.00', '#RES 0 3001 -1200.00'],
      vers: [
        ver('A', 1, '20240115', 'Telia Sverige AB', [['6540', 500, '6 "P1"'], ['2641', 125], ['2440', -625]]),
        rcPair('20240210', 2),
        ver('B', 1, '20240301', 'Kund AB faktura 1', [['1510', 1200], ['3001', -1200]]),
        ver('A', 3, '20240305', 'Fortnox systempost', [['0099', 100], ['0099', -100]]),
        ver('A', 4, '20240401', 'Rättelse', [['4010', 300], ['1930', -300]], [['6540', 300], ['1930', -300]]),
      ],
    }),
    year(2025, {
      names: { '4010': 'Material och varor', '1930': 'Bankkonto' },
      head: ['#IB 0 1930 4700.00', '#IB 0 2081 -5000.00', '#UB -1 1930 4700.00', '#IB -1 1930 5000.00'],
      vers: [
        ver('A', 1, '20250110', 'Telia Sverige AB', [['6540', 500], ['2641', 125], ['2440', -625]]),
        rcOwn('20250501', 2),
        ver('C', 1, '20250601', 'Kund AB faktura 2', [['1510', 800], ['3001', -800]]),
        ver(' ', 2, '20250602', 'Utan serie', [['4010', 50], ['1930', -50]]),
      ],
    }),
    year(2026, {
      head: ['#IB 0 1930 4650.00', '#IB 0 2081 -5000.00', '#UB -1 1930 4650.00'],
      vers: [
        rcPair('20260115', 1),
        ver('A', 2, '20260116', 'Okänd post', [['9999', 75], ['1930', -75]]),
        ver('A', 3, '20260120', 'Telia Sverige AB', [['6540', 500], ['2641', 125], ['2440', -625]]),
      ],
    }),
  ]
}

/** No #IB 0 in any year: the opening balance comes from an IB voucher, or from #UB -1. */
function implicitIbYears(withIbVoucher: boolean): string[] {
  return [
    year(2025, {
      head: ['#UB 0 1930 3000.00', '#UB 0 2081 -3000.00'],
      vers: [
        ver('A', 1, '20250101', 'Ingående balans', [['1930', 2000], ['2081', -2000]]),
        ver('A', 2, '20250303', 'Telia Sverige AB', [['6540', 500], ['1930', -500]]),
      ],
    }),
    year(2026, {
      head: ['#UB -1 1930 3000.00', '#UB -1 2081 -3000.00'],
      vers: [
        ...(withIbVoucher ? [ver('A', 1, '20260101', 'Ingående balans', [['1930', 3000], ['2081', -3000]])] : []),
        ver('A', 2, '20260205', 'Telia Sverige AB', [['6540', 500], ['1930', -500]]),
      ],
    }),
  ]
}

function bothWays(texts: string[]) {
  const parses = texts.map(parseSIEFile)
  const full = mergeParsedSIEFiles(parses)
  const dataset = new SIEDatasetTally()
  for (const text of texts) dataset.add(parseSIEFile(text))
  return { parses, full, dataset, merged: dataset.merged() }
}

function decide(view: ParsedSIEFile, offered: ParsedSIEFile['accounts'], usage?: SIEDatasetTally['usage']) {
  const stored = [{ source_account: '4010', target_account: '4010', source_name: 'Material', target_name: 'Material' }]
  return suggestSIEMappings(view, BAS_REFERENCE, stored as never, offered, usage)
}

describe.each([
  ['explicit #IB 0 in every year', explicitIbYears()],
  ['no #IB 0, an IB voucher on the newest year\'s first day', implicitIbYears(true)],
  ['no #IB 0 and no IB voucher: derived from #UB -1', implicitIbYears(false)],
  ['one year', [explicitIbYears()[2]]],
])('SIEDatasetTally: %s', (_, texts) => {
  it('gives the merged parse without its vouchers', () => {
    const { full, merged } = bothWays(texts)
    const { vouchers: _fullVouchers, ...fullRest } = full
    const { vouchers, ...rest } = merged
    expect(rest).toEqual(fullRest)
    // Only the opening-balance candidates stay.
    expect(vouchers.every((v) => /ingående balans/i.test(v.description))).toBe(true)
  })

  it('offers the accounts, decides the mappings and builds the preview and theater as the merged parse does', () => {
    const { parses, full, dataset, merged } = bothWays(texts)
    const carrying = new Set(parses.flatMap((p) =>
      [...sieAccountsCarryingAmounts(p, { importTransactions: true, importOpeningBalances: true }).keys()]))
    const offered = sieAccountsOfferedForMapping(full.accounts, carrying)
    expect(sieAccountsOfferedForMapping(merged.accounts, dataset.carrying)).toEqual(offered)

    const expected = decide(full, offered)
    const actual = decide(merged, offered, dataset.usage)
    expect(actual).toEqual(expected)

    expect(generateImportPreview(merged, actual.mappings, dataset.voucherSeries))
      .toEqual(generateImportPreview(full, expected.mappings))
    expect(theaterModelFromTally(merged, dataset.theater)).toEqual(buildTheaterModel(full))
  })
})

describe('SIEDatasetTally fixture', () => {
  it('exercises what each reader takes from the vouchers', () => {
    const { full, dataset } = bothWays(explicitIbYears())
    const { mappings } = decide(full, full.accounts)
    // A reverse-charge pair beside 5420 in one year and its own basis in another.
    expect(mappings.find((m) => m.sourceAccount === '5420')?.rcBasisPair).toBeTruthy()
    // A class 9 account with amounts goes to 2999.
    expect(mappings.find((m) => m.sourceAccount === '9999')?.targetAccount).toBe('2999')
    // 0099 nets to zero, so it is not offered.
    expect(sieAccountsOfferedForMapping(full.accounts, dataset.carrying).some((a) => a.number === '0099')).toBe(false)
    // A counterparty counted across years, and three series.
    expect(buildTheaterModel(full).counterparties.map((c) => c.weight)).toContain(3)
    expect([...dataset.voucherSeries].sort()).toEqual(['A', 'B', 'C'])
    expect(generateImportPreview(full, mappings).openingBalanceTotal).toBeGreaterThan(0)
  })

  it('reads the IB voucher on the newest first day, and #UB -1 without one', () => {
    expect(generateImportPreview(bothWays(implicitIbYears(true)).merged, []).openingBalanceTotal).toBe(0)
    const derived = bothWays(implicitIbYears(false))
    expect(generateImportPreview(derived.merged, [], derived.dataset.voucherSeries).openingBalanceTotal).toBe(3000)
  })
})
