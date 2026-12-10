/**
 * A company that moves part of its aktiekapital, its bunden överkursfond and
 * its uppskrivningsfond to balanserat resultat. On K3 the year's
 * specification of changes in equity shows the three rows K3's eget kapital
 * matrix has for them (forandring-eget-kapital-k3-k3k-20211031-ab_rev20260831,
 * sheet K3 ÅR rows 16, 18 and 25), in the table the PDFs and the app print
 * and in the K3 iXBRL document, each figure under the matrix's own concept.
 * On K2 the same books read as they always have: one omföring, and the K2
 * document tags no K3 concept. Over the in-memory ledger.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { K3_AB_RISBS_2021_10_31 } from '@/lib/bokslut/ixbrl/taxonomy/entry-points'
import { equitySpecificationTable } from '../equity-specification'
import { buildCanonicalAnnualReport } from '../model'

const OPTIONS = { generatedAt: '2026-02-01T10:00:00.000Z', todayIso: '2026-02-01' }

type Line = [account: string, debit: number, credit: number]

/**
 * The fixture's aktiebolag on `framework`, with a bunden överkursfond and an
 * uppskrivningsfond from 2024 (carried into the 2025 ingående balans) and,
 * in 2025, a part of the aktiekapital, of the bunden överkursfond and of the
 * uppskrivningsfond moved to balanserat resultat.
 */
function books(framework: 'k2' | 'k3') {
  const tables = reportBooks('aktiebolag')
  tables.companies = tables.companies.map((row) => ({ ...row, accounting_framework: framework }))
  tables.chart_of_accounts.push(
    { id: 'acc-2085', company_id: BOOKS_COMPANY_ID, account_number: '2085', account_name: 'Uppskrivningsfond', account_class: 2, is_active: true, sru_code: null },
    { id: 'acc-2087', company_id: BOOKS_COMPANY_ID, account_number: '2087', account_name: 'Bunden överkursfond', account_class: 2, is_active: true, sru_code: null },
  )
  let seq = 0
  const lines = (entryId: string, entryLines: Line[]): LedgerRow[] =>
    entryLines.map(([account, debit, credit]) => {
      seq += 1
      return {
        id: `jl-eq-${seq}`,
        journal_entry_id: entryId,
        company_id: BOOKS_COMPANY_ID,
        account_number: account,
        debit_amount: debit,
        credit_amount: credit,
        line_description: null,
        dimensions: {},
      }
    })
  const book = (id: string, period: string, date: string, description: string, entryLines: Line[], voucher: number) => {
    tables.journal_entries.push({
      id,
      company_id: BOOKS_COMPANY_ID,
      fiscal_period_id: period,
      entry_date: date,
      description,
      voucher_series: 'B',
      voucher_number: voucher,
      status: 'posted',
      source_type: 'manual',
      reverses_id: null,
      correction_of_id: null,
      created_at: `${date}T12:00:00Z`,
    })
    tables.journal_entry_lines.push(...lines(id, entryLines))
  }
  // 2024: a premium paid in to the bunden överkursfond, and an inventarie written up.
  book('je-eq-premie', 'fp-2024', '2024-03-15', 'Överkurs', [['1930', 20_000, 0], ['2087', 0, 20_000]], 1)
  book('je-eq-uppskrivning', 'fp-2024', '2024-06-30', 'Uppskrivning inventarier', [['1220', 10_000, 0], ['2085', 0, 10_000]], 2)
  // ... carried into the 2025 ingående balans, as the year-end carries every balance.
  const ib2025 = tables.fiscal_periods.find((period) => period.id === 'fp-2025')!.opening_balance_entry_id as string
  tables.journal_entry_lines.push(
    ...lines(ib2025, [['1220', 10_000, 0], ['1930', 20_000, 0], ['2085', 0, 10_000], ['2087', 0, 20_000]]),
  )
  // 2025: the three decreases to balanserat resultat.
  book('je-eq-aktiekapital', 'fp-2025', '2025-05-20', 'Minskning av aktiekapitalet', [['2081', 5_000, 0], ['2091', 0, 5_000]], 3)
  book('je-eq-overkurs', 'fp-2025', '2025-05-20', 'Minskning av bunden överkursfond', [['2087', 8_000, 0], ['2091', 0, 8_000]], 4)
  book('je-eq-upplosning', 'fp-2025', '2025-12-31', 'Upplösning av uppskrivningsfond', [['2085', 2_000, 0], ['2091', 0, 2_000]], 5)
  return createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
}

function build(framework: 'k2' | 'k3') {
  return buildCanonicalAnnualReport(books(framework).supabase as never, BOOKS_COMPANY_ID, 'fp-2025', OPTIONS)
}

/** Every tagged fact of a concept as "context" → displayed value, sign="-" read as a leading minus. */
function facts(xhtml: string, name: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const match of xhtml.matchAll(/<ix:nonFraction ([^>]*)>([^<]*)<\/ix:nonFraction>/g)) {
    if (!match[1].includes(`name="se-gen-base:${name}"`)) continue
    const context = /contextRef="([^"]+)"/.exec(match[1])?.[1] ?? ''
    out[context] = `${/sign="-"/.test(match[1]) ? '-' : ''}${match[2].replace(/\s/g, '')}`
  }
  return out
}

/** The matrix's concepts for the three rows (k3-ab-arsredovisning-2021-10-31 rev 2026-08-31). */
const K3_CONCEPTS = [
  'ForandringEgetKapitalAktiekapitalOverforingFrittEgetKapitalAterbetalningAktieagare',
  'ForandringEgetKapitalBalanseratResultatMinskningAktiekapital',
  'ForandringEgetKapitalTotaltMinskningAktiekapital',
  'ForandringEgetKapitalBundenOverkursfondMinskningBundenOverskursfond',
  'ForandringEgetKapitalBalanseratResultatMinskningBundenOverskursfond',
  'ForandringEgetKapitalTotaltMinskningBundenOverkursfond',
  'ForandringEgetKapitalUppskrivningsfondUpplosningUppskrivningsfond',
  'ForandringEgetKapitalBalanseratResultatUpplosningUppskrivningsfond',
  'ForandringEgetKapitalTotaltUpplosningUppskrivningsfond',
]

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('a decrease of aktiekapital, bunden överkursfond or the uppskrivningsfond to balanserat resultat', () => {
  it('K3: the matrix\'s own rows, in the table the PDFs and the app print and in the iXBRL document under the matrix\'s concepts', async () => {
    const model = await build('k3')
    const spec = model.report.equity_specification!
    expect(spec.row_labels).toBe('k3')
    const movements = Object.fromEntries(spec.current.posts.map((post) => [post.concept, post.movements]))
    expect(movements.Aktiekapital).toEqual({ minskning_aktiekapital: -5_000 })
    expect(movements.OverkursfondBunden).toEqual({ minskning_bunden_overkursfond: -8_000 })
    expect(movements.Uppskrivningsfond).toEqual({ upplosning_uppskrivningsfond: -2_000 })
    expect(movements.BalanseratResultat).toMatchObject({
      minskning_aktiekapital: 5_000,
      minskning_bunden_overkursfond: 8_000,
      upplosning_uppskrivningsfond: 2_000,
    })
    expect(spec.current.unclassified).toEqual([])
    expect(spec.integrity_issues).toEqual([])

    const rows = equitySpecificationTable(spec.current, spec.row_labels).rows
    const row = (label: string) => rows.find((r) => r.label === label)
    expect(row('Minskning av aktiekapital')).toMatchObject({ total: 0 })
    expect(row('Minskning av bunden överkursfond')).toMatchObject({ total: 0 })
    expect(row('Upplösning av uppskrivningsfond')).toMatchObject({ total: 0 })
    expect(rows.map((r) => r.label)).not.toContain('Omföring mellan poster i eget kapital')

    expect(model.ixbrl?.entryPointId).toBe(K3_AB_RISBS_2021_10_31.id)
    const { xhtml, warnings } = generateIxbrlDocument(model.ixbrl!)
    expect(warnings.filter((warning) => warning.startsWith('Förändringar i eget kapital'))).toEqual([])
    expect(Object.fromEntries(K3_CONCEPTS.map((name) => [name, facts(xhtml, name)]))).toEqual({
      ForandringEgetKapitalAktiekapitalOverforingFrittEgetKapitalAterbetalningAktieagare: { period0: '5000' },
      ForandringEgetKapitalBalanseratResultatMinskningAktiekapital: { period0: '5000' },
      ForandringEgetKapitalTotaltMinskningAktiekapital: { period0: '0' },
      ForandringEgetKapitalBundenOverkursfondMinskningBundenOverskursfond: { period0: '8000' },
      ForandringEgetKapitalBalanseratResultatMinskningBundenOverskursfond: { period0: '8000' },
      ForandringEgetKapitalTotaltMinskningBundenOverkursfond: { period0: '0' },
      ForandringEgetKapitalUppskrivningsfondUpplosningUppskrivningsfond: { period0: '2000' },
      ForandringEgetKapitalBalanseratResultatUpplosningUppskrivningsfond: { period0: '2000' },
      ForandringEgetKapitalTotaltUpplosningUppskrivningsfond: { period0: '0' },
    })
  })

  it('K2: one omföring as before, and the K2 document tags none of the K3 concepts', async () => {
    const model = await build('k2')
    const spec = model.report.equity_specification!
    const movements = Object.fromEntries(spec.current.posts.map((post) => [post.concept, post.movements]))
    expect(movements.Aktiekapital).toEqual({ omforing: -5_000 })
    expect(movements.OverkursfondBunden).toEqual({ omforing: -8_000 })
    expect(movements.Uppskrivningsfond).toEqual({ omforing: -2_000 })
    expect(movements.BalanseratResultat).toMatchObject({ omforing: 15_000 })
    expect(spec.kinds).not.toEqual(expect.arrayContaining(['minskning_aktiekapital']))
    const { xhtml } = generateIxbrlDocument(model.ixbrl!)
    for (const name of K3_CONCEPTS) expect(xhtml).not.toContain(`se-gen-base:${name}"`)
  })
})
