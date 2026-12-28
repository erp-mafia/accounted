/**
 * When a report asks for the note on the uppskrivningsfond, K2 and K3 alike:
 * ÅRL 5 kap. 1 § puts 5 kap. 11 § on mindre and större företag. "Om
 * storleken eller sammansättningen av uppskrivningsfonden har ändrats under
 * räkenskapsåret". Whole reports over the in-memory ledger.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, bookInReportBooks, reportBooks } from '@/tests/fixtures/report-books'
import type { EquityMovementKind } from '../equity-kinds'
import { buildCanonicalAnnualReport } from '../model'

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-02-01T10:00:00Z') })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

/** The error that asks for the note, per framework. */
const NOTE_CODE = { k2: 'AR-NOTE-REVALUATION-RESERVE', k3: 'AR-K3-NOTE-REVALUATION-RESERVE' } as const
type Framework = keyof typeof NOTE_CODE

/** `undoes`: a storno of the verifikat with that description. */
type Voucher = [date: string, description: string, debit: string, credit: string, amount: number, undoes?: string]

/** What the person has said: rows of the equity table by the verifikat's description, the comparison year's figures. */
interface Said {
  rows?: Record<string, EquityMovementKind>
  stated?: Record<string, number>
}

/** The fund as the 2025 report prints it, and whether the lock waits for its note. */
async function fundOf2025(framework: Framework, vouchers: Voucher[], { rows = {}, stated }: Said = {}) {
  const tables = reportBooks('aktiebolag')
  tables.companies = tables.companies.map((row) => ({ ...row, accounting_framework: framework }))
  const ids = new Map<string, string>()
  for (const [date, description, debit, credit, amount, undoes] of vouchers) {
    const id = bookInReportBooks(tables, { date, description, lines: [[debit, amount, 0], [credit, 0, amount]] })
    ids.set(description, id)
    if (undoes) Object.assign(tables.journal_entries.find((entry) => entry.id === id)!, { source_type: 'storno', reverses_id: ids.get(undoes) })
  }
  Object.assign(tables.arsredovisning_narratives[0], {
    equity_movement_overrides: Object.fromEntries(Object.entries(rows).map(([description, kind]) => [ids.get(description), kind])),
    ...(stated ? { comparison_figures: stated } : {}),
  })
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
    generatedAt: '2026-02-01T10:00:00.000Z',
    todayIso: '2026-02-01',
  })
  const post = model.report.equity_specification!.current.posts.find((entry) => entry.concept === 'Uppskrivningsfond')
  return {
    printed: [post?.opening ?? 0, post?.closing ?? 0],
    asked: model.validation.issues.some((issue) => issue.code === NOTE_CODE[framework] && issue.severity === 'error'),
  }
}

describe.each<Framework>(['k2', 'k3'])('the note on the uppskrivningsfond, %s', (framework) => {
  it.each<[string, Voucher[], number[]]>([
    ['land written up in the year', [['2025-06-30', 'Uppskrivning av mark', '1130', '2085', 100_000]], [0, 100_000]],
    ['land written up and the fund used for a fondemission the same year', [
      ['2025-06-30', 'Uppskrivning av mark', '1130', '2085', 100_000],
      ['2025-09-30', 'Fondemission', '2085', '2081', 100_000],
    ], [0, 0]],
    ['shares in a dotterföretag written up and the fund used the same year', [
      ['2025-06-30', 'Uppskrivning av andelar', '1310', '2085', 100_000],
      ['2025-09-30', 'Fondemission', '2085', '2081', 100_000],
    ], [0, 0]],
    ['land written up and the uppskrivning taken back by a verifikat of its own the same year', [
      ['2025-06-30', 'Uppskrivning av mark', '1130', '2085', 100_000],
      ['2025-09-30', 'Återtagen uppskrivning', '2085', '1130', 100_000],
    ], [0, 0]],
    ['a machine written up and sold the same year', [
      ['2025-03-31', 'Uppskrivning av maskin', '1210', '2085', 50_000],
      ['2025-11-30', 'Upplösning vid försäljning', '2085', '2091', 50_000],
    ], [0, 0]],
    ['as much set aside for one asset as is released for another', [
      ['2024-06-30', 'Uppskrivning av byggnad', '1110', '2085', 300_000],
      ['2025-06-30', 'Uppskrivning av mark', '1130', '2085', 15_000],
      ['2025-12-31', 'Upplösning med avskrivningarna', '2085', '2091', 15_000],
    ], [300_000, 300_000]],
    ['as much set aside for one asset as is taken back for another', [
      ['2024-06-30', 'Uppskrivning av byggnad', '1110', '2085', 100_000],
      ['2025-03-31', 'Rättelse', '2085', '1110', 100_000, 'Uppskrivning av byggnad'],
      ['2025-06-30', 'Uppskrivning av mark', '1130', '2085', 100_000],
    ], [100_000, 100_000]],
  ])('is asked for: %s', async (_, vouchers, printed) => {
    expect(await fundOf2025(framework, vouchers)).toEqual({ printed, asked: true })
  })

  it('is asked for: land written up and taken back the same year, whatever row the person chose for the verifikat', async () => {
    const vouchers: Voucher[] = [
      ['2025-06-30', 'Uppskrivning av mark', '1130', '2085', 100_000],
      ['2025-09-30', 'Återtagen uppskrivning', '2085', '1130', 100_000],
    ]
    const rows = { 'Uppskrivning av mark': 'rattelse_av_fel', 'Återtagen uppskrivning': 'rattelse_av_fel' } as const
    expect(await fundOf2025(framework, vouchers, { rows })).toEqual({ printed: [0, 0], asked: true })
  })

  it.each<[string, Voucher[], number[]]>([
    ['no fund', [], [0, 0]],
    // Nothing is booked on it: the two balance sheets round 237 277,37 kr to different kronor.
    ['land written up the year before and nothing since', [['2024-06-30', 'Uppskrivning av mark', '1130', '2085', 237_277.37]], [237_278, 237_277]],
    // ÅRL 4 kap. 6 §: the amount may raise the aktiekapital instead, and then never touches the fund.
    ['land written up against the aktiekapital, beside a mistaken booking on the fund that is moved away', [
      ['2025-06-30', 'Uppskrivning av mark', '1130', '2081', 100_000],
      ['2025-06-30', 'Aktieägartillskott', '1930', '2085', 5_000],
      ['2025-07-31', 'Rättelse av konto', '2085', '2093', 5_000],
    ], [0, 0]],
    ['an uppskrivning booked by mistake and undone by a storno', [
      ['2024-06-30', 'Uppskrivning av mark', '1130', '2085', 237_277.37],
      ['2025-06-30', 'Uppskrivning av byggnad', '1110', '2085', 50_000],
      ['2025-06-30', 'Rättelse', '2085', '1110', 50_000, 'Uppskrivning av byggnad'],
    ], [237_278, 237_277]],
    ['a taking back booked by mistake and undone by a storno', [
      ['2024-06-30', 'Uppskrivning av mark', '1130', '2085', 100_000],
      ['2025-06-28', 'Nedsättning', '2085', '1110', 30_000],
      ['2025-06-30', 'Rättelse', '1110', '2085', 30_000, 'Nedsättning'],
    ], [100_000, 100_000]],
    ['a tillskott booked on the fund by mistake and moved to fritt eget kapital', [
      ['2024-06-30', 'Uppskrivning av mark', '1130', '2085', 237_277.37],
      ['2025-06-30', 'Aktieägartillskott', '1930', '2085', 5_000],
      ['2025-07-31', 'Rättelse av konto', '2085', '2093', 5_000],
    ], [237_278, 237_277]],
  ])('is not asked for: %s', async (_, vouchers, printed) => {
    expect(await fundOf2025(framework, vouchers)).toEqual({ printed, asked: false })
  })
})

// Only a K2 report prints figures the person states for the comparison year (comparison-figures.ts).
it('the note on the uppskrivningsfond, k2, is asked for: a part of the fund used, when its stated opening is what it closes on', async () => {
  const vouchers: Voucher[] = [
    ['2024-06-30', 'Uppskrivning av mark', '1130', '2085', 100_000],
    ['2025-06-30', 'Till fritt eget kapital', '2085', '2091', 40_000],
  ]
  expect(await fundOf2025('k2', vouchers, { stated: { Uppskrivningsfond: 60_000 } })).toEqual({ printed: [60_000, 60_000], asked: true })
})
