/**
 * buildIxbrlInput with a comparison year that was never closed in the books
 * (crm#1080). The iXBRL document repeats the comparison year's equity three
 * times: the balance sheet's jämförelsekolumn, the opening row of
 * "Förändringar i eget kapital", and the movement rows derived from it. All
 * three read the one K2 mapping, so the derived Årets resultat has to reach
 * each of them, and the duplicated facts must stay value-identical
 * (TA §2.7.3).
 */
import { emptyAnnualReportProfile } from '@/lib/bokslut/arsredovisning/compliance-types'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildIxbrlInput } from '../build-input'
import { generateK2IxbrlDocument } from '../document/k2-document'
import { generateIxbrlDocument } from '../document/generate'
import type { StatementTotals } from '../document/statements'
import { K3_IXBRL_DISABLED_MESSAGE } from '../taxonomy/entry-points'
import { runPreflightChecks } from '../validate/rules'
import type { ArsredovisningData } from '@/lib/bokslut/arsredovisning/types'
import { mapTrialBalancesToK2, type K2MappingResult, type TrialBalancePair, type TrialBalanceRowLike } from '../k2-mapper'
import { toK3Presentation } from '@/lib/bokslut/arsredovisning/k3-presentation'
import { CURRENT, PREVIOUS } from './fixtures'
import {
  buildEquitySpecification,
  k2EquityPosts,
  type EquityEntry,
} from '@/lib/bokslut/arsredovisning/equity-specification'

const PERIODS = [
  { id: 'fp1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31', previous_period_id: 'fp0' },
  { id: 'fp0', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31', previous_period_id: null },
]

function makeSupabase(periods: Array<(typeof PERIODS)[number]> = PERIODS) {
  return {
    // fiscal_periods, the only table read beside the report.
    from: () => ({
      select: () => ({
        eq: (_column: string, value: string) => ({
          eq: () => ({
            single: () => Promise.resolve({ data: periods.find((p) => p.id === value), error: null }),
            maybeSingle: () =>
              Promise.resolve({ data: periods.find((p) => p.id === value), error: null }),
          }),
          order: () => Promise.resolve({ data: periods, error: null }),
        }),
      }),
    }),
  }
}

/** The report's medelantal anställda: nobody employed in either year. */
const NOBODY = { current: { figure: 0, employed: false }, previous: { figure: 0, employed: false } }

/** Only what buildIxbrlInput reads from the PDF model. */
const REPORT = {
  company: { name: 'Testbolaget AB', org_number: '556999-9997', registered_office: 'Sundsvall' },
  accounting_framework: 'k2',
  forvaltningsberattelse: {
    description: 'Bolaget bedriver konsultverksamhet. Bolaget har sitt säte i Sundsvall.',
    important_events: 'Inga väsentliga händelser har inträffat under räkenskapsåret.',
    flerarsoversikt: [],
    resultatdisposition: 'Styrelsen föreslår att årets resultat balanseras i ny räkning.',
    proposed_dividend: 0,
    resultatdisposition_amounts: {
      retained_earnings: 100_000,
      share_premium_reserve: 0,
      current_year_result: 120_000,
      total: 220_000,
      proposed_dividend: 0,
      carried_forward: 220_000,
    },
    agm_date: '2026-03-15',
    agm_disposition_outcome: 'proposal_approved',
    agm_disposition_decision: null,
  },
  noter: [],
  disclosures: { medelantal_anstallda_override: null },
  warnings: [],
} as unknown as ArsredovisningData

/** A year's full trial balance with the equity it opened on (credit), as generateTrialBalance answers it. */
function withOpening(rows: TrialBalanceRowLike[], opening: Record<string, number>) {
  return rows.map((row) => ({
    ...row,
    opening_debit: 0,
    opening_credit: opening[row.account_number] ?? 0,
  }))
}

function entry(id: string, date: string, lines: Array<[string, number, number]>): EquityEntry {
  return {
    id,
    voucher: id,
    entry_date: date,
    description: null,
    source_type: null,
    reverses_id: null,
    lines: lines.map(([account_number, debit, credit]) => ({ account_number, debit, credit })),
  }
}

/**
 * The report's equity specification, as buildArsredovisningReport builds it:
 * 2025 opened with the 2024 result on 2099, balanced it to 2091 and closed
 * 120 000 kr; 2024 closed 40 000 kr, unless it was never closed in the books.
 */
function equitySpecification(previous: TrialBalancePair, mapping: K2MappingResult) {
  const closed = previous.full.some((row) => row.account_number === '2099')
  return buildEquitySpecification({
    posts: k2EquityPosts('aktiebolag'),
    current: {
      fiscal_period_id: 'fp1',
      name: '2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      tbRows: withOpening(CURRENT.full, { '2081': 25_000, '2091': 60_000, '2099': 40_000 }),
      entries: [
        entry('je-disp', '2025-01-01', [['2099', 40_000, 0], ['2091', 0, 40_000]]),
        entry('je-close', '2025-12-31', [['8999', 120_000, 0], ['2099', 0, 120_000]]),
      ],
    },
    previous: {
      fiscal_period_id: 'fp0',
      name: '2024',
      period_start: '2024-01-01',
      period_end: '2024-12-31',
      tbRows: withOpening(previous.full, { '2081': 25_000, '2091': 60_000 }),
      entries: closed ? [entry('je-close-2024', '2024-12-31', [['8999', 40_000, 0], ['2099', 0, 40_000]])] : [],
    },
    balanceSheet: mapping,
  })
}

/** The report's statements: the two years mapped as buildArsredovisningReport maps them. */
async function build(
  previous: TrialBalancePair,
  noter: ArsredovisningData['noter'] = [],
  signatureRequests: NonNullable<Parameters<typeof buildIxbrlInput>[3]>['signatureRequests'] = [],
) {
  const mapping = mapTrialBalancesToK2(CURRENT, previous)
  return buildIxbrlInput(makeSupabase() as never, 'co1', 'fp1', {
    report: {
      data: { ...REPORT, noter, equity_specification: equitySpecification(previous, mapping) },
      statements: {
        mapping,
        comparison: { id: 'fp0', period_start: '2024-01-01', period_end: '2024-12-31', loaded: true },
        medelantal: NOBODY,
        size: { previous: null, earlier: null },
      },
    },
    signatureRequests,
    profile: emptyAnnualReportProfile('co1', 'fp1'),
    todayIso: '2026-03-20',
  })
}

function fact(xhtml: string, name: string, contextRef: string): string[] {
  const values: string[] = []
  for (const match of xhtml.matchAll(/<ix:nonFraction ([^>]*)>([^<]*)<\/ix:nonFraction>/g)) {
    if (!match[1].includes(`name="se-gen-base:${name}"`)) continue
    if (!match[1].includes(`contextRef="${contextRef}"`)) continue
    values.push(`${/sign="-"/.test(match[1]) ? '-' : ''}${match[2].replace(/\s/g, '')}`)
  }
  return values
}

describe('buildIxbrlInput: a signer named in the company register order', () => {
  it('gives the document and the fastställelseintyg the names the right way round', async () => {
    const built = await build(PREVIOUS, [], [
      { signer_name: 'Lindqvist, Karl Erik', role: 'Styrelseledamot', status: 'pending', signed_at: null },
    ] as never)

    expect(built.underskrifter.signers).toMatchObject([{ firstName: 'Karl Erik', lastName: 'Lindqvist' }])
    expect(built.faststallelseintyg).toMatchObject({ signerFirstName: 'Karl Erik', signerLastName: 'Lindqvist' })
  })
})

describe('buildIxbrlInput: comparison year never closed in the books (crm#1080)', () => {
  const NEVER_CLOSED = { full: PREVIOUS.preClosing, preClosing: PREVIOUS.preClosing }
  const NOTICE =
    'Jämförelseåret avslutades aldrig i bokföringen: årets resultat (40000 kr) står kvar på resultatkontona. Årets resultat i jämförelseårets balansräkning är därför hämtat från resultaträkningen. Stäm av jämförelsetalen mot föregående års fastställda årsredovisning.'

  it('builds the same statements and equity roll-forward as for the year closed in the books', async () => {
    const derived = await build(NEVER_CLOSED)
    const closed = await build(PREVIOUS)

    expect(derived.br).toEqual(closed.br)
    expect(derived.rr).toEqual(closed.rr)
    expect(derived.totals).toEqual(closed.totals)
    // Opening row = the comparison year's closing equity; the 40 000 kr result
    // is then balanced in ny räkning. Read as booked the result was 0 kr and
    // the 40 000 kr showed up as an untagged "Övrig förändring".
    expect(derived.forvaltningsberattelse.egetKapital).toEqual(closed.forvaltningsberattelse.egetKapital)
    expect(derived.forvaltningsberattelse.egetKapital).toMatchObject({
      aretsResultat: { ib: 40_000, ub: 120_000 },
      balanseratResultat: { ib: 60_000, ub: 100_000 },
      totalt: { ib: 125_000, ub: 245_000 },
      balanserasINyRakning: 40_000,
      utdelning: 0,
      ovrigForandringBalanserat: 0,
    })
    expect(derived.warnings.filter((w) => w.includes('ämförelse'))).toEqual([NOTICE])
    expect(closed.warnings.filter((w) => w.includes('ämförelse'))).toEqual([])
  })

  it('tags the derived figures in the comparison contexts, each duplicate with one value', async () => {
    const { xhtml } = generateK2IxbrlDocument(await build(NEVER_CLOSED))

    // Balance sheet column and the opening row of the equity table.
    expect(new Set(fact(xhtml, 'AretsResultatEgetKapital', 'balans1'))).toEqual(new Set(['40000']))
    expect(new Set(fact(xhtml, 'EgetKapital', 'balans1'))).toEqual(new Set(['125000']))
    expect(fact(xhtml, 'Tillgangar', 'balans1')).toEqual(['253000'])
    expect(fact(xhtml, 'EgetKapitalSkulder', 'balans1')).toEqual(['253000'])
    expect(fact(xhtml, 'AretsResultat', 'period1')).toEqual(['40000'])
    expect(
      fact(xhtml, 'ForandringEgetKapitalBalanseratResultatBalanserasNyRakning', 'period0'),
    ).toEqual(['40000'])
    expect(xhtml).not.toContain('Övrig förändring')
  })

  it('carries the notice into the preflight as a warning, never as an error', async () => {
    const preflight = runPreflightChecks(await build(NEVER_CLOSED), '2026-03-20')
    expect(preflight.warnings).toContainEqual({ code: 'ACC-WARN', severity: 'warn', message: NOTICE })
    expect(preflight.errors.map((issue) => issue.code)).not.toEqual(
      expect.arrayContaining(['3005', 'ACC-2099']),
    )
  })
})

describe('buildIxbrlInput: which year is the first', () => {
  const twoYearsEarlier = [
    PERIODS[0],
    { id: 'fp-1', name: '2023', period_start: '2023-01-01', period_end: '2023-12-31', previous_period_id: null },
  ]
  const report = (comparison: { id: string; period_start: string; period_end: string; loaded: boolean } | null) => {
    const mapping = mapTrialBalancesToK2(CURRENT, null)
    return {
      data: {
        ...REPORT,
        equity_specification: buildEquitySpecification({
          posts: k2EquityPosts('aktiebolag'),
          current: {
            fiscal_period_id: 'fp1',
            name: '2025',
            period_start: '2025-01-01',
            period_end: '2025-12-31',
            tbRows: withOpening(CURRENT.full, {}),
            entries: [],
          },
          previous: null,
          balanceSheet: mapping,
        }),
      },
      statements: { mapping, comparison, medelantal: { ...NOBODY, previous: null } },
    }
  }

  const firstYearAnswer = (periods: Array<(typeof PERIODS)[number]>, built: ReturnType<typeof report>) =>
    buildIxbrlInput(makeSupabase(periods) as never, 'co1', 'fp1', {
      report: built as never,
      signatureRequests: [],
      profile: emptyAnnualReportProfile('co1', 'fp1'),
      todayIso: '2026-03-20',
    })

  it('asks for comparatives in a year behind a gap, whose year before is missing', async () => {
    const input = await firstYearAnswer(twoYearsEarlier, report(null))
    expect(input.isFirstFiscalYear).toBe(false)
    expect(runPreflightChecks(input, '2026-03-20').issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(['3006', '3007']),
    )
  })

  it('asks for comparatives when the year before failed to load', async () => {
    const input = await firstYearAnswer(
      PERIODS,
      report({ id: 'fp0', period_start: '2024-01-01', period_end: '2024-12-31', loaded: false }),
    )
    expect(input.isFirstFiscalYear).toBe(false)
  })

  it('takes a lone year as the first: the app cannot know of years kept elsewhere', async () => {
    const input = await firstYearAnswer([PERIODS[0]], report(null))
    expect(input.isFirstFiscalYear).toBe(true)
    expect(runPreflightChecks(input, '2026-03-20').issues.map((issue) => issue.code)).not.toContain('3006')
  })
})

describe('buildIxbrlInput: a K3 year', () => {
  afterEach(() => vi.unstubAllEnvs())

  const K3_REPORT = {
    ...REPORT,
    company: { ...REPORT.company, entity_type: 'aktiebolag' },
    accounting_framework: 'k3',
  } as unknown as ArsredovisningData

  /** The fixture's year with balance accounts on top (they balance among themselves). */
  const withBalances = (pair: TrialBalancePair, rows: TrialBalanceRowLike[]): TrialBalancePair => ({
    full: [...pair.full, ...rows],
    preClosing: [...pair.preClosing, ...rows],
  })

  async function buildK3(data: ArsredovisningData, presentation?: 'k3', balances: TrialBalanceRowLike[] = []) {
    const current = withBalances(CURRENT, balances)
    const mapping = mapTrialBalancesToK2(current, PREVIOUS)
    return buildIxbrlInput(makeSupabase() as never, 'co1', 'fp1', {
      report: {
        // Every report carries the equity specification from the ledger
        // (buildArsredovisningReport), K2 or K3.
        data: { ...data, equity_specification: equitySpecification(PREVIOUS, mapping) },
        statements: {
          mapping,
          // What buildArsredovisningReport adds for a K3 year.
          ...(presentation ? { k3Presentation: toK3Presentation(mapping, current, PREVIOUS) } : {}),
          comparison: { id: 'fp0', period_start: '2024-01-01', period_end: '2024-12-31', loaded: true },
          medelantal: NOBODY,
          size: { previous: null, earlier: null },
        },
      },
      signatureRequests: [],
      profile: emptyAnnualReportProfile('co1', 'fp1'),
      todayIso: '2026-03-20',
    })
  }

  it('stops with the K3 message while the K3 document is switched off', async () => {
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
    await expect(buildK3(K3_REPORT)).rejects.toThrow(K3_IXBRL_DISABLED_MESSAGE)
  })

  it('builds the K3 input for the company the K3 switch names, the same document the flags build, and for no other', async () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', 'co2')
    await expect(buildK3(K3_REPORT)).rejects.toThrow(K3_IXBRL_DISABLED_MESSAGE)

    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', 'co1')
    const switched = await buildK3(K3_REPORT)
    expect(switched.entryPointId).toBe('k3-ab-risbs-2021-10-31')

    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    const released = await buildK3(K3_REPORT)
    expect(generateIxbrlDocument(switched).xhtml).toBe(generateIxbrlDocument(released).xhtml)
  })

  // The K3 entry point is the aktiebolag's: a form the K3 document is not
  // built for gets the message it gets with the flags off, whether the
  // company's switch or the flags are on.
  it.each(['bostadsrattsforening', 'ekonomisk_forening'] as const)(
    'refuses the K3 document of a switched-on %s, and builds it for a switched-on aktiebolag',
    async (entityType) => {
      const uncovered = { ...K3_REPORT, company: { ...K3_REPORT.company, entity_type: entityType } } as ArsredovisningData
      vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
      vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
      vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', 'co1')
      await expect(buildK3(uncovered)).rejects.toThrow(K3_IXBRL_DISABLED_MESSAGE)
      expect((await buildK3(K3_REPORT)).entryPointId).toBe('k3-ab-risbs-2021-10-31')

      vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
      vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
      vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
      await expect(buildK3(uncovered)).rejects.toThrow(K3_IXBRL_DISABLED_MESSAGE)
    },
  )

  it('builds a previewable K3 input from a K2 mapping, which preflight refuses to file', async () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    const input = await buildK3(K3_REPORT)
    expect(input.entryPointId).toBe('k3-ab-risbs-2021-10-31')
    expect(input.k3).toMatchObject({ forvaltningsberattelse: [], cashFlow: null, balanceSheetSource: 'k2_mapping' })
    expect(input.k3?.equity.source).toBe('ledger')
    const codes = runPreflightChecks(input, '2026-03-20').errors.map((issue) => issue.code)
    expect(codes).toEqual(expect.arrayContaining(['ACC-K3-POSTS-SOURCE']))
    expect(generateIxbrlDocument(input).xhtml).toContain('gaap/k3/risbs/2021-10-31')
  })

  it('takes the equity specification, chapter 7 statement, K3 items and K3 posts when the report has them', async () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    const data = {
      ...K3_REPORT,
      kassaflodesanalys: {
        statement: { current: { amounts: { likvida_medel_ib: 185_000, likvida_medel_ub: 270_000 }, reconciliation: { is_reconciled: true } }, previous: null },
      },
      k3_forvaltningsberattelse: [{ concept: 'UppgiftAgareMerAnTioProcentAndelarRoster', heading: 'Ägarförhållanden', text: 'Ägs av Moder AB.' }],
    } as unknown as ArsredovisningData
    const input = await buildK3(data, 'k3')
    expect(input.k3?.equity.source).toBe('ledger')
    expect(input.k3?.cashFlow?.source).toBe('chapter7')
    expect(input.k3?.balanceSheetSource).toBe('k3_presentation')
    expect(input.k3?.forvaltningsberattelse).toHaveLength(1)
    // The K3 document reads the specification from its K3 part only.
    expect(input.forvaltningsberattelse.egetKapitalSpecifikation).toBeUndefined()
    const codes = runPreflightChecks(input, '2026-03-20').errors.map((issue) => issue.code)
    expect(codes.filter((code) => code.endsWith('-SOURCE'))).toEqual([])
  })

  it('tags the K3 report\'s own posts and sums, which preflight lets through', async () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    const tb = (account: string, debit: number, credit: number): TrialBalanceRowLike => ({
      account_number: account,
      account_name: account,
      closing_debit: debit,
      closing_credit: credit,
    })
    // The report's flerårsöversikt as buildArsredovisningReport gives a K3
    // year, with a balansomslutning the input takes from the balance sheet.
    const overview = (year: string) => ({ year, net_revenue: 0, result_after_financial: 0, soliditet_pct: null, balance_sheet_total: 1 })
    const data = {
      ...K3_REPORT,
      forvaltningsberattelse: { ...K3_REPORT.forvaltningsberattelse, flerarsoversikt: [overview('2024'), overview('2025')] },
    } as ArsredovisningData
    const input = await buildK3(data, 'k3', [
      tb('1010', 50_000, 0),
      tb('1460', 30_000, 0),
      tb('2161', 0, 30_000),
      tb('2350', 0, 50_000),
    ])
    expect(input.k3?.balanceSheetSource).toBe('k3_presentation')
    expect(input.br['BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten'].current).toBe(50_000)
    expect(input.br['KoncessionerPatentLicenserVarumarkenLiknandeRattigheter'].current).toBe(0)
    expect(input.br['LagerHandelsvaror'].current).toBe(30_000)
    expect(input.br['Ersattningsfonder'].current).toBe(30_000)
    // K3's own sums ride on the totals (K3Subtotals), read as the row lists read them.
    const totals: StatementTotals = input.totals
    expect(totals.skulderKreditinstitutLangfristiga).toEqual({ current: 50_000, previous: 0 })
    const codes = runPreflightChecks(input, '2026-03-20').errors.map((issue) => issue.code)
    expect(codes).not.toContain('ACC-K3-POSTS-SOURCE')
    expect(codes).not.toContain('ACC-K3-SUM')
    const { xhtml } = generateIxbrlDocument(input)
    for (const concept of [
      'BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten',
      'LagerHandelsvaror',
      'Ersattningsfonder',
      'SkulderKreditinstitutLangfristiga',
    ]) {
      expect(xhtml).toContain(`name="se-gen-base:${concept}"`)
    }
    expect(xhtml).not.toContain('name="se-gen-base:KoncessionerPatentLicenserVarumarkenLiknandeRattigheter"')
    // Balansomslutning repeats Summa tillgångar, value for value (TA 2.7.3).
    expect(input.forvaltningsberattelse.flerarsoversikt.map((row) => row.balansomslutning)).toEqual([
      input.totals.tillgangar.current,
      input.totals.tillgangar.previous,
    ])
    expect(xhtml).toContain('<th>Balansomslutning</th>')
    expect(xhtml.match(/name="se-gen-base:Tillgangar"/g)).toHaveLength(4)
  })

  it('prints and tags the rows of a K3 subsection that net to 0, with its sum', async () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    const tb = (account: string, debit: number, credit: number): TrialBalanceRowLike => ({
      account_number: account,
      account_name: account,
      closing_debit: debit,
      closing_credit: credit,
    })
    const input = await buildK3(K3_REPORT, 'k3', [tb('2410', 0, 10_000), tb('2480', 10_000, 0)])
    expect(input.br['OvrigaKortfristigaSkulderKreditinstitut'].current).toBe(10_000)
    expect(input.br['CheckrakningskreditKortfristig'].current).toBe(-10_000)
    const codes = runPreflightChecks(input, '2026-03-20').errors.map((issue) => issue.code)
    expect(codes).not.toContain('ACC-K3-SUM')
    const { xhtml } = generateIxbrlDocument(input)
    for (const concept of ['OvrigaKortfristigaSkulderKreditinstitut', 'CheckrakningskreditKortfristig', 'SkulderKreditinstitutKortfristiga']) {
      expect(xhtml).toContain(`name="se-gen-base:${concept}"`)
    }
  })

  it('prints and tags both posts of a K3 group whose posts net to 0: the appropriations and the pensions', async () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    const tb = (account: string, debit: number, credit: number): TrialBalanceRowLike => ({
      account_number: account,
      account_name: account,
      closing_debit: debit,
      closing_credit: credit,
    })
    const input = await buildK3(K3_REPORT, 'k3', [
      tb('8861', 30_000, 0),
      tb('8899', 0, 30_000),
      tb('2210', 0, 10_000),
      tb('2230', 10_000, 0),
    ])
    expect(input.rr['ForandringErsattningsfond'].current).toBe(-30_000)
    expect(input.rr['OvrigaBokslutsdispositioner'].current).toBe(30_000)
    expect(input.br['AvsattningarPensionerLiknandeForpliktelserEnligtLag'].current).toBe(10_000)
    expect(input.br['OvrigaAvsattningarPensionerLiknandeForpliktelser'].current).toBe(-10_000)
    const codes = runPreflightChecks(input, '2026-03-20').errors.map((issue) => issue.code)
    expect(codes).not.toContain('ACC-K3-SUM')
    const { xhtml } = generateIxbrlDocument(input)
    for (const concept of [
      'ForandringErsattningsfond',
      'AndraBokslutsdispositioner',
      'AvsattningarPensionerLiknandeForpliktelserEnligtLag',
      'OvrigaAvsattningarPensionerLiknandeForpliktelser',
      'AvsattningarPensionerLiknandeForpliktelser',
    ]) {
      expect(xhtml).toContain(`name="se-gen-base:${concept}"`)
    }
  })

  it('leaves a K2 year without a K3 part', async () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    const input = await build(PREVIOUS)
    expect(input.entryPointId).toBe('k2-ab-risbs-2024-09-12')
    expect('k3' in input).toBe(false)
  })

  it('gives a K2 year the report\'s equity specification, per post and with the K2 row labels', async () => {
    const input = await build(PREVIOUS)
    const specification = input.forvaltningsberattelse.egetKapitalSpecifikation
    expect(specification?.source).toBe('ledger')
    expect(specification?.posts.map((post) => post.concept)).toContain('AretsResultatEgetKapital')
    expect(specification?.kinds.map((kind) => kind.label)).toContain('Balanseras i ny räkning')
    expect(specification?.kinds.map((kind) => kind.label)).not.toContain('Disposition enligt stämmans beslut')
    // The K2 table shows the year only: the jämförelseår is not stored.
    expect(specification?.previous).toBeNull()
  })
})

describe('buildIxbrlInput: the notes', () => {
  it('carries the rows of the Avskrivningar note, which the document tags as tuples', async () => {
    const rows = [{ label: 'Inventarier', period: '5 år', post: 'InventarierVerktygInstallationer' }]
    const input = await build(PREVIOUS, [
      { number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'K2.' },
      { number: 2, title: 'Avskrivningar', body: 'Avskrivningar görs linjärt över bedömd nyttjandeperiod:\n• Inventarier: 5 år', depreciationPrinciples: rows },
    ])
    expect(input.noter).toEqual([
      { number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'K2.' },
      { number: 2, title: 'Avskrivningar', body: 'Avskrivningar görs linjärt över bedömd nyttjandeperiod:\n• Inventarier: 5 år', depreciationPrinciples: rows },
    ])
  })

  it('carries the posts of the note on finansiella anläggningstillgångar, whose redovisat värde the document tags', async () => {
    const financial = { number: 1, title: 'Finansiella anläggningstillgångar', body: 'Andra långfristiga fordringar' }
    const impairment = { number: 2, title: 'Nedskrivningar av anläggningstillgångar', body: 'Byggnader och mark' }
    const input = await build(PREVIOUS, [
      { ...financial, posts: ['AndraLangfristigaFordringar'] },
      { ...impairment, posts: ['ByggnaderMark'] },
    ])
    expect(input.noter).toEqual([{ ...financial, financialPosts: ['AndraLangfristigaFordringar'] }, impairment])
  })

  it('carries the concepts a K3 note is tagged with, and nothing on a note without them', async () => {
    const parts = [
      { concept: 'RedovisningsVarderingsprinciper', text: 'K3.' },
      { concept: 'RedovisningsprinciperLeasing', text: 'Leasing: operationell.' },
    ]
    const input = await build(PREVIOUS, [
      { number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'K3.\n\nLeasing: operationell.', key: 'redovisningsprinciper', conceptTexts: parts },
      { number: 2, title: 'Uppskrivningsfond', body: 'Ökad genom uppskrivning.', concept: 'NotUppskrivningsfond' },
      { number: 3, title: 'Medelantal anställda', body: '2' },
    ])
    expect(input.noter).toEqual([
      { number: 1, title: 'Redovisnings- och värderingsprinciper', body: 'K3.\n\nLeasing: operationell.', conceptTexts: parts },
      { number: 2, title: 'Uppskrivningsfond', body: 'Ökad genom uppskrivning.', concept: 'NotUppskrivningsfond' },
      { number: 3, title: 'Medelantal anställda', body: '2' },
    ])
  })
})
