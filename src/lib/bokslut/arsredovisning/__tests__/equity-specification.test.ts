import { describe, expect, it } from 'vitest'
import {
  balanceFileEquityIssues,
  buildEquitySpecification,
  computeEquitySpecificationYear,
  equityAccountNumbers,
  equitySpecificationIssues,
  equitySpecificationTable,
  k2EquityPosts,
  k2EquityTableInput,
  type EquityEntry,
  type EquityMovementKind,
  type EquityYearInput,
} from '../equity-specification'
import { K2_BR_LAYOUT } from '@/lib/bokslut/ixbrl/k2-mapper'
import { renderEquityTable } from '@/lib/bokslut/ixbrl/document/equity-table'
import { FactWriter } from '@/lib/bokslut/ixbrl/document/ix'
import { k3EquityFromSpecification } from '@/lib/bokslut/ixbrl/k3-adapters'
import { getEntryPoint } from '@/lib/bokslut/ixbrl/taxonomy/entry-points'
import { getRegistry } from '@/lib/bokslut/ixbrl/taxonomy/registry'
import { equityEditorEntries, equityOverridesPatch, statedEquityPostsAsked, withLossCoverChoice } from '../disclosures/editor-model'
import { k3EquityPosts } from '../k3-presentation'

const POSTS = k2EquityPosts('aktiebolag')

function tb(account: string, opening: number, closing: number) {
  // credit-positive amounts in, debit/credit columns out
  return {
    account_number: account,
    opening_debit: opening < 0 ? -opening : 0,
    opening_credit: opening > 0 ? opening : 0,
    closing_debit: closing < 0 ? -closing : 0,
    closing_credit: closing > 0 ? closing : 0,
  }
}

let seq = 0
function entry(lines: Array<[string, number, number]>, extra: Partial<EquityEntry> = {}): EquityEntry {
  seq += 1
  return {
    id: extra.id ?? `je-${seq}`,
    voucher: extra.voucher ?? `A${seq}`,
    entry_date: extra.entry_date ?? '2026-03-01',
    description: extra.description ?? null,
    source_type: extra.source_type ?? 'manual',
    reverses_id: extra.reverses_id ?? null,
    lines: lines.map(([account_number, debit, credit]) => ({ account_number, debit, credit })),
  }
}

function year(tbRows: EquityYearInput['tbRows'], entries: EquityEntry[], extra: Partial<EquityYearInput> = {}): EquityYearInput {
  return {
    fiscal_period_id: 'fp-2026',
    name: '2026',
    period_start: '2026-01-01',
    period_end: '2026-12-31',
    tbRows,
    entries,
    ...extra,
  }
}

function balanceSheet(current: Record<string, number>, previous: Record<string, number> | null) {
  const concepts = new Set([...Object.keys(current), ...Object.keys(previous ?? {})])
  const br: Record<string, { current: number; previous: number | null }> = {}
  for (const concept of concepts) {
    br[concept] = { current: current[concept] ?? 0, previous: previous ? previous[concept] ?? 0 : null }
  }
  const sum = (values: Record<string, number>) => Object.values(values).reduce((a, b) => a + b, 0)
  return {
    br,
    totals: { egetKapital: { current: sum(current), previous: previous ? sum(previous) : null } },
  } as unknown as Parameters<typeof equitySpecificationIssues>[1]
}

describe('k2EquityPosts', () => {
  it('covers exactly the equity concepts of the K2 balance sheet, with the mapper ranges', () => {
    const heading = K2_BR_LAYOUT.equityLiabilities.find((e) => 'sections' in e && e.key === 'egetKapital') as unknown as {
      sections: Array<{ concepts: readonly string[] }>
    }
    const expected = heading.sections.flatMap((s) => s.concepts).filter((c) => c !== 'Medlemsinsatser' && c !== 'Forlagsinsatser')
    expect(POSTS.map((p) => p.concept)).toEqual(expected)
    expect(POSTS.find((p) => p.concept === 'Reservfond')!.ranges).toContainEqual({ start: '2088', end: '2089' })
    expect(equityAccountNumbers(POSTS)).toEqual(Array.from({ length: 20 }, (_, i) => String(2080 + i)))
  })

  it('gives an ekonomisk förening its insatser posts and no share capital', () => {
    const concepts = k2EquityPosts('ekonomisk_forening').map((p) => p.concept)
    expect(concepts).toContain('Medlemsinsatser')
    expect(concepts).toContain('Forlagsinsatser')
    expect(concepts).not.toContain('Aktiekapital')
  })
})

describe('computeEquitySpecificationYear: classification by account and counter-movement', () => {
  it('reads the year from the books: disposition, dividend, result', () => {
    const entries = [
      // Last year's result balanced (2099 -> 2098) at year start.
      entry([['2099', 120_000, 0], ['2098', 0, 120_000]], { source_type: 'result_appropriation' }),
      // The dividend the stämma decided, booked to 2898 and paid.
      entry([['2098', 50_000, 0], ['2898', 0, 50_000]]),
      // The year's result closed into 2099.
      entry([['8999', 90_000, 0], ['2099', 0, 90_000]], { source_type: 'year_end' }),
    ]
    const spec = computeEquitySpecificationYear(
      POSTS,
      year([tb('2081', 25_000, 25_000), tb('2098', 200_000, 270_000), tb('2099', 120_000, 90_000)], entries),
    )
    const byConcept = Object.fromEntries(spec.posts.map((p) => [p.concept, p]))
    expect(byConcept.BalanseratResultat).toMatchObject({ opening: 200_000, closing: 270_000, movements: { resultatdisposition: 120_000, utdelning: -50_000 } })
    expect(byConcept.AretsResultatEgetKapital).toMatchObject({ opening: 120_000, closing: 90_000, movements: { resultatdisposition: -120_000, arets_resultat: 90_000 } })
    expect(byConcept.Aktiekapital).toMatchObject({ opening: 25_000, closing: 25_000, movements: {} })
    expect(spec.totals).toEqual({
      opening: 345_000,
      closing: 385_000,
      movements: { utdelning: -50_000, arets_resultat: 90_000 },
    })
    expect(spec.unclassified).toEqual([])
  })

  it('names an aktieägartillskott a tillskott, not a nyemission (the old residual guess)', () => {
    const entries = [entry([['1930', 100_000, 0], ['2093', 0, 100_000]])]
    const spec = computeEquitySpecificationYear(POSTS, year([tb('2093', 0, 100_000)], entries))
    expect(spec.totals.movements).toEqual({ aktieagartillskott: 100_000 })
  })

  it('reads a share issue at a premium as nyemission on both posts', () => {
    const entries = [entry([['1930', 150_000, 0], ['2081', 0, 50_000], ['2097', 0, 100_000]])]
    const spec = computeEquitySpecificationYear(POSTS, year([tb('2081', 50_000, 100_000), tb('2097', 0, 100_000)], entries))
    const byConcept = Object.fromEntries(spec.posts.map((p) => [p.concept, p.movements]))
    expect(byConcept.Aktiekapital).toEqual({ nyemission: 50_000 })
    expect(byConcept.Overkursfond).toEqual({ nyemission: 100_000 })
  })

  it('reads a fondemission and other transfers between equity posts as omföringar', () => {
    const entries = [
      entry([['2098', 50_000, 0], ['2081', 0, 50_000]]),
      entry([['2086', 10_000, 0], ['2098', 0, 10_000]]),
    ]
    const spec = computeEquitySpecificationYear(
      POSTS,
      year([tb('2081', 50_000, 100_000), tb('2086', 10_000, 0), tb('2098', 100_000, 60_000)], entries),
    )
    expect(spec.totals.movements).toEqual({})
    const byConcept = Object.fromEntries(spec.posts.map((p) => [p.concept, p.movements]))
    expect(byConcept.Aktiekapital).toEqual({ fondemission: 50_000 })
    expect(byConcept.Reservfond).toEqual({ omforing: -10_000 })
    expect(byConcept.BalanseratResultat).toEqual({ fondemission: -50_000, omforing: 10_000 })
  })

  it('splits a combined disposition and dividend into its two kinds', () => {
    const entries = [entry([['2099', 100_000, 0], ['2098', 0, 70_000], ['2898', 0, 30_000]])]
    const spec = computeEquitySpecificationYear(POSTS, year([tb('2098', 0, 70_000), tb('2099', 100_000, 0)], entries))
    const result = spec.posts.find((p) => p.concept === 'AretsResultatEgetKapital')!
    expect(result.movements).toEqual({ utdelning: -30_000, resultatdisposition: -70_000 })
    expect(spec.totals.movements).toEqual({ utdelning: -30_000 })
  })

  it('leaves a direct-to-equity correction unclassified and says so, never calling it a dividend', () => {
    const warnings: string[] = []
    const entries = [entry([['2091', 40_000, 0], ['1510', 0, 40_000]], { id: 'je-fel', voucher: 'A17' })]
    const spec = computeEquitySpecificationYear(POSTS, year([tb('2091', 100_000, 60_000)], entries), {}, warnings)
    expect(spec.totals.movements).toEqual({ ovrigt: -40_000 })
    expect(spec.unclassified).toEqual([
      expect.objectContaining({ journal_entry_id: 'je-fel', voucher: 'A17', amount: -40_000 }),
    ])
    expect(warnings.join(' ')).toContain('A17')
  })

  it('takes the user\'s classification of such a verifikat', () => {
    const entries = [entry([['2091', 40_000, 0], ['1510', 0, 40_000]], { id: 'je-fel' })]
    const spec = computeEquitySpecificationYear(POSTS, year([tb('2091', 100_000, 60_000)], entries), { 'je-fel': 'rattelse_av_fel' })
    expect(spec.totals.movements).toEqual({ rattelse_av_fel: -40_000 })
    expect(spec.unclassified).toEqual([])
  })

  it('gives a storno the kind of the verifikat it reverses', () => {
    const original = entry([['1930', 100_000, 0], ['2093', 0, 100_000]], { id: 'je-orig' })
    const storno = entry([['1930', 0, 100_000], ['2093', 100_000, 0]], { id: 'je-storno', reverses_id: 'je-orig', source_type: 'storno' })
    const spec = computeEquitySpecificationYear(POSTS, year([tb('2093', 0, 0)], [storno, original]))
    expect(spec.posts).toEqual([])
    expect(spec.totals.movements).toEqual({})
  })

  it('shows what the verifikat cannot explain as Övriga förändringar with a warning', () => {
    const warnings: string[] = []
    const spec = computeEquitySpecificationYear(POSTS, year([tb('2091', 100_000, 90_000)], []), {}, warnings)
    expect(spec.totals.movements).toEqual({ ovrigt: -10_000 })
    expect(warnings[0]).toContain('kunde inte knytas')
  })

  it('presents a comparison year never closed here: result derived, carried 2099 balance moved to balanserat', () => {
    // 2099 held 30 000 carried in and untouched; the year's result 80 000 is
    // still on the result accounts. The mapper presents Årets resultat 80 000
    // and Balanserat resultat 130 000 (100 000 + the carried 30 000).
    const spec = computeEquitySpecificationYear(
      POSTS,
      year([tb('2098', 100_000, 100_000), tb('2099', 30_000, 30_000)], [], {
        balanceSheetClosing: { BalanseratResultat: 130_000, AretsResultatEgetKapital: 80_000 },
      }),
    )
    expect(spec.derived).toBe(true)
    const byConcept = Object.fromEntries(spec.posts.map((p) => [p.concept, p]))
    expect(byConcept.BalanseratResultat).toMatchObject({ closing: 130_000, movements: { omforing: 30_000 } })
    expect(byConcept.AretsResultatEgetKapital).toMatchObject({
      opening: 30_000,
      closing: 80_000,
      movements: { omforing: -30_000, arets_resultat: 80_000 },
    })
    expect(spec.totals.movements).toEqual({ arets_resultat: 80_000 })
  })
})

describe('buildEquitySpecification and integrity', () => {
  const current = year(
    [tb('2081', 25_000, 25_000), tb('2098', 200_000, 320_000), tb('2099', 120_000, 90_000)],
    [
      entry([['2099', 120_000, 0], ['2098', 0, 120_000]]),
      entry([['8999', 90_000, 0], ['2099', 0, 90_000]], { source_type: 'year_end' }),
    ],
  )
  const previous = year(
    [tb('2081', 25_000, 25_000), tb('2098', 200_000, 200_000), tb('2099', 0, 120_000)],
    [entry([['8999', 120_000, 0], ['2099', 0, 120_000]], { source_type: 'year_end' })],
    { fiscal_period_id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
  )
  const mapping = balanceSheet(
    { Aktiekapital: 25_000, BalanseratResultat: 320_000, AretsResultatEgetKapital: 90_000 },
    { Aktiekapital: 25_000, BalanseratResultat: 200_000, AretsResultatEgetKapital: 120_000 },
  )

  it('builds both years, lists the kinds present and ties to the balance sheet', () => {
    const spec = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping })
    expect(spec.placement).toBe('management_report')
    expect(spec.kinds).toEqual(['resultatdisposition', 'arets_resultat'])
    expect(spec.previous?.totals.closing).toBe(345_000)
    expect(spec.current.totals.closing).toBe(435_000)
    expect(spec.warnings).toEqual([])
    expect(equitySpecificationIssues(spec, mapping)).toEqual([])
  })

  it('fails loudly when the balance sheet shows another equity', () => {
    const drifted = balanceSheet(
      { Aktiekapital: 25_000, BalanseratResultat: 319_000, AretsResultatEgetKapital: 90_000 },
      { Aktiekapital: 25_000, BalanseratResultat: 200_000, AretsResultatEgetKapital: 120_000 },
    )
    const spec = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: drifted })
    expect(spec.integrity_issues).toEqual([
      'Balanserat resultat 2026: bokföringen 320 000 kr, balansräkningen 319 000 kr.',
      'Eget kapital 2026: bokföringen 435 000 kr, balansräkningen 434 000 kr.',
    ])
    expect(equitySpecificationIssues(spec, drifted)).toHaveLength(2)
    // A specification built against one balance sheet does not tie to another.
    const clean = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping })
    expect(equitySpecificationIssues(clean, drifted)).toEqual([
      'Balanserat resultat 2026: specifikationen 320 000 kr, balansräkningen 319 000 kr.',
      'Eget kapital 2026: specifikationen 435 000 kr, balansräkningen 434 000 kr.',
    ])
  })

  it('warns when the year does not open on last year\'s close', () => {
    const broken = { ...current, tbRows: [tb('2081', 25_000, 25_000), tb('2098', 190_000, 310_000), tb('2099', 120_000, 90_000)] }
    const spec = buildEquitySpecification({
      posts: POSTS,
      current: broken,
      previous,
      balanceSheet: balanceSheet(
        { Aktiekapital: 25_000, BalanseratResultat: 310_000, AretsResultatEgetKapital: 90_000 },
        { Aktiekapital: 25_000, BalanseratResultat: 200_000, AretsResultatEgetKapital: 120_000 },
      ),
    })
    // The table opens on last year's close (the comparison column) and shows
    // the gap the books leave as Övriga förändringar, with a warning.
    expect(spec.current.posts.find((p) => p.concept === 'BalanseratResultat')).toMatchObject({
      opening: 200_000,
      closing: 310_000,
      movements: { resultatdisposition: 120_000, ovrigt: -10_000 },
    })
    expect(spec.warnings.join(' ')).toContain('kontrollera att året öppnar på föregående års utgående balans')
  })

  it('renders the year as one table from opening to closing', () => {
    const spec = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping })
    const table = equitySpecificationTable(spec.current)
    expect(table.columns.map((c) => c.label)).toEqual(['Aktiekapital', 'Balanserat resultat', 'Årets resultat'])
    expect(table.rows.map((r) => r.label)).toEqual([
      'Belopp vid årets ingång',
      'Disposition enligt stämmans beslut',
      'Årets resultat',
      'Belopp vid årets utgång',
    ])
    expect(table.rows[1]).toMatchObject({ cells: [0, 120_000, -120_000], total: 0 })
    expect(table.rows[3]).toMatchObject({ cells: [25_000, 320_000, 90_000], total: 435_000 })
  })

  it('names the rows as the K2 taxonomy does for a K2 year, with the same figures', () => {
    const spec = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping })
    const k2 = equitySpecificationTable(spec.current, 'k2')
    expect(k2.rows.map((r) => r.label)).toEqual([
      'Belopp vid årets ingång',
      'Balanseras i ny räkning',
      'Årets resultat',
      'Belopp vid årets utgång',
    ])
    const general = equitySpecificationTable(spec.current)
    expect(k2.rows.map((r) => [r.key, r.cells, r.total])).toEqual(general.rows.map((r) => [r.key, r.cells, r.total]))
  })

  it('names the K2 row labels on the report only when asked to, so an older report is told apart', () => {
    expect(buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping })).not.toHaveProperty('row_labels')
    expect(buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping, rowLabels: 'k2' }).row_labels).toBe('k2')
  })
})

describe('presentation in whole kronor', () => {
  it('rounds the movements so each column ties to the balance sheet\'s whole-krona figure', () => {
    const current = year(
      [tb('2098', 100_000.4, 100_100.6), tb('2099', 0, 0)],
      [entry([['1930', 100.2, 0], ['2098', 0, 100.2]])],
    )
    const spec = buildEquitySpecification({
      posts: POSTS,
      current,
      previous: null,
      balanceSheet: balanceSheet({ BalanseratResultat: 100_101 }, null),
    })
    const post = spec.current.posts.find((p) => p.concept === 'BalanseratResultat')!
    expect(post).toMatchObject({ opening: 100_000, closing: 100_101 })
    expect(post.opening + Object.values(post.movements).reduce((a, b) => a + (b ?? 0), 0)).toBe(post.closing)
    expect(spec.integrity_issues).toEqual([])
  })

  it('rounds a figure and its negative alike, as the balance sheet does: a result on 50 öre leaves no krona on its disposition', () => {
    // Last year's result of 40 000,50 is carried forward and this year's is
    // a loss of 20 000,50. The balance sheet rounds a half away from zero
    // whatever the sign (ixbrl/whole-kronor.ts): 40 001 and -20 001.
    const current = year(
      [tb('2081', 25_000, 25_000), tb('2098', 60_000, 100_000.5), tb('2099', 40_000.5, -20_000.5)],
      [
        entry([['2099', 40_000.5, 0], ['2098', 0, 40_000.5]]),
        entry([['2099', 20_000.5, 0], ['8999', 0, 20_000.5]], { source_type: 'year_end' }),
      ],
    )
    const previous = year(
      [tb('2081', 25_000, 25_000), tb('2098', 60_000, 60_000), tb('2099', 0, 40_000.5)],
      [entry([['8999', 40_000.5, 0], ['2099', 0, 40_000.5]], { source_type: 'year_end' })],
      { fiscal_period_id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    )
    const mapping = balanceSheet(
      { Aktiekapital: 25_000, BalanseratResultat: 100_001, AretsResultatEgetKapital: -20_001 },
      { Aktiekapital: 25_000, BalanseratResultat: 60_000, AretsResultatEgetKapital: 40_001 },
    )
    const spec = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping })
    const movements = (concept: string) => spec.current.posts.find((p) => p.concept === concept)?.movements
    // What leaves Årets resultat is what reaches Balanserat resultat, and
    // the year's result is the balance sheet's, not a krona beside it.
    expect(movements('BalanseratResultat')).toEqual({ resultatdisposition: 40_001 })
    expect(movements('AretsResultatEgetKapital')).toEqual({ resultatdisposition: -40_001, arets_resultat: -20_001 })
    expect(spec.current.totals.movements).toEqual({ arets_resultat: -20_001 })
    expect(spec.warnings).toEqual([])
    expect(equitySpecificationIssues(spec, mapping)).toEqual([])
  })
  it('never moves a krona of rounding onto a dividend or disposition booked in whole kronor', () => {
    // Balanserat resultat closed last year on 61 207,44, and the balance
    // sheet's comparison column shows 61 208: its own rounding put the
    // side's krona there. This year adds last year's result of 98 452,00
    // and pays the dividend the stämma decided, 150 000,00, to close on
    // 9 659,44 (9 659). Printed, 61 208 + 98 452 - 150 000 is 9 660:
    // the krona belongs to no booked amount, and the dividend stays the
    // decided 150 000.
    const current = year(
      [tb('2081', 25_000, 25_000), tb('2091', 61_207.44, 9_659.44), tb('2099', 98_452, 173_518.07)],
      [
        entry([['2099', 98_452, 0], ['2091', 0, 98_452]]),
        entry([['2091', 150_000, 0], ['2898', 0, 150_000]]),
        entry([['8999', 173_518.07, 0], ['2099', 0, 173_518.07]], { source_type: 'year_end' }),
      ],
    )
    const previous = year(
      [tb('2081', 25_000, 25_000), tb('2091', 61_207.44, 61_207.44), tb('2099', 0, 98_452)],
      [entry([['8999', 98_452, 0], ['2099', 0, 98_452]], { source_type: 'year_end' })],
      { fiscal_period_id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    )
    const mapping = balanceSheet(
      { Aktiekapital: 25_000, BalanseratResultat: 9_659, AretsResultatEgetKapital: 173_518 },
      { Aktiekapital: 25_000, BalanseratResultat: 61_208, AretsResultatEgetKapital: 98_452 },
    )
    const spec = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping })
    const post = spec.current.posts.find((p) => p.concept === 'BalanseratResultat')!
    // The opening stays last year's printed close (the same fact in the iXBRL).
    expect(post).toMatchObject({ opening: 61_208, closing: 9_659 })
    expect(post.movements).toEqual({ resultatdisposition: 98_452, utdelning: -150_000, ovrigt: -1 })
    expect(spec.current.totals.movements.utdelning).toBe(-150_000)
    expect(spec.warnings).toEqual([])
    expect(equitySpecificationIssues(spec, mapping)).toEqual([])
  })
  it('lets a movement that rounds to nothing take the krona in its own direction', () => {
    // The same year with 0,30 of a tillskott paid back: that movement prints
    // as 0 and had öre to round, so it takes the krona, not a new row.
    const current = year(
      [tb('2081', 25_000, 25_000), tb('2091', 61_207.44, 9_659.44), tb('2093', 0, -0.3), tb('2099', 98_452, 173_518.07)],
      [
        entry([['2099', 98_452, 0], ['2091', 0, 98_452]]),
        entry([['2091', 150_000, 0], ['2898', 0, 150_000]]),
        entry([['2093', 0.3, 0], ['1930', 0, 0.3]]),
        entry([['8999', 173_518.07, 0], ['2099', 0, 173_518.07]], { source_type: 'year_end' }),
      ],
    )
    const previous = year(
      [tb('2081', 25_000, 25_000), tb('2091', 61_207.44, 61_207.44), tb('2099', 0, 98_452)],
      [entry([['8999', 98_452, 0], ['2099', 0, 98_452]], { source_type: 'year_end' })],
      { fiscal_period_id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    )
    const mapping = balanceSheet(
      { Aktiekapital: 25_000, BalanseratResultat: 9_659, AretsResultatEgetKapital: 173_518 },
      { Aktiekapital: 25_000, BalanseratResultat: 61_208, AretsResultatEgetKapital: 98_452 },
    )
    const spec = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping })
    const post = spec.current.posts.find((p) => p.concept === 'BalanseratResultat')!
    expect(post).toMatchObject({ opening: 61_208, closing: 9_659 })
    expect(post.movements).toEqual({ resultatdisposition: 98_452, utdelning: -150_000, aterbetalt_tillskott: -1 })
    expect(spec.warnings).toEqual([])
    expect(equitySpecificationIssues(spec, mapping)).toEqual([])
  })
  it('keeps both sides of a disposition with öre equal when a whole-krona dividend is the largest movement', () => {
    // Last year's result had öre, 98 452,37: the disposition prints 98 452 on
    // both posts and the krona the öre add up to on balanserat resultat is
    // its own row, not a 98 453 on one side only.
    const current = year(
      [tb('2081', 25_000, 25_000), tb('2091', 61_207.44, 9_659.81), tb('2099', 98_452.37, 173_518.07)],
      [
        entry([['2099', 98_452.37, 0], ['2091', 0, 98_452.37]]),
        entry([['2091', 150_000, 0], ['2898', 0, 150_000]]),
        entry([['8999', 173_518.07, 0], ['2099', 0, 173_518.07]], { source_type: 'year_end' }),
      ],
    )
    const previous = year(
      [tb('2081', 25_000, 25_000), tb('2091', 61_207.44, 61_207.44), tb('2099', 0, 98_452.37)],
      [entry([['8999', 98_452.37, 0], ['2099', 0, 98_452.37]], { source_type: 'year_end' })],
      { fiscal_period_id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    )
    const mapping = balanceSheet(
      { Aktiekapital: 25_000, BalanseratResultat: 9_660, AretsResultatEgetKapital: 173_518 },
      { Aktiekapital: 25_000, BalanseratResultat: 61_207, AretsResultatEgetKapital: 98_452 },
    )
    const spec = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping })
    const retained = spec.current.posts.find((p) => p.concept === 'BalanseratResultat')!
    const result = spec.current.posts.find((p) => p.concept === 'AretsResultatEgetKapital')!
    expect(retained.movements).toEqual({ resultatdisposition: 98_452, utdelning: -150_000, ovrigt: 1 })
    expect(result.movements.resultatdisposition).toBe(-98_452)
    expect(spec.current.totals.movements.resultatdisposition).toBeUndefined()
    expect(spec.warnings).toEqual([])
    expect(equitySpecificationIssues(spec, mapping)).toEqual([])
  })
  it('never lets a movement that rounds to nothing hide a real gap', () => {
    // The books open balanserat resultat on 61 209 where last year closed on
    // 61 207, and the year's only movement is a 0,40 tillskott: the 2 kr are
    // a gap, not rounding.
    const current = year(
      [tb('2081', 25_000, 25_000), tb('2091', 61_209, 61_209), tb('2093', 0, 0.4)],
      [entry([['1930', 0.4, 0], ['2093', 0, 0.4]])],
    )
    const previous = year(
      [tb('2081', 25_000, 25_000), tb('2091', 61_207, 61_207)],
      [],
      { fiscal_period_id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    )
    const mapping = balanceSheet(
      { Aktiekapital: 25_000, BalanseratResultat: 61_209 },
      { Aktiekapital: 25_000, BalanseratResultat: 61_207 },
    )
    const spec = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping })
    const post = spec.current.posts.find((p) => p.concept === 'BalanseratResultat')!
    expect(post.movements).toEqual({ ovrigt: 2 })
    expect(spec.warnings.join(' ')).toContain('kontrollera att året öppnar på föregående års utgående balans')
  })
  it('never moves the opening when the year moves and has no comparison column', () => {
    // No previous year: the opening is the books' 200 000,00. A disposition
    // of 30 000,30 and a decided dividend of 150 000 close on 80 000,30,
    // which the balance sheet prints as 80 001. The krona is its own row.
    const current = year(
      [tb('2081', 25_000, 25_000), tb('2091', 200_000, 80_000.3), tb('2099', 30_000.3, 0)],
      [
        entry([['2099', 30_000.3, 0], ['2091', 0, 30_000.3]]),
        entry([['2091', 150_000, 0], ['2898', 0, 150_000]]),
      ],
    )
    const mapping = balanceSheet({ Aktiekapital: 25_000, BalanseratResultat: 80_001, AretsResultatEgetKapital: 0 }, null)
    const spec = buildEquitySpecification({ posts: POSTS, current, previous: null, balanceSheet: mapping })
    const post = spec.current.posts.find((p) => p.concept === 'BalanseratResultat')!
    expect(post).toMatchObject({ opening: 200_000, closing: 80_001 })
    expect(post.movements).toEqual({ resultatdisposition: 30_000, utdelning: -150_000, ovrigt: 1 })
    expect(spec.warnings).toEqual([])
    expect(equitySpecificationIssues(spec, mapping)).toEqual([])
  })
  it('shows two kronor of rounding on both columns as rounding, not as a gap', () => {
    // The books open on 361 207,75, printed 361 207 last year, and close on
    // 112 756,25, printed 112 757: both columns carry their side's krona.
    // The loss disposition is a transfer and the dividend whole kronor, so
    // the 2 kr are a row of their own, without the warning for a real gap.
    const current = year(
      [tb('2081', 25_000, 25_000), tb('2091', 361_207.75, 112_756.25), tb('2099', -98_451.5, 0)],
      [
        entry([['2091', 98_451.5, 0], ['2099', 0, 98_451.5]]),
        entry([['2091', 150_000, 0], ['2898', 0, 150_000]]),
      ],
    )
    const previous = year(
      [tb('2081', 25_000, 25_000), tb('2091', 361_207.75, 361_207.75), tb('2099', 0, -98_451.5)],
      [entry([['2099', 98_451.5, 0], ['8999', 0, 98_451.5]], { source_type: 'year_end' })],
      { fiscal_period_id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    )
    const mapping = balanceSheet(
      { Aktiekapital: 25_000, BalanseratResultat: 112_757, AretsResultatEgetKapital: 0 },
      { Aktiekapital: 25_000, BalanseratResultat: 361_207, AretsResultatEgetKapital: -98_452 },
    )
    const spec = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping })
    const post = spec.current.posts.find((p) => p.concept === 'BalanseratResultat')!
    expect(post.movements).toEqual({ resultatdisposition: -98_452, utdelning: -150_000, ovrigt: 2 })
    expect(spec.warnings).toEqual([])
    expect(equitySpecificationIssues(spec, mapping)).toEqual([])
  })
  it('never gives a movement that rounds to nothing a krona against its direction, or more than one', () => {
    // As above with a tillskott of 0,30 received: it may take a krona in its
    // own direction only, and only one, so the 2 kr stay their own row.
    const current = year(
      [tb('2081', 25_000, 25_000), tb('2091', 361_207.75, 112_756.25), tb('2093', 0, 0.3), tb('2099', -98_451.5, 0)],
      [
        entry([['2091', 98_451.5, 0], ['2099', 0, 98_451.5]]),
        entry([['2091', 150_000, 0], ['2898', 0, 150_000]]),
        entry([['1930', 0.3, 0], ['2093', 0, 0.3]]),
      ],
    )
    const previous = year(
      [tb('2081', 25_000, 25_000), tb('2091', 361_207.75, 361_207.75), tb('2099', 0, -98_451.5)],
      [entry([['2099', 98_451.5, 0], ['8999', 0, 98_451.5]], { source_type: 'year_end' })],
      { fiscal_period_id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    )
    const twoUp = balanceSheet(
      { Aktiekapital: 25_000, BalanseratResultat: 112_757, AretsResultatEgetKapital: 0 },
      { Aktiekapital: 25_000, BalanseratResultat: 361_207, AretsResultatEgetKapital: -98_452 },
    )
    const up = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: twoUp })
    expect(up.current.posts.find((p) => p.concept === 'BalanseratResultat')!.movements).toEqual({
      resultatdisposition: -98_452,
      utdelning: -150_000,
      ovrigt: 2,
    })
    expect(up.warnings).toEqual([])
    expect(equitySpecificationIssues(up, twoUp)).toEqual([])
    // Books that open on 361 207,90 (printed 361 208), a loss of 98 451,40
    // and the same tillskott close on 112 756,80, printed 112 756: the krona
    // runs against the tillskott, so it is not the tillskott's.
    const againstCurrent = year(
      [tb('2081', 25_000, 25_000), tb('2091', 361_207.9, 112_756.5), tb('2093', 0, 0.3), tb('2099', -98_451.4, 0)],
      [
        entry([['2091', 98_451.4, 0], ['2099', 0, 98_451.4]]),
        entry([['2091', 150_000, 0], ['2898', 0, 150_000]]),
        entry([['1930', 0.3, 0], ['2093', 0, 0.3]]),
      ],
    )
    const againstPrevious = year(
      [tb('2081', 25_000, 25_000), tb('2091', 361_207.9, 361_207.9), tb('2099', 0, -98_451.4)],
      [entry([['2099', 98_451.4, 0], ['8999', 0, 98_451.4]], { source_type: 'year_end' })],
      { fiscal_period_id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    )
    const oneDown = balanceSheet(
      { Aktiekapital: 25_000, BalanseratResultat: 112_756, AretsResultatEgetKapital: 0 },
      { Aktiekapital: 25_000, BalanseratResultat: 361_208, AretsResultatEgetKapital: -98_451 },
    )
    const down = buildEquitySpecification({ posts: POSTS, current: againstCurrent, previous: againstPrevious, balanceSheet: oneDown })
    expect(down.current.posts.find((p) => p.concept === 'BalanseratResultat')!.movements).toEqual({
      resultatdisposition: -98_451,
      utdelning: -150_000,
      ovrigt: -1,
    })
    expect(down.warnings).toEqual([])
    expect(equitySpecificationIssues(down, oneDown)).toEqual([])
  })
  it('gives a movement with öre the krona only when it then prints within a krona of its booked amount', () => {
    // The reported year with a tillskott received. Of 10 000,70 (printed
    // 10 001) the post closes on 19 660,14, printed 19 660: the krona runs
    // down, and 10 000 is 0,70 from the booked amount, so the tillskott
    // takes it.
    const previous = year(
      [tb('2081', 25_000, 25_000), tb('2091', 61_207.44, 61_207.44), tb('2099', 0, 98_452)],
      [entry([['8999', 98_452, 0], ['2099', 0, 98_452]], { source_type: 'year_end' })],
      { fiscal_period_id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    )
    const withTillskott = (tillskott: number) =>
      year(
        [tb('2081', 25_000, 25_000), tb('2091', 61_207.44, 9_659.44), tb('2093', 0, tillskott), tb('2099', 98_452, 173_518.07)],
        [
          entry([['2099', 98_452, 0], ['2091', 0, 98_452]]),
          entry([['2091', 150_000, 0], ['2898', 0, 150_000]]),
          entry([['1930', tillskott, 0], ['2093', 0, tillskott]]),
          entry([['8999', 173_518.07, 0], ['2099', 0, 173_518.07]], { source_type: 'year_end' }),
        ],
      )
    const sheet = (closing: number) =>
      balanceSheet(
        { Aktiekapital: 25_000, BalanseratResultat: closing, AretsResultatEgetKapital: 173_518 },
        { Aktiekapital: 25_000, BalanseratResultat: 61_208, AretsResultatEgetKapital: 98_452 },
      )
    const within = buildEquitySpecification({ posts: POSTS, current: withTillskott(10_000.7), previous, balanceSheet: sheet(19_660) })
    expect(within.current.posts.find((p) => p.concept === 'BalanseratResultat')!.movements).toEqual({
      resultatdisposition: 98_452,
      utdelning: -150_000,
      aktieagartillskott: 10_000,
    })
    expect(within.warnings).toEqual([])
    expect(equitySpecificationIssues(within, sheet(19_660))).toEqual([])
    // Of 10 000,30 (printed 10 000) the post closes on 19 659,74, printed
    // 19 659 by the balance sheet's own rounding: 9 999 would be 1,30 below
    // the booked amount, so the krona is a row of its own.
    const beyond = buildEquitySpecification({ posts: POSTS, current: withTillskott(10_000.3), previous, balanceSheet: sheet(19_659) })
    expect(beyond.current.posts.find((p) => p.concept === 'BalanseratResultat')!.movements).toEqual({
      resultatdisposition: 98_452,
      utdelning: -150_000,
      aktieagartillskott: 10_000,
      ovrigt: -1,
    })
    expect(beyond.warnings).toEqual([])
    expect(equitySpecificationIssues(beyond, sheet(19_659))).toEqual([])
  })
  it('never gives a movement with öre two kronor of rounding', () => {
    // Two kronor of rounding on both columns, as above, with a tillskott of
    // 10 000,30 received: it may take one krona at most, so the 2 kr stay a
    // row of their own.
    const current = year(
      [tb('2081', 25_000, 25_000), tb('2091', 361_207.75, 112_756.25), tb('2093', 0, 10_000.3), tb('2099', -98_451.5, 0)],
      [
        entry([['2091', 98_451.5, 0], ['2099', 0, 98_451.5]]),
        entry([['2091', 150_000, 0], ['2898', 0, 150_000]]),
        entry([['1930', 10_000.3, 0], ['2093', 0, 10_000.3]]),
      ],
    )
    const previous = year(
      [tb('2081', 25_000, 25_000), tb('2091', 361_207.75, 361_207.75), tb('2099', 0, -98_451.5)],
      [entry([['2099', 98_451.5, 0], ['8999', 0, 98_451.5]], { source_type: 'year_end' })],
      { fiscal_period_id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' },
    )
    const mapping = balanceSheet(
      { Aktiekapital: 25_000, BalanseratResultat: 122_757, AretsResultatEgetKapital: 0 },
      { Aktiekapital: 25_000, BalanseratResultat: 361_207, AretsResultatEgetKapital: -98_452 },
    )
    const spec = buildEquitySpecification({ posts: POSTS, current, previous, balanceSheet: mapping })
    expect(spec.current.posts.find((p) => p.concept === 'BalanseratResultat')!.movements).toEqual({
      resultatdisposition: -98_452,
      utdelning: -150_000,
      aktieagartillskott: 10_000,
      ovrigt: 2,
    })
    expect(spec.warnings).toEqual([])
    expect(equitySpecificationIssues(spec, mapping)).toEqual([])
  })
})

describe('k2EquityTableInput', () => {
  it('reproduces the old derivation for an ordinary year (balansering, dividend, result)', () => {
    const current = year(
      [tb('2081', 25_000, 25_000), tb('2098', 200_000, 270_000), tb('2099', 120_000, 90_000)],
      [
        entry([['2099', 120_000, 0], ['2098', 0, 120_000]]),
        entry([['2098', 50_000, 0], ['2898', 0, 50_000]]),
        entry([['8999', 90_000, 0], ['2099', 0, 90_000]]),
      ],
    )
    const previous = year([tb('2081', 25_000, 25_000), tb('2098', 200_000, 200_000), tb('2099', 0, 120_000)], [
      entry([['8999', 120_000, 0], ['2099', 0, 120_000]]),
    ])
    const input = k2EquityTableInput(
      buildEquitySpecification({
        posts: POSTS,
        current,
        previous,
        balanceSheet: balanceSheet(
          { Aktiekapital: 25_000, BalanseratResultat: 270_000, AretsResultatEgetKapital: 90_000 },
          { Aktiekapital: 25_000, BalanseratResultat: 200_000, AretsResultatEgetKapital: 120_000 },
        ),
      }),
    )
    expect(input).toEqual({
      aktiekapital: { ib: 25_000, ub: 25_000 },
      balanseratResultat: { ib: 200_000, ub: 270_000 },
      aretsResultat: { ib: 120_000, ub: 90_000 },
      totalt: { ib: 345_000, ub: 385_000 },
      ovrigaPoster: { ib: 0, ub: 0 },
      balanserasINyRakning: 120_000,
      utdelning: 50_000,
      forandringAktiekapital: 0,
      ovrigForandringBalanserat: 0,
      aretsResultatRorelse: 90_000,
    })
  })

  it('no longer calls a fall in balanserat resultat that is not a dividend a dividend', () => {
    const current = year(
      [tb('2098', 200_000, 160_000), tb('2099', 0, 0)],
      [entry([['2098', 40_000, 0], ['1510', 0, 40_000]])],
    )
    const input = k2EquityTableInput(
      buildEquitySpecification({ posts: POSTS, current, previous: null, balanceSheet: balanceSheet({ BalanseratResultat: 160_000 }, null) }),
    )
    expect(input.utdelning).toBe(0)
    expect(input.ovrigForandringBalanserat).toBe(-40_000)
  })

  it('does not read an imported share capital as a nyemission in the first year in Accounted', () => {
    const current = year([tb('2081', 25_000, 25_000)], [])
    const input = k2EquityTableInput(
      buildEquitySpecification({ posts: POSTS, current, previous: null, balanceSheet: balanceSheet({ Aktiekapital: 25_000 }, null) }),
    )
    expect(input.forandringAktiekapital).toBe(0)
  })
})

describe('the first räkenskapsår: the share capital of the formation is in the opening balance', () => {
  const opened = (spec: ReturnType<typeof computeEquitySpecificationYear>) =>
    Object.fromEntries(spec.posts.map((p) => [p.concept, [p.opening, p.movements, p.closing]]))
  const compute = (tbRows: EquityYearInput['tbRows'], entries: EquityEntry[], overrides = {}, extra: Partial<EquityYearInput> = { firstYear: true }) =>
    computeEquitySpecificationYear(POSTS, year(tbRows, entries, extra), overrides)
  const formation = (extra: Partial<EquityEntry> = {}) => entry([['1930', 25_000, 0], ['2081', 0, 25_000]], extra)

  it('opens on it whatever day it was booked, and in no other year', () => {
    const rows = [tb('2081', 0, 25_000)]
    expect(opened(compute(rows, [formation({ entry_date: '2026-09-14' })]))).toEqual({ Aktiekapital: [25_000, {}, 25_000] })
    expect(opened(compute(rows, [formation()], {}, {}))).toEqual({ Aktiekapital: [0, { nyemission: 25_000 }, 25_000] })
  })

  it('takes the överkurs of the formation along, and every payment of the same day', () => {
    const entries = [
      entry([['1930', 40_000, 0], ['2081', 0, 12_500], ['2097', 0, 27_500]]),
      entry([['1930', 12_500, 0], ['2081', 0, 12_500]]),
    ]
    expect(opened(compute([tb('2081', 0, 25_000), tb('2097', 0, 27_500)], entries))).toEqual({
      Aktiekapital: [25_000, {}, 25_000],
      Overkursfond: [27_500, {}, 27_500],
    })
  })

  it('reads capital booked as ej registrerat and then registered as one formation, not a fondemission', () => {
    const entries = [
      entry([['1930', 25_000, 0], ['2082', 0, 25_000]], { entry_date: '2026-03-01' }),
      entry([['2082', 25_000, 0], ['2081', 0, 25_000]], { entry_date: '2026-03-08' }),
    ]
    expect(opened(compute([tb('2081', 0, 25_000), tb('2082', 0, 0)], entries))).toEqual({ Aktiekapital: [25_000, {}, 25_000] })
  })

  it('leaves a nyemission not yet registered, and an aktieägartillskott, among the changes of the year', () => {
    const entries = [
      formation(),
      entry([['1930', 10_000, 0], ['2093', 0, 10_000]]),
      entry([['1930', 50_000, 0], ['2082', 0, 50_000]], { entry_date: '2026-11-20' }),
    ]
    const after = {
      Aktiekapital: [25_000, {}, 25_000],
      EjRegistreratAktiekapital: [0, { nyemission: 50_000 }, 50_000],
      BalanseratResultat: [0, { aktieagartillskott: 10_000 }, 10_000],
    }
    const rows = [tb('2081', 0, 25_000), tb('2082', 0, 50_000), tb('2093', 0, 10_000)]
    expect(opened(compute(rows, entries))).toEqual(after)
    // The formation booked last, at the year's end: the pågående nyemission still is one.
    const late = [{ ...entries[0], entry_date: '2026-12-31' }, ...entries.slice(1)]
    expect(opened(compute(rows, late))).toEqual(after)
  })

  it('takes only the capital of a verifikat that also holds a tillskott, and leaves the later nyemission one', () => {
    const entries = [
      entry([['1930', 50_000, 0], ['2081', 0, 25_000], ['2093', 0, 25_000]]),
      entry([['1930', 75_000, 0], ['2081', 0, 75_000]], { entry_date: '2026-10-01' }),
    ]
    expect(opened(compute([tb('2081', 0, 100_000), tb('2093', 0, 25_000)], entries))).toEqual({
      Aktiekapital: [25_000, { nyemission: 75_000 }, 100_000],
      BalanseratResultat: [0, { aktieagartillskott: 25_000 }, 25_000],
    })
  })

  it('reads capital paid in parts as one formation: an aktiebolag never has less than the lowest aktiekapital', () => {
    const entries = [
      entry([['1930', 12_500, 0], ['2081', 0, 12_500]], { entry_date: '2026-03-10' }),
      entry([['1930', 12_500, 0], ['2081', 0, 12_500]], { entry_date: '2026-03-12' }),
      entry([['1930', 5_000, 0], ['2081', 0, 5_000]], { entry_date: '2026-10-01' }),
    ]
    expect(opened(compute([tb('2081', 0, 30_000)], entries))).toEqual({ Aktiekapital: [25_000, { nyemission: 5_000 }, 30_000] })
    // Still less than that at the year's end: none of it can be a nyemission.
    expect(opened(compute([tb('2081', 0, 12_500)], entries.slice(0, 1)))).toEqual({ Aktiekapital: [12_500, {}, 12_500] })
  })

  it('is complete once the lowest aktiekapital is booked: a later decrease does not make the next nyemission part of it', () => {
    const issue = (amount: number) => entry([['1930', amount, 0], ['2081', 0, amount]], { entry_date: '2026-10-01' })
    // A bank fee booked against 2081 by mistake: asked about, and the nyemission still one.
    const fee = compute([tb('2081', 0, 98_100)], [formation(), entry([['2081', 1_900, 0], ['1930', 0, 1_900]], { entry_date: '2026-03-10' }), issue(75_000)])
    expect(fee.posts[0]).toMatchObject({ opening: 25_000, movements: { nyemission: 75_000 }, closing: 98_100 })
    // A minskning that leaves less than that, before new shares are issued.
    const reduced = compute([tb('2081', 0, 50_000)], [
      entry([['1930', 100_000, 0], ['2081', 0, 100_000]]),
      entry([['2081', 90_000, 0], ['2890', 0, 90_000]], { entry_date: '2026-09-30' }),
      issue(40_000),
    ])
    expect(reduced.posts[0]).toMatchObject({ opening: 100_000, movements: { nyemission: 40_000 }, closing: 50_000 })
    // Three founders paying a third each, on three days.
    const thirds = [1, 2, 3].map((day) => entry([['1930', 8_333.33, 0], ['2081', 0, 8_333.33]], { entry_date: `2026-03-0${day}` }))
    expect(opened(compute([tb('2081', 0, 99_999.99)], [...thirds, issue(75_000)]))).toEqual({
      Aktiekapital: [24_999.99, { nyemission: 75_000 }, 99_999.99],
    })
  })

  it.each([
    ['with its storno', { reverses_id: 'wrong' }],
    ['by a verifikat of its own, as an import has it', {}],
  ])('reads past a booking that was taken back %s and made again', (_, link) => {
    const entries = [
      formation({ id: 'wrong', entry_date: '2026-03-10' }),
      entry([['2081', 25_000, 0], ['1930', 0, 25_000]], { entry_date: '2026-03-20', ...link }),
      formation({ entry_date: '2026-03-21' }),
      entry([['1930', 75_000, 0], ['2081', 0, 75_000]], { entry_date: '2026-10-01' }),
    ]
    const spec = compute([tb('2081', 0, 100_000)], entries)
    expect(opened(spec)).toEqual({ Aktiekapital: [25_000, { nyemission: 75_000 }, 100_000] })
    expect(spec.unclassified).toEqual([])
  })

  it('takes the capital out again with a verifikat reversed by hand that also held a tillskott', () => {
    const lines: Array<[string, number, number]> = [['1930', 50_000, 0], ['2081', 0, 25_000], ['2093', 0, 25_000]]
    const entries = [
      entry(lines, { entry_date: '2026-03-10' }),
      entry(lines.map(([account, debit, credit]) => [account, credit, debit]), { entry_date: '2026-03-20' }),
      entry(lines, { entry_date: '2026-03-21' }),
    ]
    const spec = compute([tb('2081', 0, 25_000), tb('2093', 0, 25_000)], entries)
    expect(opened(spec).Aktiekapital).toEqual([25_000, {}, 25_000])
    expect(spec.posts[1]).toMatchObject({ concept: 'BalanseratResultat', opening: 0, closing: 25_000 })
  })

  it('counts the capital once when the storno is dated after the verifikat that replaced it', () => {
    const entries = [
      formation({ id: 'wrong', entry_date: '2026-03-10' }),
      formation({ entry_date: '2026-03-10' }),
      entry([['2081', 25_000, 0], ['1930', 0, 25_000]], { entry_date: '2026-12-01', reverses_id: 'wrong' }),
    ]
    expect(opened(compute([tb('2081', 0, 25_000)], entries))).toEqual({ Aktiekapital: [25_000, {}, 25_000] })
  })

  it('moves nothing when the books already open on the capital', () => {
    const issue = entry([['1930', 50_000, 0], ['2081', 0, 50_000]])
    expect(opened(compute([tb('2081', 25_000, 75_000)], [issue]))).toEqual({ Aktiekapital: [25_000, { nyemission: 50_000 }, 75_000] })
  })

  it('keeps what the person says a verifikat is, without taking the next one for the formation', () => {
    const entries = [formation({ id: 'stated' }), entry([['1930', 75_000, 0], ['2081', 0, 75_000]], { entry_date: '2026-10-01' })]
    expect(opened(compute([tb('2081', 0, 100_000)], entries, { stated: 'nyemission' }))).toEqual({
      Aktiekapital: [0, { nyemission: 100_000 }, 100_000],
    })
  })
})

/** A year's movements per post, for the classification tests below. */
const movementsOf = (spec: { posts: Array<{ concept: string; movements: object }> }) =>
  Object.fromEntries(spec.posts.filter((p) => Object.keys(p.movements).length > 0).map((p) => [p.concept, p.movements]))

/** developmentFundLines: one year-end verifikat, 300 000 capitalised and 40 000 written off, on 2091. */
const developmentFundTransfer = (extra: Partial<EquityEntry> = {}) =>
  entry([['2091', 300_000, 0], ['2089', 0, 300_000], ['2089', 40_000, 0], ['2091', 0, 40_000]], { source_type: 'year_end', ...extra })

/** Part of aktiekapital (2081), bunden överkursfond (2087) and the uppskrivningsfond (2085) moved to balanserat resultat (2091). */
const boundDecreases = {
  tbRows: [tb('2081', 50_000, 45_000), tb('2087', 10_000, 8_000), tb('2085', 20_000, 19_000), tb('2091', 30_000, 38_000)],
  entries: () => [
    entry([['2081', 5_000, 0], ['2091', 0, 5_000]], { id: 'je-aktiekapital' }),
    entry([['2087', 2_000, 0], ['2091', 0, 2_000]], { id: 'je-overkursfond' }),
    entry([['2085', 1_000, 0], ['2091', 0, 1_000]], { id: 'je-uppskrivningsfond' }),
  ],
}

describe('K2 years read as before (pins: K2 output does not change)', () => {
  it('reads the development fund transfer as one omföring, net, on the reservfond K2 folds 2089 into', () => {
    const spec = computeEquitySpecificationYear(POSTS, year([tb('2089', 100_000, 360_000), tb('2091', 500_000, 240_000)], [developmentFundTransfer()]))
    expect(movementsOf(spec)).toEqual({ Reservfond: { omforing: 260_000 }, BalanseratResultat: { omforing: -260_000 } })
    expect(spec.unclassified).toEqual([])
  })

  it('reads a transfer to the reservfond as an omföring', () => {
    const spec = computeEquitySpecificationYear(POSTS, year([tb('2086', 0, 10_000), tb('2098', 100_000, 90_000)], [entry([['2098', 10_000, 0], ['2086', 0, 10_000]])]))
    expect(movementsOf(spec)).toEqual({ Reservfond: { omforing: 10_000 }, BalanseratResultat: { omforing: -10_000 } })
  })

  it('leaves an uppskrivning booked with its deferred tax, and the tax booked on its own, for the user', () => {
    const revaluation = entry([['1110', 1_000_000, 0], ['2085', 0, 794_000], ['2240', 0, 206_000]])
    const taxOnly = entry([['2085', 2_060, 0], ['2240', 0, 2_060]])
    const spec = computeEquitySpecificationYear(POSTS, year([tb('2085', 0, 791_940)], [revaluation, taxOnly]))
    expect(movementsOf(spec)).toEqual({ Uppskrivningsfond: { ovrigt: 791_940 } })
    expect(spec.unclassified).toHaveLength(2)
  })

  it('reads a transfer from the reservfond to balanserat resultat as an omföring, and lists nothing to state as täckning av förlust', () => {
    const fromReserve = entry([['2086', 4_000, 0], ['2091', 0, 4_000]])
    const spec = computeEquitySpecificationYear(POSTS, year([tb('2086', 20_000, 16_000), tb('2091', -40_000, -36_000)], [fromReserve]))
    expect(movementsOf(spec)).toEqual({ Reservfond: { omforing: -4_000 }, BalanseratResultat: { omforing: 4_000 } })
    expect(spec).not.toHaveProperty('loss_cover_transfers')
  })

  it('reads a decrease of aktiekapital, bunden överkursfond or the uppskrivningsfond to balanserat resultat as an omföring', () => {
    const spec = computeEquitySpecificationYear(POSTS, year(boundDecreases.tbRows, boundDecreases.entries()))
    expect(movementsOf(spec)).toEqual({
      Aktiekapital: { omforing: -5_000 },
      OverkursfondBunden: { omforing: -2_000 },
      Uppskrivningsfond: { omforing: -1_000 },
      BalanseratResultat: { omforing: 8_000 },
    })
    expect(spec).not.toHaveProperty('loss_cover_transfers')
  })

  it('prints an omföring with the general label among the K2 labels', () => {
    const spec = buildEquitySpecification({
      posts: POSTS,
      current: year([tb('2089', 100_000, 360_000), tb('2091', 500_000, 240_000)], [developmentFundTransfer()]),
      previous: null,
      balanceSheet: balanceSheet({ Reservfond: 360_000, BalanseratResultat: 240_000 }, null),
      rowLabels: 'k2',
    })
    expect(spec.kinds).toEqual(['omforing'])
    expect(equitySpecificationTable(spec.current, 'k2').rows.map((r) => r.label)).toEqual([
      'Belopp vid årets ingång',
      'Omföring mellan poster i eget kapital',
      'Belopp vid årets utgång',
    ])
  })
})

describe('K3 years: the rows K3\'s eget kapital matrix has of its own', () => {
  const K3_POSTS = k3EquityPosts('aktiebolag')
  const k3Year = (tbRows: EquityYearInput['tbRows'], entries: EquityEntry[], overrides: Record<string, EquityMovementKind> = {}) =>
    computeEquitySpecificationYear(K3_POSTS, year(tbRows, entries), overrides, [], 'k3')

  it('shows the year-end development fund transfer as aktivering and upplösning, gross (ÅRL 4 kap. 2 och 8 §§)', () => {
    const spec = k3Year([tb('2089', 100_000, 360_000), tb('2091', 500_000, 240_000)], [developmentFundTransfer()])
    expect(movementsOf(spec)).toEqual({
      FondUtvecklingsutgifter: { aktivering_utvecklingsutgifter: 300_000, upplosning_fond_utvecklingsutgifter: -40_000 },
      BalanseratResultat: { aktivering_utvecklingsutgifter: -300_000, upplosning_fond_utvecklingsutgifter: 40_000 },
    })
    expect(spec.totals.movements).toEqual({})
    expect(spec.unclassified).toEqual([])
  })

  it('reads a one-way transfer net, with fri överkursfond as a source of aktivering', () => {
    const toFund = k3Year([tb('2089', 0, 50_000), tb('2097', 80_000, 30_000)], [entry([['2097', 50_000, 0], ['2089', 0, 50_000]])])
    expect(movementsOf(toFund)).toEqual({
      FondUtvecklingsutgifter: { aktivering_utvecklingsutgifter: 50_000 },
      Overkursfond: { aktivering_utvecklingsutgifter: -50_000 },
    })
    const back = k3Year([tb('2089', 50_000, 20_000), tb('2091', 0, 30_000)], [entry([['2089', 30_000, 0], ['2091', 0, 30_000]])])
    expect(movementsOf(back)).toEqual({
      FondUtvecklingsutgifter: { upplosning_fond_utvecklingsutgifter: -30_000 },
      BalanseratResultat: { upplosning_fond_utvecklingsutgifter: 30_000 },
    })
  })

  it('shows the reservfond against fritt eget kapital as Förändring av reservfond, and a covered loss when the user says so', () => {
    const toFund = entry([['2098', 10_000, 0], ['2086', 0, 10_000]])
    const fromFund = entry([['2086', 4_000, 0], ['2098', 0, 4_000]], { id: 'je-tackning' })
    const tbRows = [tb('2086', 0, 6_000), tb('2098', 100_000, 94_000)]
    expect(movementsOf(k3Year(tbRows, [toFund, fromFund]))).toEqual({
      Reservfond: { forandring_reservfond: 6_000 },
      BalanseratResultat: { forandring_reservfond: -6_000 },
    })
    const covered = k3Year(tbRows, [toFund, fromFund], { 'je-tackning': 'tackning_forlust' })
    expect(movementsOf(covered)).toEqual({
      Reservfond: { forandring_reservfond: 10_000, tackning_forlust: -4_000 },
      BalanseratResultat: { forandring_reservfond: -10_000, tackning_forlust: 4_000 },
    })
    expect(covered.user_classified?.map((e) => e.kind)).toEqual(['tackning_forlust'])
  })

  it('shows a decrease of aktiekapital, bunden överkursfond or the uppskrivningsfond to balanserat resultat on the matrix\'s own row (K3 ÅR rows 16, 18, 25)', () => {
    const spec = k3Year(boundDecreases.tbRows, boundDecreases.entries())
    expect(movementsOf(spec)).toEqual({
      Aktiekapital: { minskning_aktiekapital: -5_000 },
      OverkursfondBunden: { minskning_bunden_overkursfond: -2_000 },
      Uppskrivningsfond: { upplosning_uppskrivningsfond: -1_000 },
      BalanseratResultat: { minskning_aktiekapital: 5_000, minskning_bunden_overkursfond: 2_000, upplosning_uppskrivningsfond: 1_000 },
    })
    expect(spec.totals.movements).toEqual({})
    expect(spec.unclassified).toEqual([])
    // Row 19, Täckning av förlust, takes the same transfers: the user may state it.
    expect(spec.loss_cover_transfers?.map((t) => [t.journal_entry_id, t.default_kinds])).toEqual([
      ['je-aktiekapital', ['minskning_aktiekapital']],
      ['je-overkursfond', ['minskning_bunden_overkursfond']],
      ['je-uppskrivningsfond', ['upplosning_uppskrivningsfond']],
    ])
    const covered = k3Year(boundDecreases.tbRows, boundDecreases.entries(), { 'je-aktiekapital': 'tackning_forlust' })
    expect(movementsOf(covered)).toMatchObject({
      Aktiekapital: { tackning_forlust: -5_000 },
      BalanseratResultat: { tackning_forlust: 5_000, minskning_bunden_overkursfond: 2_000, upplosning_uppskrivningsfond: 1_000 },
    })
  })

  it('leaves a decrease of those posts as an omföring where the matrix\'s rows have no cell: to fri överkursfond or to Årets resultat', () => {
    const spec = k3Year(
      [tb('2081', 50_000, 45_000), tb('2087', 10_000, 8_000), tb('2097', 0, 2_000), tb('2099', 0, 5_000)],
      [entry([['2087', 2_000, 0], ['2097', 0, 2_000]]), entry([['2081', 5_000, 0], ['2099', 0, 5_000]])],
    )
    expect(movementsOf(spec)).toEqual({
      Aktiekapital: { omforing: -5_000 },
      OverkursfondBunden: { omforing: -2_000 },
      Overkursfond: { omforing: 2_000 },
      AretsResultatEgetKapital: { omforing: 5_000 },
    })
  })

  describe('täckning av förlust, which the books cannot show (ÅRL 4 kap. 7 § första stycket 2, 8 §)', () => {
    const fromReserve = entry([['2086', 4_000, 0], ['2091', 0, 4_000]], { id: 'je-reservfond' })
    const fromFund = entry([['2089', 3_000, 0], ['2091', 0, 3_000]], { id: 'je-fond' })
    const fromOthers = entry(
      [['2081', 1_000, 0], ['2087', 2_000, 0], ['2085', 500, 0], ['2097', 1_500, 0], ['2091', 0, 5_000]],
      { id: 'je-ovriga' },
    )
    const toReserve = entry([['2091', 1_000, 0], ['2086', 0, 1_000]], { id: 'je-till-reservfond', voucher: 'A7' })
    const toResult = entry([['2086', 700, 0], ['2099', 0, 700]], { id: 'je-till-arets' })
    const entries = [fromReserve, fromFund, fromOthers, toReserve, toResult]
    const tbRows = [
      tb('2081', 50_000, 49_000),
      tb('2085', 10_000, 9_500),
      tb('2086', 20_000, 16_300),
      tb('2087', 5_000, 3_000),
      tb('2089', 10_000, 7_000),
      tb('2097', 4_000, 2_500),
      tb('2091', -40_000, -29_000),
      tb('2099', 0, 700),
    ]
    const ties = (spec: ReturnType<typeof k3Year>) =>
      spec.posts.every((p) => p.opening + Object.values(p.movements).reduce((a, b) => a + b, 0) === p.closing && !('ovrigt' in p.movements))

    it('lists every transfer from bundet eget kapital or fri överkursfond to balanserat resultat, read as booked', () => {
      const spec = k3Year(tbRows, entries)
      expect(spec.loss_cover_transfers?.map((t) => [t.journal_entry_id, t.amount, t.concepts, t.default_kinds])).toEqual([
        ['je-reservfond', 4_000, ['Reservfond'], ['forandring_reservfond']],
        ['je-fond', 3_000, ['FondUtvecklingsutgifter'], ['upplosning_fond_utvecklingsutgifter']],
        [
          'je-ovriga',
          5_000,
          ['Aktiekapital', 'OverkursfondBunden', 'Uppskrivningsfond', 'Overkursfond'],
          // The matrix's own rows for the bound posts; fri överkursfond's part stays an omföring.
          ['minskning_aktiekapital', 'minskning_bunden_overkursfond', 'upplosning_uppskrivningsfond', 'omforing'],
        ],
      ])
      expect(spec.totals.movements).not.toHaveProperty('tackning_forlust')
      expect(ties(spec)).toBe(true)
    })

    it('shows them as täckning av förlust once the user says so, and the closing balances still tie', () => {
      const chosen = { 'je-reservfond': 'tackning_forlust', 'je-fond': 'tackning_forlust', 'je-ovriga': 'tackning_forlust' } as const
      const spec = k3Year(tbRows, entries, chosen)
      expect(movementsOf(spec)).toEqual({
        Aktiekapital: { tackning_forlust: -1_000 },
        OverkursfondBunden: { tackning_forlust: -2_000 },
        Uppskrivningsfond: { tackning_forlust: -500 },
        Reservfond: { tackning_forlust: -4_000, forandring_reservfond: 300 },
        FondUtvecklingsutgifter: { tackning_forlust: -3_000 },
        Overkursfond: { tackning_forlust: -1_500 },
        BalanseratResultat: { tackning_forlust: 12_000, forandring_reservfond: -1_000 },
        AretsResultatEgetKapital: { forandring_reservfond: 700 },
      })
      expect(ties(spec)).toBe(true)
      expect(spec.user_classified?.map((e) => [e.journal_entry_id, e.kind])).toEqual([
        ['je-reservfond', 'tackning_forlust'],
        ['je-fond', 'tackning_forlust'],
        ['je-ovriga', 'tackning_forlust'],
      ])
      // Still listed, with what the ledger reads them as, so the choice can be taken back.
      expect(spec.loss_cover_transfers?.map((t) => t.default_kinds)).toEqual([
        ['forandring_reservfond'],
        ['upplosning_fond_utvecklingsutgifter'],
        ['minskning_aktiekapital', 'minskning_bunden_overkursfond', 'upplosning_uppskrivningsfond', 'omforing'],
      ])
    })

    it('takes the editor\'s choice to the K3 document as the matrix\'s row, ties, and takes it back', () => {
      const balance = balanceSheet(
        {
          Aktiekapital: 49_000,
          OverkursfondBunden: 3_000,
          Uppskrivningsfond: 9_500,
          Reservfond: 16_300,
          FondUtvecklingsutgifter: 7_000,
          Overkursfond: 2_500,
          BalanseratResultat: -29_000,
          AretsResultatEgetKapital: 700,
        },
        null,
      )
      const build = (overrides: Record<string, EquityMovementKind>) =>
        buildEquitySpecification({ posts: K3_POSTS, current: year(tbRows, entries), previous: null, balanceSheet: balance, overrides, rowLabels: 'k3' })

      const { lossCover } = equityEditorEntries(build({}).current, {})
      expect(lossCover.map((t) => t.journal_entry_id)).toEqual(['je-reservfond', 'je-fond', 'je-ovriga'])
      const draft = withLossCoverChoice({}, 'je-reservfond', 'tackning_forlust')
      const patch = equityOverridesPatch({}, draft)
      expect(patch).toEqual({ 'je-reservfond': 'tackning_forlust' })

      const covered = build({ 'je-reservfond': 'tackning_forlust' })
      expect(covered.integrity_issues).toEqual([])
      expect(ties(covered.current)).toBe(true)
      expect(covered.kinds).toContain('tackning_forlust')

      const entryPoint = getEntryPoint('k3-ab-risbs-2021-10-31')
      const registry = getRegistry(entryPoint.registryId)
      const writer = new FactWriter(entryPoint, registry, '556999-9997')
      writer.addDurationContext('period0', '2026-01-01', '2026-12-31')
      writer.addInstantContext('balans0', '2026-12-31')
      writer.addInstantContext('balans1', '2025-12-31')
      const equity = k3EquityFromSpecification(covered, balance.br)
      const warnings: string[] = []
      const table = renderEquityTable(writer, registry, equity, equity.posts, { period: 'period0', opening: 'balans1', closing: 'balans0' }, warnings)
      const fact = (name: string) => new RegExp(`name="se-gen-base:${name}"[^>]*>([^<]*)<`).exec(table)?.[1].replace(/\s/g, '')
      expect(fact('ForandringEgetKapitalReservfondTackningForlust')).toBe('4000')
      expect(fact('ForandringEgetKapitalBalanseratResultatTackningForlust')).toBe('4000')
      expect(fact('ForandringEgetKapitalTotaltTackningForlust')).toBe('0')
      // je-ovriga: the bound posts' decreases on the matrix's own rows, tagged;
      // what is left, fri överkursfond to balanserat resultat, is an omföring
      // with no concept of its own, as before.
      expect(fact('ForandringEgetKapitalAktiekapitalOverforingFrittEgetKapitalAterbetalningAktieagare')).toBe('1000')
      expect(fact('ForandringEgetKapitalBundenOverkursfondMinskningBundenOverskursfond')).toBe('2000')
      expect(fact('ForandringEgetKapitalUppskrivningsfondUpplosningUppskrivningsfond')).toBe('500')
      expect(warnings).toEqual([
        'Förändringar i eget kapital: Omföring mellan poster i eget kapital (Fri överkursfond), Omföring mellan poster i eget kapital (Balanserat resultat), Omföring mellan poster i eget kapital (totalt) har inget eget begrepp i taxonomin och lämnas otaggade: granska raderna innan inlämning.',
      ])

      // Back to as booked: the classification is removed and the transfer reads as booked again.
      const saved = { 'je-reservfond': 'tackning_forlust' } as const
      expect(equityOverridesPatch(saved, withLossCoverChoice(draft, 'je-reservfond', 'as_booked'))).toEqual({ 'je-reservfond': null })
      expect(build({}).kinds).not.toContain('tackning_forlust')
    })

    it('lists neither a storno nor the year-end development fund transfer that also credits the fund', () => {
      const allocation = entry([['2091', 2_000, 0], ['2086', 0, 2_000]], { id: 'je-avsattning', entry_date: '2026-02-01' })
      const storno = entry([['2086', 2_000, 0], ['2091', 0, 2_000]], { id: 'je-storno', voucher: 'A12', reverses_id: 'je-avsattning', source_type: 'storno' })
      const yearEnd = entry([['2091', 10_000, 0], ['2089', 0, 10_000], ['2089', 40_000, 0], ['2091', 0, 40_000]], { source_type: 'year_end' })
      const rows = [tb('2086', 20_000, 20_000), tb('2089', 100_000, 70_000), tb('2091', -40_000, -10_000)]
      const warnings: string[] = []
      const spec = computeEquitySpecificationYear(K3_POSTS, year(rows, [allocation, storno, yearEnd]), { 'je-storno': 'tackning_forlust' }, warnings, 'k3')
      expect(spec).not.toHaveProperty('loss_cover_transfers')
      expect(movementsOf(spec)).toEqual({
        FondUtvecklingsutgifter: { aktivering_utvecklingsutgifter: 10_000, upplosning_fond_utvecklingsutgifter: -40_000 },
        BalanseratResultat: { aktivering_utvecklingsutgifter: -10_000, upplosning_fond_utvecklingsutgifter: 40_000 },
      })
      expect(warnings).toEqual([
        'Verifikat A12 (2026-03-01) kan inte redovisas som täckning av förlust: det är en storno, en rättelse av ett annat verifikat. Verifikatet visas som bokfört.',
      ])
    })

    it('refuses täckning av förlust for any other verifikat, with a warning that says why', () => {
      const warnings: string[] = []
      const spec = computeEquitySpecificationYear(
        K3_POSTS,
        year(tbRows, entries),
        { 'je-till-reservfond': 'tackning_forlust' },
        warnings,
        'k3',
      )
      expect(spec.posts.find((p) => p.concept === 'Reservfond')?.movements).toEqual({ forandring_reservfond: -3_700 })
      expect(spec.user_classified).toBeUndefined()
      expect(warnings).toEqual([
        'Verifikat A7 (2026-03-01) kan inte redovisas som täckning av förlust: raden Täckning av förlust i K3-taxonomins förändringar i eget kapital visar bara en minskning av aktiekapital, bunden överkursfond, uppskrivningsfond, reservfond, fond för utvecklingsutgifter eller fri överkursfond som förs till balanserat resultat. Verifikatet visas som bokfört.',
      ])
    })
  })

  it('refuses a skatteeffekt that lowers fri överkursfond: the matrix cell takes increases only', () => {
    const lowers = entry([['2097', 1_000, 0], ['2240', 0, 1_000]], { id: 'je-lowers', voucher: 'A8' })
    const raises = entry([['2240', 600, 0], ['2097', 0, 600]], { id: 'je-raises', voucher: 'A9' })
    const warnings: string[] = []
    const spec = computeEquitySpecificationYear(
      K3_POSTS,
      year([tb('2097', 10_000, 9_600)], [lowers, raises]),
      { 'je-lowers': 'skatteeffekt', 'je-raises': 'skatteeffekt' },
      warnings,
      'k3',
    )
    expect(movementsOf(spec)).toEqual({ Overkursfond: { ovrigt: -1_000, skatteeffekt: 600 } })
    expect(spec.unclassified.map((e) => e.journal_entry_id)).toEqual(['je-lowers'])
    expect(spec.user_classified?.map((e) => e.journal_entry_id)).toEqual(['je-raises'])
    expect(warnings[0]).toBe(
      'Verifikat A8 (2026-03-01) kan inte redovisas som skatteeffekt: det minskar fri överkursfond, och raden Skatteeffekt i K3-taxonomins förändringar i eget kapital tar bara en ökning av fri överkursfond. Verifikatet visas som bokfört.',
    )
  })

  it('keeps the deferred tax on an uppskrivning and a fair value change as Skatteeffekt (K3 6.3, 29.22)', () => {
    const revaluation = entry([['1110', 1_000_000, 0], ['2085', 0, 794_000], ['2240', 0, 206_000]])
    const taxOnly = entry([['2085', 2_060, 0], ['2240', 0, 2_060]])
    const fairValue = entry([['1350', 100_000, 0], ['2096', 0, 79_400], ['2240', 0, 20_600]])
    const spec = k3Year([tb('2085', 0, 791_940), tb('2096', 0, 79_400)], [revaluation, taxOnly, fairValue])
    expect(movementsOf(spec)).toEqual({
      Uppskrivningsfond: { uppskrivning: 1_000_000, skatteeffekt: -208_060 },
      FondVerkligtVarde: { verkligt_varde: 100_000, skatteeffekt: -20_600 },
    })
    expect(spec.unclassified).toEqual([])
  })

  it('leaves balanserat resultat booked against deferred tax for the user when the books record no kind for it', () => {
    const booked = entry([['2091', 50_000, 0], ['2240', 0, 50_000]], { source_type: 'system' })
    const spec = k3Year([tb('2091', 200_000, 150_000)], [booked])
    expect(movementsOf(spec)).toEqual({ BalanseratResultat: { ovrigt: -50_000 } })
    expect(spec.unclassified).toHaveLength(1)
  })

  describe('the transition to K3 (K3 35.11: the differences go directly against equity in the opening balance)', () => {
    const transitionVoucher = (extra: Partial<EquityEntry> = {}): EquityEntry => ({
      ...entry([['2091', 50_000, 0], ['2240', 0, 50_000]], { id: 'je-k3', source_type: 'system', entry_date: '2026-01-01' }),
      recorded_kind: 'andrad_redovisningsprincip',
      ...extra,
    })

    it('reads its voucher as Effekt av byte av redovisningsprincip, whatever the user chose', () => {
      const spec = k3Year([tb('2091', 200_000, 150_000)], [transitionVoucher()], { 'je-k3': 'rattelse_av_fel' })
      expect(movementsOf(spec)).toEqual({ BalanseratResultat: { andrad_redovisningsprincip: -50_000 } })
      expect(spec.unclassified).toEqual([])
      expect(spec.user_classified).toBeUndefined()
      expect(spec.totals.movements).toEqual({ andrad_redovisningsprincip: -50_000 })
    })

    it('nets a storno of the voucher on the same row, never leaving it for the user', () => {
      const storno = entry([['2091', 0, 50_000], ['2240', 50_000, 0]], {
        id: 'je-k3-storno',
        reverses_id: 'je-k3',
        source_type: 'storno',
        entry_date: '2026-03-01',
      })
      const spec = k3Year([tb('2091', 200_000, 200_000)], [storno, transitionVoucher()])
      expect(movementsOf(spec)).toEqual({})
      expect(spec.unclassified).toEqual([])
    })

    it('nets the storno on the same row also when a choice is saved on both, in the comparison column too', () => {
      // Chosen while the pair was unclassified, before the books recorded the voucher's kind.
      const storno = entry([['2091', 0, 50_000], ['2240', 50_000, 0]], {
        id: 'je-k3-storno',
        reverses_id: 'je-k3',
        source_type: 'storno',
        entry_date: '2026-03-01',
      })
      const chosen: Record<string, EquityMovementKind> = {
        'je-k3': 'ovriga_direkt_mot_eget_kapital',
        'je-k3-storno': 'ovriga_direkt_mot_eget_kapital',
      }
      const spec = k3Year([tb('2091', 200_000, 200_000)], [storno, transitionVoucher()], chosen)
      expect(movementsOf(spec)).toEqual({})
      expect(spec.unclassified).toEqual([])
      expect(spec.user_classified).toBeUndefined()

      const built = buildEquitySpecification({
        posts: K3_POSTS,
        current: year([tb('2091', 200_000, 200_000)], [], {
          fiscal_period_id: 'fp-2027',
          name: '2027',
          period_start: '2027-01-01',
          period_end: '2027-12-31',
        }),
        previous: year([tb('2091', 200_000, 200_000)], [storno, transitionVoucher()]),
        balanceSheet: balanceSheet({ BalanseratResultat: 200_000 }, { BalanseratResultat: 200_000 }),
        overrides: chosen,
        rowLabels: 'k3',
      })
      expect(built.integrity_issues).toEqual([])
      expect(movementsOf(built.previous!)).toEqual({})
      expect(built.kinds).toEqual([])
    })

    it('keeps the choice saved on the storno of a verifikat whose kind the books do not record', () => {
      const original = entry([['2091', 50_000, 0], ['2240', 0, 50_000]], { id: 'je-hand' })
      const storno = entry([['2091', 0, 50_000], ['2240', 50_000, 0]], { id: 'je-hand-storno', reverses_id: 'je-hand', source_type: 'storno' })
      const spec = k3Year([tb('2091', 200_000, 200_000)], [storno, original], {
        'je-hand': 'ovriga_direkt_mot_eget_kapital',
        'je-hand-storno': 'ovriga_direkt_mot_eget_kapital',
      })
      expect(movementsOf(spec)).toEqual({})
      expect(spec.user_classified?.map((entry) => entry.journal_entry_id)).toEqual(['je-hand', 'je-hand-storno'])
    })

    it('shows the rows of the matrix for it, as the K3 document tags them', () => {
      const tbRows = [tb('2081', 25_000, 25_000), tb('2091', 200_000, 150_000)]
      const built = buildEquitySpecification({
        posts: K3_POSTS,
        current: year(tbRows, [transitionVoucher()]),
        previous: null,
        balanceSheet: balanceSheet({ Aktiekapital: 25_000, BalanseratResultat: 150_000 }, null),
        rowLabels: 'k3',
      })
      expect(built.kinds).toEqual(['andrad_redovisningsprincip'])
      expect(built.integrity_issues).toEqual([])
      expect(equitySpecificationIssues(built, balanceSheet({ Aktiekapital: 25_000, BalanseratResultat: 150_000 }, null))).toEqual([])
      const table = equitySpecificationTable(built.current, 'k3')
      expect(table.rows.map((row) => row.label)).toEqual([
        'Ingående balans',
        'Justering av ingående balans',
        'Effekt av byte av redovisningsprincip',
        'Justerad ingående balans',
        'Utgående balans',
      ])
      const adjusted = table.rows.find((row) => row.key === 'adjusted_opening')
      expect(Object.fromEntries(table.columns.map((column, index) => [column.concept, adjusted?.cells[index]]))).toEqual({
        Aktiekapital: 25_000,
        BalanseratResultat: 150_000,
      })
      expect(adjusted?.total).toBe(175_000)
    })
  })

  it('undoes a storno of the development fund transfer row by row', () => {
    const original = developmentFundTransfer({ id: 'je-fund' })
    const storno = entry(
      [['2091', 0, 300_000], ['2089', 300_000, 0], ['2089', 0, 40_000], ['2091', 40_000, 0]],
      { id: 'je-fund-storno', reverses_id: 'je-fund', source_type: 'storno' },
    )
    const spec = k3Year([tb('2089', 100_000, 100_000), tb('2091', 500_000, 500_000)], [storno, original])
    expect(movementsOf(spec)).toEqual({})
    expect(spec.totals.movements).toEqual({})
  })

  it('takes a K3 kind the user chose only on a K3 year', () => {
    const entries = [entry([['2091', 40_000, 0], ['2240', 0, 40_000]], { id: 'je-skatt' })]
    const tbRows = [tb('2091', 100_000, 60_000)]
    const k2 = computeEquitySpecificationYear(POSTS, year(tbRows, entries), { 'je-skatt': 'skatteeffekt' })
    expect(k2.totals.movements).toEqual({ ovrigt: -40_000 })
    expect(k2.user_classified).toBeUndefined()
    expect(k3Year(tbRows, entries, { 'je-skatt': 'skatteeffekt' }).totals.movements).toEqual({ skatteeffekt: -40_000 })
  })

  it('carries the user\'s comment, trimmed, and nothing when there is none', () => {
    const base = {
      posts: K3_POSTS,
      current: year([tb('2091', 100_000, 100_000)], []),
      previous: null,
      balanceSheet: balanceSheet({ BalanseratResultat: 100_000 }, null),
      rowLabels: 'k3' as const,
    }
    expect(buildEquitySpecification({ ...base, comment: '  Fonden avser eget utvecklingsarbete.\n' }).comment).toBe('Fonden avser eget utvecklingsarbete.')
    expect(buildEquitySpecification({ ...base, comment: '   ' })).not.toHaveProperty('comment')
    expect(buildEquitySpecification({ ...base, comment: null })).not.toHaveProperty('comment')
    expect(buildEquitySpecification(base)).not.toHaveProperty('comment')
  })

  it('names the specification\'s rows as K3\'s matrix does, in its order', () => {
    const spec = buildEquitySpecification({
      posts: K3_POSTS,
      current: year(
        [tb('2089', 100_000, 360_000), tb('2091', 500_000, 360_000), tb('2099', 120_000, 90_000)],
        [
          entry([['2099', 120_000, 0], ['2091', 0, 120_000]]),
          developmentFundTransfer(),
          entry([['8999', 90_000, 0], ['2099', 0, 90_000]], { source_type: 'year_end' }),
        ],
      ),
      previous: null,
      balanceSheet: balanceSheet({ FondUtvecklingsutgifter: 360_000, BalanseratResultat: 360_000, AretsResultatEgetKapital: 90_000 }, null),
      rowLabels: 'k3',
    })
    expect(spec.row_labels).toBe('k3')
    expect(spec.kinds).toEqual(['resultatdisposition', 'aktivering_utvecklingsutgifter', 'upplosning_fond_utvecklingsutgifter', 'arets_resultat'])
    expect(equitySpecificationTable(spec.current, 'k3').rows.map((r) => r.label)).toEqual([
      'Ingående balans',
      'Balanseras i ny räkning',
      'Aktivering av utvecklingsutgifter',
      'Upplösning av fond för utvecklingsutgifter',
      'Årets resultat',
      'Utgående balans',
    ])
  })

  it('prints a decrease of a bound post to balanserat resultat on the matrix\'s row, in its order, the transfer tying to 0', () => {
    const spec = buildEquitySpecification({
      posts: K3_POSTS,
      current: year(
        [...boundDecreases.tbRows.filter((row) => row.account_number !== '2091'), tb('2086', 0, 3_000), tb('2091', 30_000, 35_000)],
        [...boundDecreases.entries(), entry([['2091', 3_000, 0], ['2086', 0, 3_000]])],
      ),
      previous: null,
      balanceSheet: balanceSheet(
        { Aktiekapital: 45_000, OverkursfondBunden: 8_000, Uppskrivningsfond: 19_000, Reservfond: 3_000, BalanseratResultat: 35_000 },
        null,
      ),
      rowLabels: 'k3',
    })
    expect(spec.integrity_issues).toEqual([])
    expect(equitySpecificationTable(spec.current, 'k3').rows.map((r) => [r.label, r.total])).toEqual([
      ['Ingående balans', 110_000],
      ['Minskning av aktiekapital', 0],
      ['Förändring av reservfond', 0],
      ['Minskning av bunden överkursfond', 0],
      ['Upplösning av uppskrivningsfond', 0],
      ['Utgående balans', 110_000],
    ])
  })
})

describe('K3: a comparison year read from an SIE balance file (no verifikat in the books)', () => {
  const K3_POSTS = k3EquityPosts('aktiebolag')
  // 2025 came in as a balance file: Aktiekapital 20 000 to 25 000 (a nyemission
  // of 5 000), Balanserat resultat 40 000 to 60 000 (2024's result of 25 000
  // balanced in ny räkning, a dividend of 10 000, an aktieägartillskott of
  // 5 000), Årets resultat 25 000 to 40 000 (closed in the source system: the
  // year's result of 40 000 on 2099). The file's #RES gives both results.
  const previousTb = [tb('2081', 20_000, 25_000), tb('2091', 40_000, 60_000), tb('2099', 25_000, 40_000)]
  const previousYear = (extra: Partial<EquityYearInput> = {}) =>
    year(previousTb, [], {
      fiscal_period_id: 'fp-2025',
      name: '2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      balanceFile: { result: 40_000, previousResult: 25_000 },
      ...extra,
    })
  const current = year(
    [tb('2081', 25_000, 25_000), tb('2091', 60_000, 100_000), tb('2099', 40_000, 30_000)],
    [
      entry([['2099', 40_000, 0], ['2091', 0, 40_000]]),
      entry([['8999', 30_000, 0], ['2099', 0, 30_000]], { source_type: 'year_end' }),
    ],
  )
  const mapping = balanceSheet(
    { Aktiekapital: 25_000, BalanseratResultat: 100_000, AretsResultatEgetKapital: 30_000 },
    { Aktiekapital: 25_000, BalanseratResultat: 60_000, AretsResultatEgetKapital: 40_000 },
  )
  const build = (extra: Partial<Parameters<typeof buildEquitySpecification>[0]> = {}) =>
    buildEquitySpecification({
      posts: K3_POSTS,
      current,
      previous: previousYear(),
      balanceSheet: mapping,
      rowLabels: 'k3',
      placement: 'separate_statement',
      ...extra,
    })
  const STATED = {
    Aktiekapital: { nyemission: 5_000 },
    BalanseratResultat: { utdelning: -10_000, aktieagartillskott: 5_000 },
  }

  it("derives the year's result and the disposition of last year's from the file, and leaves the rest as Övriga förändringar", () => {
    const spec = build()
    expect(movementsOf(spec.previous!)).toEqual({
      Aktiekapital: { ovrigt: 5_000 },
      BalanseratResultat: { resultatdisposition: 25_000, ovrigt: -5_000 },
      AretsResultatEgetKapital: { resultatdisposition: -25_000, arets_resultat: 40_000 },
    })
    // What the file does not show, per post, for the user to state.
    expect(spec.previous!.balance_file).toEqual({
      posts: [
        { concept: 'Aktiekapital', label: 'Aktiekapital', unexplained: 5_000, unexplained_exact: 5_000 },
        { concept: 'BalanseratResultat', label: 'Balanserat resultat', unexplained: -5_000, unexplained_exact: -5_000 },
      ],
    })
    expect(spec.current.balance_file).toBeUndefined()
    // An issue per post with the amount and how to state it; no warning that asks for verifikat the year cannot have.
    const remediation =
      'Ange vad förändringen bestod av, till exempel utdelning, aktieägartillskott eller nyemission, under K3-upplysningarna: Jämförelseårets förändringar i eget kapital.'
    expect(balanceFileEquityIssues(spec)).toEqual([
      {
        code: 'AR-K3-EQUITY-PREVIOUS-YEAR-UNSTATED',
        message: 'Aktiekapital (2025): 5 000 kr av årets förändring framgår inte av SIE-filen, som bara har årets saldon, och visas som Övriga förändringar.',
        remediation,
      },
      {
        code: 'AR-K3-EQUITY-PREVIOUS-YEAR-UNSTATED',
        message: 'Balanserat resultat (2025): −5 000 kr av årets förändring framgår inte av SIE-filen, som bara har årets saldon, och visas som Övriga förändringar.',
        remediation,
      },
    ])
    expect(spec.warnings).toEqual([])
    expect(spec.integrity_issues).toEqual([])
    expect(equitySpecificationIssues(spec, mapping)).toEqual([])
  })

  it('shows the movements the user stated in place of Övriga förändringar when each post ties', () => {
    const spec = build({ previousYearMovements: STATED })
    expect(movementsOf(spec.previous!)).toEqual({
      Aktiekapital: { nyemission: 5_000 },
      BalanseratResultat: { resultatdisposition: 25_000, utdelning: -10_000, aktieagartillskott: 5_000 },
      AretsResultatEgetKapital: { resultatdisposition: -25_000, arets_resultat: 40_000 },
    })
    // Each post still runs from its opening to the balance sheet's closing.
    for (const post of spec.previous!.posts) {
      const moved = Object.values(post.movements).reduce((sum, amount) => sum + (amount ?? 0), 0)
      expect(post.opening + moved).toBe(post.closing)
    }
    expect(spec.previous!.totals.movements).toEqual({ nyemission: 5_000, utdelning: -10_000, aktieagartillskott: 5_000, arets_resultat: 40_000 })
    // What the file does not show stays listed, so the editor can show what the rows tie to.
    expect(spec.previous!.balance_file?.posts).toEqual([
      { concept: 'Aktiekapital', label: 'Aktiekapital', unexplained: 5_000, unexplained_exact: 5_000, stated: { sum: 5_000, ties: true } },
      {
        concept: 'BalanseratResultat',
        label: 'Balanserat resultat',
        unexplained: -5_000,
        unexplained_exact: -5_000,
        stated: { sum: -5_000, ties: true },
      },
    ])
    expect(spec.warnings).toEqual([])
    expect(balanceFileEquityIssues(spec)).toEqual([])
    expect(equitySpecificationIssues(spec, mapping)).toEqual([])
  })

  it('does not use the rows of a post that does not tie, and says why', () => {
    const spec = build({ previousYearMovements: { ...STATED, BalanseratResultat: { utdelning: -10_000 } } })
    expect(movementsOf(spec.previous!)).toMatchObject({
      Aktiekapital: { nyemission: 5_000 },
      BalanseratResultat: { resultatdisposition: 25_000, ovrigt: -5_000 },
    })
    // One issue for the post, the rows that do not tie; the post that ties says nothing.
    expect(balanceFileEquityIssues(spec)).toEqual([
      {
        code: 'AR-K3-EQUITY-PREVIOUS-YEAR-UNTIED',
        message:
          'Balanserat resultat (2025): de angivna förändringarna summerar till −10 000 kr, men det som SIE-filen inte visar av postens förändring är −5 000 kr. De används inte förrän de summerar till det på mindre än en krona när.',
        remediation: 'Ändra raderna under K3-upplysningarna: Jämförelseårets förändringar i eget kapital.',
      },
    ])
    expect(spec.warnings).toEqual([])
  })

  it('reads the result the balance sheet derives for a year the source system left open, once', () => {
    // Disposition booked in the source, the result still on the result accounts: 2099 closes at zero.
    const open = previousYear({ tbRows: [tb('2081', 20_000, 25_000), tb('2091', 40_000, 60_000), tb('2099', 25_000, 0)] })
    const spec = build({ previous: open })
    expect(movementsOf(spec.previous!)).toEqual({
      Aktiekapital: { ovrigt: 5_000 },
      BalanseratResultat: { resultatdisposition: 25_000, ovrigt: -5_000 },
      AretsResultatEgetKapital: { arets_resultat: 40_000, resultatdisposition: -25_000 },
    })
  })

  it("does not take a disposition the file does not show: an opening that is not last year's result, or no year before in the file", () => {
    for (const balanceFile of [{ result: 40_000, previousResult: 24_000 }, { result: 40_000, previousResult: null }]) {
      const spec = build({ previous: previousYear({ balanceFile }) })
      expect(movementsOf(spec.previous!)).toEqual({
        Aktiekapital: { ovrigt: 5_000 },
        BalanseratResultat: { ovrigt: 20_000 },
        AretsResultatEgetKapital: { arets_resultat: 40_000, ovrigt: -25_000 },
      })
      expect(spec.previous!.balance_file?.posts.map((p) => [p.concept, p.unexplained])).toEqual([
        ['Aktiekapital', 5_000],
        ['BalanseratResultat', 20_000],
        ['AretsResultatEgetKapital', -25_000],
      ])
    }
  })

  it('takes the disposition as stated rows when the file cannot show it', () => {
    const spec = build({
      previous: previousYear({ balanceFile: { result: 40_000, previousResult: null } }),
      previousYearMovements: {
        ...STATED,
        BalanseratResultat: { resultatdisposition: 25_000, utdelning: -10_000, aktieagartillskott: 5_000 },
        AretsResultatEgetKapital: { resultatdisposition: -25_000 },
      },
    })
    expect(movementsOf(spec.previous!)).toEqual({
      Aktiekapital: { nyemission: 5_000 },
      BalanseratResultat: { resultatdisposition: 25_000, utdelning: -10_000, aktieagartillskott: 5_000 },
      AretsResultatEgetKapital: { arets_resultat: 40_000, resultatdisposition: -25_000 },
    })
    expect(spec.warnings).toEqual([])
  })

  it('raises nothing while the comparison year is not printed (the specification in the förvaltningsberättelse)', () => {
    const spec = build({ placement: 'management_report' })
    expect(spec.warnings).toEqual([])
    expect(balanceFileEquityIssues(spec)).toEqual([])
    expect(spec.previous!.balance_file?.posts).toHaveLength(2)
  })

  it('reads stated rows only for a comparison year read from a balance file', () => {
    const booked = year(previousTb, [], { fiscal_period_id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' })
    const spec = build({ previous: booked, previousYearMovements: STATED })
    expect(spec.previous!.balance_file).toBeUndefined()
    expect(movementsOf(spec.previous!)).toEqual({
      Aktiekapital: { ovrigt: 5_000 },
      BalanseratResultat: { ovrigt: 20_000 },
      AretsResultatEgetKapital: { ovrigt: 15_000 },
    })
    expect(spec.warnings.every((warning) => warning.includes('kunde inte knytas till något verifikat'))).toBe(true)
  })

  it('tags the stated cells of the comparison year with the matrix concepts, in its contexts', () => {
    const entryPoint = getEntryPoint('k3-ab-risbs-2021-10-31')
    const registry = getRegistry(entryPoint.registryId)
    const render = (spec: ReturnType<typeof build>) => {
      const writer = new FactWriter(entryPoint, registry, '556999-9997')
      writer.addDurationContext('period1', '2025-01-01', '2025-12-31')
      writer.addInstantContext('balans1', '2025-12-31')
      writer.addInstantContext('balans2', '2024-12-31')
      const equity = k3EquityFromSpecification(spec, mapping.br)
      const warnings: string[] = []
      const table = renderEquityTable(writer, registry, equity, equity.previous!, { period: 'period1', opening: 'balans2', closing: 'balans1' }, warnings)
      return { table, warnings }
    }
    const fact = (table: string, name: string) => {
      const tag = new RegExp(`<ix:nonFraction[^>]*name="se-gen-base:${name}"[^>]*>([^<]*)<`).exec(table)
      return tag ? { context: /contextRef="([^"]+)"/.exec(tag[0])?.[1], value: tag[1].replace(/\s/g, '') } : undefined
    }
    // Before anything is stated: the Övriga förändringar cells have no concept and are left untagged.
    const before = render(build())
    expect(before.warnings.join(' ')).toContain('Övriga förändringar (Aktiekapital)')
    expect(fact(before.table, 'ForandringEgetKapitalBalanseratResultatBalanserasNyRakning')).toEqual({ context: 'period1', value: '25000' })
    // Stated: every cell has its concept.
    const after = render(build({ previousYearMovements: STATED }))
    expect(after.warnings).toEqual([])
    expect(fact(after.table, 'ForandringEgetKapitalAktiekapitalNyemission')).toEqual({ context: 'period1', value: '5000' })
    expect(fact(after.table, 'ForandringEgetKapitalBalanseratResultatUtdelning')).toEqual({ context: 'period1', value: '10000' })
    expect(fact(after.table, 'ForandringEgetKapitalBalanseratResultatErhallnaAktieagartillskott')).toEqual({ context: 'period1', value: '5000' })
    expect(fact(after.table, 'ForandringEgetKapitalAretsResultatAretsResultat')).toEqual({ context: 'period1', value: '40000' })
  })

  describe('rounding: what the file does not show is rounded once from its exact figure', () => {
    // Balanserat resultat opens 2025 on 200 000,30 kr; Årets resultat on
    // 2024's result as the file's #RES -1 states it. The result is balanced
    // in ny räkning, a dividend of 100 000 kr is paid, and 2025 makes
    // 40 000,20 kr. The balance sheet shows whole kronor.
    const rounded = (
      previousResult: number,
      { opening = 200_000.3, debit = 0, dividend = 100_000 }: { opening?: number; debit?: number; dividend?: number } = {},
    ) => {
      const retainedClose = opening + previousResult - dividend - debit
      const previous = year([tb('2081', 25_000, 25_000), tb('2091', opening, retainedClose), tb('2099', previousResult, 40_000.2)], [], {
        fiscal_period_id: 'fp-2025',
        name: '2025',
        period_start: '2025-01-01',
        period_end: '2025-12-31',
        balanceFile: { result: 40_000.2, previousResult },
      })
      const currentYear = year(
        [tb('2081', 25_000, 25_000), tb('2091', retainedClose, retainedClose + 40_000.2), tb('2099', 40_000.2, 50_000)],
        [
          entry([['2099', 40_000.2, 0], ['2091', 0, 40_000.2]]),
          entry([['8999', 50_000, 0], ['2099', 0, 50_000]], { source_type: 'year_end' }),
        ],
      )
      const sheet = balanceSheet(
        { Aktiekapital: 25_000, BalanseratResultat: Math.round(retainedClose + 40_000.2), AretsResultatEgetKapital: 50_000 },
        { Aktiekapital: 25_000, BalanseratResultat: Math.round(retainedClose), AretsResultatEgetKapital: 40_000 },
      )
      const make = (previousYearMovements?: Parameters<typeof buildEquitySpecification>[0]['previousYearMovements']) =>
        buildEquitySpecification({
          posts: K3_POSTS,
          current: currentYear,
          previous,
          balanceSheet: sheet,
          rowLabels: 'k3',
          placement: 'separate_statement',
          previousYearMovements,
        })
      return { make, sheet }
    }
    const untagged = (spec: ReturnType<typeof buildEquitySpecification>, sheet: ReturnType<typeof balanceSheet>) => {
      const entryPoint = getEntryPoint('k3-ab-risbs-2021-10-31')
      const registry = getRegistry(entryPoint.registryId)
      const writer = new FactWriter(entryPoint, registry, '556999-9997')
      writer.addDurationContext('period1', '2025-01-01', '2025-12-31')
      writer.addInstantContext('balans1', '2025-12-31')
      writer.addInstantContext('balans2', '2024-12-31')
      const equity = k3EquityFromSpecification(spec, sheet.br)
      const warnings: string[] = []
      renderEquityTable(writer, registry, equity, equity.previous!, { period: 'period1', opening: 'balans2', closing: 'balans1' }, warnings)
      return warnings
    }
    const retained = (spec: ReturnType<typeof buildEquitySpecification>) =>
      spec.previous!.posts.find((post) => post.concept === 'BalanseratResultat')!

    it('ties a dividend stated in whole kronor; the krona of rounding goes to the opening, not to Övriga förändringar', () => {
      // 200 000,30 + 30 000,40 - 100 000 = 130 000,70: the file leaves exactly -100 000 kr unexplained,
      // which the rounded figures (200 000 + 30 000 - 100 000 against 130 001) would put at -99 999.
      const { make, sheet } = rounded(30_000.4)
      const unstated = make()
      expect(unstated.previous!.balance_file?.posts).toEqual([
        { concept: 'BalanseratResultat', label: 'Balanserat resultat', unexplained: -100_000, unexplained_exact: -100_000 },
      ])
      expect(retained(unstated)).toMatchObject({ opening: 200_001, movements: { resultatdisposition: 30_000, ovrigt: -100_000 }, closing: 130_001 })

      const spec = make({ BalanseratResultat: { utdelning: -100_000 } })
      expect(spec.previous!.balance_file?.posts).toEqual([
        {
          concept: 'BalanseratResultat',
          label: 'Balanserat resultat',
          unexplained: -100_000,
          unexplained_exact: -100_000,
          stated: { sum: -100_000, ties: true },
        },
      ])
      expect(retained(spec)).toMatchObject({ opening: 200_001, movements: { resultatdisposition: 30_000, utdelning: -100_000 }, closing: 130_001 })
      expect(movementsOf(spec.previous!).AretsResultatEgetKapital).toEqual({ arets_resultat: 40_000, resultatdisposition: -30_000 })
      // The balansering nets to zero, nothing is left as Övriga förändringar, every cell is tagged.
      expect(spec.previous!.totals.movements).toEqual({ arets_resultat: 40_000, utdelning: -100_000 })
      expect(balanceFileEquityIssues(spec)).toEqual([])
      expect(equitySpecificationIssues(spec, sheet)).toEqual([])
      expect(untagged(spec, sheet)).toEqual([])
    })

    it('keeps the krona off one side of the balansering when the result is the largest movement', () => {
      // 200 000,30 + 130 000,40 - 100 000 = 230 000,70, shown as 230 001.
      const { make, sheet } = rounded(130_000.4)
      const spec = make({ BalanseratResultat: { utdelning: -100_000 } })
      expect(retained(spec)).toMatchObject({ opening: 200_001, movements: { resultatdisposition: 130_000, utdelning: -100_000 }, closing: 230_001 })
      expect(movementsOf(spec.previous!).AretsResultatEgetKapital).toEqual({ arets_resultat: 40_000, resultatdisposition: -130_000 })
      // Balanseras i ny räkning totals 0, so its total is tagged.
      expect(spec.previous!.totals.movements).toEqual({ arets_resultat: 40_000, utdelning: -100_000 })
      expect(balanceFileEquityIssues(spec)).toEqual([])
      expect(equitySpecificationIssues(spec, sheet)).toEqual([])
      expect(untagged(spec, sheet)).toEqual([])
    })

    it('ties a whole-krona dividend on a post that also took a debit of öre, and not rows a krona or more away', () => {
      // 200 000 + 30 000 - 100 000 - 0,60 = 129 999,40: the file leaves -100 000,60 kr, which rounds to -100 001.
      const { make, sheet } = rounded(30_000, { opening: 200_000, debit: 0.6 })
      const spec = make({ BalanseratResultat: { utdelning: -100_000 } })
      expect(spec.previous!.balance_file?.posts).toEqual([
        {
          concept: 'BalanseratResultat',
          label: 'Balanserat resultat',
          unexplained: -100_001,
          unexplained_exact: -100_000.6,
          stated: { sum: -100_000, ties: true },
        },
      ])
      // The 0,60 kr are rounding: with nothing else to take them, the opening does.
      expect(retained(spec)).toMatchObject({ opening: 199_999, movements: { resultatdisposition: 30_000, utdelning: -100_000 }, closing: 129_999 })
      expect(balanceFileEquityIssues(spec)).toEqual([])
      expect(equitySpecificationIssues(spec, sheet)).toEqual([])
      expect(untagged(spec, sheet)).toEqual([])

      const off = make({ BalanseratResultat: { utdelning: -99_998 } })
      expect(retained(off).movements).toEqual({ resultatdisposition: 30_000, ovrigt: -100_001 })
      expect(balanceFileEquityIssues(off)).toEqual([
        expect.objectContaining({
          code: 'AR-K3-EQUITY-PREVIOUS-YEAR-UNTIED',
          message:
            'Balanserat resultat (2025): de angivna förändringarna summerar till −99 998 kr, men det som SIE-filen inte visar av postens förändring är −100 000,60 kr. De används inte förrän de summerar till det på mindre än en krona när.',
        }),
      ])
      expect(equitySpecificationIssues(off, sheet)).toEqual([])
    })

    it("asks for nothing when less than a krona of a post's change is not shown: that is rounding", () => {
      // No dividend: 200 000 + 30 000 - 0,60 = 229 999,40, and the file leaves -0,60 kr.
      const { make, sheet } = rounded(30_000, { opening: 200_000, debit: 0.6, dividend: 0 })
      const spec = make()
      const posts = spec.previous!.balance_file!.posts
      expect(posts).toEqual([{ concept: 'BalanseratResultat', label: 'Balanserat resultat', unexplained: -1, unexplained_exact: -0.6 }])
      // No Övriga förändringar, nothing to state, nothing the editor asks about.
      expect(retained(spec)).toMatchObject({ opening: 199_999, movements: { resultatdisposition: 30_000 }, closing: 229_999 })
      expect(balanceFileEquityIssues(spec)).toEqual([])
      expect(statedEquityPostsAsked(posts, {})).toEqual([])
      expect(equitySpecificationIssues(spec, sheet)).toEqual([])
      expect(untagged(spec, sheet)).toEqual([])
    })
  })

  it('reads none of it on a K2 year: the K2 report prints the year alone, as before', () => {
    const warnings: string[] = []
    const k2 = computeEquitySpecificationYear(POSTS, previousYear(), {}, warnings, 'k2')
    expect(movementsOf(k2)).toEqual({
      Aktiekapital: { ovrigt: 5_000 },
      BalanseratResultat: { ovrigt: 20_000 },
      AretsResultatEgetKapital: { ovrigt: 15_000 },
    })
    expect(k2).not.toHaveProperty('balance_file')
    expect(warnings).toHaveLength(3)
    expect(warnings.every((warning) => warning.includes('kunde inte knytas till något verifikat'))).toBe(true)
    const spec = buildEquitySpecification({
      posts: POSTS,
      current,
      previous: previousYear(),
      balanceSheet: mapping,
      rowLabels: 'k2',
      previousYearMovements: STATED,
    })
    expect(spec.previous).not.toHaveProperty('balance_file')
    expect(movementsOf(spec.previous!)).toEqual(movementsOf(k2))
  })
})

describe('K2: a stated comparison column (comparison-figures.ts)', () => {
  // The books close last year on 25 000 / 10 000 / 20 000; this year's result is 5 000.
  const booksColumn = { Aktiekapital: 25_000, BalanseratResultat: 10_000, AretsResultatEgetKapital: 20_000 }
  const closing = { Aktiekapital: 25_000, BalanseratResultat: 30_000, AretsResultatEgetKapital: 5_000 }
  const yearEnd = () => entry([['8999', 5_000, 0], ['2099', 0, 5_000]], { source_type: 'year_end' })
  // The opening already holds last year's result on balanserat resultat.
  const movedInOpening = year([tb('2081', 25_000, 25_000), tb('2098', 30_000, 30_000), tb('2099', 0, 5_000)], [yearEnd()])
  // Accounted's own year-end: the opening keeps it on 2099, a verifikat in the year moves it.
  const movedInYear = year(
    [tb('2081', 25_000, 25_000), tb('2098', 10_000, 30_000), tb('2099', 20_000, 5_000)],
    [entry([['2099', 20_000, 0], ['2098', 0, 20_000]]), yearEnd()],
  )

  function present(current: EquityYearInput, stated: Record<string, number>, books = booksColumn, closed = closing) {
    const balance = balanceSheet(closed, stated)
    const spec = buildEquitySpecification({
      posts: POSTS,
      current,
      previous: null,
      balanceSheet: balance,
      comparisonStated: { books: balanceSheet(closed, books).br },
    })
    expect(equitySpecificationIssues(spec, balance)).toEqual([])
    expect(spec.warnings).toEqual([])
    return Object.fromEntries(spec.current.posts.map((post) => [post.concept, post.movements]))
  }

  it.each([
    ['in the opening', movedInOpening],
    ['by a verifikat in the year', movedInYear],
  ])('disposes of the stated result and corrects balanserat resultat, a krona too (result moved %s)', (_shape, current) => {
    for (const difference of [1, 5, 1_000]) {
      const movements = present(current, { ...booksColumn, AretsResultatEgetKapital: 20_000 + difference })
      expect(movements.AretsResultatEgetKapital).toEqual({ resultatdisposition: -(20_000 + difference), arets_resultat: 5_000 })
      expect(movements.BalanseratResultat).toEqual({ resultatdisposition: 20_000 + difference, rattelse_av_fel: -difference })
      expect(movements.Aktiekapital).toEqual({})
    }
  })

  it.each([
    ['in the opening', movedInOpening],
    ['by a verifikat in the year', movedInYear],
  ])('corrects another post on that post and keeps the disposition (result moved %s)', (_shape, current) => {
    const one = present(current, { ...booksColumn, Aktiekapital: 25_001 })
    expect(one.Aktiekapital).toEqual({ rattelse_av_fel: -1 })
    expect(one.BalanseratResultat).toEqual({ resultatdisposition: 20_000 })

    const moved = present(current, { Aktiekapital: 26_000, BalanseratResultat: 9_000, AretsResultatEgetKapital: 20_000 })
    expect(moved.Aktiekapital).toEqual({ rattelse_av_fel: -1_000 })
    expect(moved.BalanseratResultat).toEqual({ resultatdisposition: 20_000, rattelse_av_fel: 1_000 })
    expect(moved.AretsResultatEgetKapital).toEqual({ resultatdisposition: -20_000, arets_resultat: 5_000 })
  })

  it('keeps a dividend paid straight from last year\'s result its own row, a krona too', () => {
    // 19 999 is balanserat and 1 is a dividend through 2898; the column states the result as 21 000.
    for (const dividend of [1, 3_000]) {
      const split = year(
        [tb('2081', 25_000, 25_000), tb('2098', 10_000, 30_000 - dividend), tb('2099', 20_000, 5_000)],
        [entry([['2099', 20_000 - dividend, 0], ['2098', 0, 20_000 - dividend]]), entry([['2099', dividend, 0], ['2898', 0, dividend]]), yearEnd()],
      )
      const movements = present(split, { ...booksColumn, AretsResultatEgetKapital: 21_000 }, booksColumn, {
        ...closing,
        BalanseratResultat: 30_000 - dividend,
      })
      expect(movements.AretsResultatEgetKapital).toEqual({
        resultatdisposition: -(21_000 - dividend),
        utdelning: -dividend,
        arets_resultat: 5_000,
      })
      expect(movements.BalanseratResultat).toEqual({ resultatdisposition: 21_000 - dividend, rattelse_av_fel: -1_000 })
    }
  })

  it('makes no correction when the books already open on the stated figure', () => {
    // A krona: the opening holds 10 001 where the books' own column says 10 000.
    const krona = year(
      [tb('2081', 25_000, 25_000), tb('2098', 10_001, 30_001), tb('2099', 20_000, 5_000)],
      [entry([['2099', 20_000, 0], ['2098', 0, 20_000]]), yearEnd()],
    )
    const one = present(krona, { ...booksColumn, BalanseratResultat: 10_001 }, booksColumn, { ...closing, BalanseratResultat: 30_001 })
    expect(one.BalanseratResultat).toEqual({ resultatdisposition: 20_000 })

    // 2 000 kr, the result moved in the opening.
    const opensOnStated = year([tb('2081', 25_000, 25_000), tb('2098', 32_000, 32_000), tb('2099', 0, 5_000)], [yearEnd()])
    const more = present(opensOnStated, { ...booksColumn, BalanseratResultat: 12_000 }, booksColumn, { ...closing, BalanseratResultat: 32_000 })
    expect(more.BalanseratResultat).toEqual({ resultatdisposition: 20_000 })
  })

  it('corrects what a hand-entered opening differs from the stated column by, a krona too, when the comparison year has no books', () => {
    const empty = { Aktiekapital: 0, BalanseratResultat: 0, AretsResultatEgetKapital: 0 }
    const movements = present(movedInYear, { ...booksColumn, AretsResultatEgetKapital: 20_001 }, empty)
    expect(movements.AretsResultatEgetKapital).toEqual({ resultatdisposition: -20_001, arets_resultat: 5_000 })
    expect(movements.BalanseratResultat).toEqual({ resultatdisposition: 20_001, rattelse_av_fel: -1 })
    expect(movements.Aktiekapital).toEqual({})
  })

  it('disposes of a small stated result where the books had none, and of a stated loss', () => {
    const noResult = { ...booksColumn, BalanseratResultat: 30_000, AretsResultatEgetKapital: 0 }
    const small = present(movedInOpening, { ...noResult, AretsResultatEgetKapital: 3 }, noResult)
    expect(small.AretsResultatEgetKapital).toEqual({ resultatdisposition: -3, arets_resultat: 5_000 })
    expect(small.BalanseratResultat).toEqual({ resultatdisposition: 3, rattelse_av_fel: -3 })

    const loss = present(movedInOpening, { ...booksColumn, BalanseratResultat: 40_000, AretsResultatEgetKapital: -10_000 })
    expect(loss.AretsResultatEgetKapital).toEqual({ resultatdisposition: 10_000, arets_resultat: 5_000 })
    expect(loss.BalanseratResultat).toEqual({ resultatdisposition: -10_000 })
  })

  it("leaves an unstated post's rounding krona to rounding, never to a transfer", () => {
    // Last year closed on 10 000,50 and 20 000,50, printed 10 001 and 20 000,
    // and a verifikat in the year moves the result.
    const ore = year(
      [tb('2081', 25_000, 25_000), tb('2098', 10_000.5, 30_001), tb('2099', 20_000.5, 5_000)],
      [entry([['2099', 20_000.5, 0], ['2098', 0, 20_000.5]]), yearEnd()],
    )
    const books = { Aktiekapital: 25_000, BalanseratResultat: 10_001, AretsResultatEgetKapital: 20_000 }
    const movements = present(ore, { ...books, Aktiekapital: 26_000 }, books, { ...closing, BalanseratResultat: 30_001 })
    expect(movements.Aktiekapital).toEqual({ rattelse_av_fel: -1_000 })
    for (const post of Object.values(movements)) {
      expect(post).not.toHaveProperty('omforing')
      expect(post).not.toHaveProperty('ovrigt')
    }
  })
})
