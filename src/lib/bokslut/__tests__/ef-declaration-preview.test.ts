/**
 * computeEfDeclarationPreview refuses every legal form but the NE filer.
 *
 * Before this, the MCP tool gnubok_preview_ef_declaration (and anything else
 * calling the preview) computed egenavgifter, räntefördelning and the EF
 * periodiseringsfond for any company, so an agent working an aktiebolag or an
 * ideell förening got figures that mean nothing for that form.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import {
  computeEfDeclarationPreview,
  EfDeclarationNotApplicableError,
  R29_FROM_BOOKED_RESULT,
} from '../enskild-firma/ef-declaration-preview'
import { PENSIONSSPARANDE_BOOKED_AS_COST } from '../enskild-firma/pensionssparande-calculator'
import { R44_R46_NOT_COMPUTED, R48_TO_R24_NEXT_YEAR } from '../enskild-firma/ink1-transfers'

// The real NE engine runs on top of a mocked trial balance, so the preview
// base is whatever NE R11 says for these rows.
vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: vi.fn(),
}))

import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { generateNEDeclaration } from '@/lib/reports/ne-bilaga/ne-engine'

const PERIOD = { id: 'fp-1', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' }

type Row = { account_number: string; account_name: string; closing_debit: number; closing_credit: number }

function row(account_number: string, side: 'debit' | 'credit', amount: number): Row {
  return {
    account_number,
    account_name: `Konto ${account_number}`,
    closing_debit: side === 'debit' ? amount : 0,
    closing_credit: side === 'credit' ? amount : 0,
  }
}

/** One sale of 120 000 kr: NE R11 = 120 000. */
function useRows(rowsFor: (closingEntry: string | undefined) => Row[]) {
  vi.mocked(generateTrialBalance).mockImplementation((async (
    _supabase: unknown,
    _companyId: unknown,
    _periodId: unknown,
    options?: { closingEntry?: string },
  ) => ({ rows: rowsFor(options?.closingEntry) })) as never)
}

/**
 * Table-routed mock: companies.entity_type, the fiscal period row, and the
 * company_settings row the NE engine reads its form and the firm's
 * personnummer from (born 1980 unless the test says otherwise).
 */
function makeSupabase(
  entityType: string | null,
  settingsEntityType: string | null = 'enskild_firma',
  orgNumber = '800374-0118',
  period: typeof PERIOD = PERIOD,
  /** The register's form on the companies row (companies.tic_snapshot). */
  registered: { legal_entity_type: string; snapshot_org_number: string | null } | null = null,
) {
  const reads: string[] = []
  /** Each read as `table:columns`. */
  const selects: string[] = []
  const rows: Record<string, unknown> = {
    companies: entityType ? { entity_type: entityType, ...registered } : null,
    fiscal_periods: { ...period, is_closed: false },
    company_settings: settingsEntityType ? { entity_type: settingsEntityType, org_number: orgNumber } : null,
  }
  const from = vi.fn((table: string) => {
    reads.push(table)
    const chain: Record<string, unknown> = {}
    for (const name of ['eq', 'not', 'order']) chain[name] = () => chain
    chain.select = (columns: string) => {
      selects.push(`${table}:${columns}`)
      return chain
    }
    // The NE engine's paged read of the class 3 momskoder: none here.
    chain.range = async () => ({ data: [], error: null })
    chain.maybeSingle = async () => ({ data: rows[table] ?? null, error: null })
    chain.single = async () => ({ data: rows[table] ?? null, error: null })
    return chain
  })
  return { supabase: { from } as unknown as SupabaseClient, reads, selects }
}

beforeEach(() => {
  vi.clearAllMocks()
  useRows(() => [row('3001', 'credit', 120_000)])
})

describe('computeEfDeclarationPreview: the register names another legal form', () => {
  it('puts the text first among the warnings and passes the NE reasons on, so the download waits', async () => {
    const { supabase } = makeSupabase('enskild_firma', 'enskild_firma', '556000-0000', PERIOD, {
      legal_entity_type: 'Aktiebolag',
      snapshot_org_number: '5560000000',
    })

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1')

    const text =
      'Registret anger företagsformen aktiebolag för organisationsnumret, men företaget är upplagt som enskild firma i Accounted. ' +
      'NE-bilagan här följer reglerna för enskild firma, inte för aktiebolag, så SRU-filen kan inte laddas ner. ' +
      'Kontakta supporten om företagsformen behöver ändras.'
    expect(preview.registeredForm).toEqual({ text, stops: true })
    expect(preview.warnings[0]).toBe(text)
    expect(preview.warnings).toContain(R29_FROM_BOOKED_RESULT)
    expect(preview.sruBlockers).toContain(text)
    // The figures still follow the enskild firma's rules, under the text.
    expect(preview.bookedSurplus).toBe(120_000)
  })

  it('names nothing for a firm the register does not contradict', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1')

    expect(preview.registeredForm).toBeNull()
    expect(preview.warnings[0]).toBe(R29_FROM_BOOKED_RESULT)
    expect(preview.sruBlockers).toEqual([])
  })

  it("names the firm's number among the reasons when it is no personnummer: the NE file is refused on it", async () => {
    const { supabase } = makeSupabase('enskild_firma', 'enskild_firma', '556000-0000')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1')

    expect(preview.registeredForm).toBeNull()
    expect(preview.sruBlockers).toEqual([getErrorEntry('FILING_IDENTITY_REFUSED')?.message_sv])
  })
})

describe('computeEfDeclarationPreview: legal-form gate', () => {
  it.each(['aktiebolag', 'ideell_forening'])(
    'refuses %s with a typed, coded error before reading the period',
    async (entityType) => {
      const { supabase, reads } = makeSupabase(entityType)

      const attempt = computeEfDeclarationPreview(supabase, 'co-1', 'fp-1')
      await expect(attempt).rejects.toBeInstanceOf(EfDeclarationNotApplicableError)
      await expect(attempt).rejects.toMatchObject({
        code: 'EF_DECLARATION_WRONG_LEGAL_FORM',
        entityType,
      })
      expect(reads).toEqual(['companies'])
    },
  )

  it('still computes the preview for an enskild firma', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1')

    expect(preview.fiscalPeriod).toMatchObject(PERIOD)
    expect(preview.bookedSurplus).toBe(120_000)
    expect(preview.items.map((i) => i.kind)).toContain('egenavgifter')
  })

  it("takes the caller-resolved form as a hint: the only companies read is the register's form", async () => {
    const { supabase, selects } = makeSupabase(null)

    await expect(
      computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { entityType: 'enskild_firma' }),
    ).resolves.toMatchObject({ bookedSurplus: 120_000 })
    // The hint replaces the form read; the NE engine still reads the register's form of the number.
    expect(selects.filter((s) => s.startsWith('companies:'))).toEqual([
      expect.stringContaining('tic_snapshot->>legalEntityType'),
    ])

    await expect(
      computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { entityType: 'aktiebolag' }),
    ).rejects.toMatchObject({ code: 'EF_DECLARATION_WRONG_LEGAL_FORM' })
  })

  it('never defaults the form: an unresolvable entity_type is an error, not an enskild firma', async () => {
    const { supabase } = makeSupabase(null)
    await expect(computeEfDeclarationPreview(supabase, 'co-1', 'fp-1')).rejects.toMatchObject({
      code: 'COMPANY_ENTITY_TYPE_UNKNOWN',
    })
  })

  it('resolves to a registered 400 code with Swedish and English text', () => {
    const structured = getStructuredError(new EfDeclarationNotApplicableError('aktiebolag'))
    expect(structured.code).toBe('EF_DECLARATION_WRONG_LEGAL_FORM')
    const entry = getErrorEntry('EF_DECLARATION_WRONG_LEGAL_FORM')
    expect(entry?.httpStatus).toBe(400)
    expect(entry?.message_sv).toMatch(/enskild firma/)
    expect(entry?.message_en).toMatch(/enskild firma/)
  })
})

describe('computeEfDeclarationPreview: base is NE R11', () => {
  // Sale 200 000, rent 50 000, and a year-end depreciation entry of 20 000
  // (source_type 'year_end'). The operating income statement reads the books
  // with 'exclude-all-year-end' and would leave the depreciation out (150 000);
  // NE R11 keeps every bokslut entry but the result transfer (130 000).
  beforeEach(() => {
    useRows((closingEntry) => [
      row('3001', 'credit', 200_000),
      row('5010', 'debit', 50_000),
      ...(closingEntry === 'exclude-all-year-end' ? [] : [row('7832', 'debit', 20_000)]),
    ])
  })

  it('takes the booked surplus from NE R11, year-end depreciation included', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1')
    const ne = await generateNEDeclaration(supabase, 'co-1', 'fp-1')

    expect(ne.rutor.R11).toBe(130_000)
    expect(preview.bookedSurplus).toBe(ne.rutor.R11)
    for (const call of vi.mocked(generateTrialBalance).mock.calls) {
      expect(call[3]).toMatchObject({ closingEntry: 'exclude-final' })
    }
  })

  it('takes R11, R13 and R14 from a declaration the caller passes, without building another', async () => {
    const { supabase } = makeSupabase('enskild_firma')
    const ne = await generateNEDeclaration(supabase, 'co-1', 'fp-1')
    vi.mocked(generateTrialBalance).mockClear()
    const passed = { ...ne, rutor: { ...ne.rutor, R11: 90_000 }, sida2: { ...ne.sida2, R13: 4_000, R14: 1_000 } }

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { pfondDesiredAmount: 0 }, passed)

    expect(generateTrialBalance).not.toHaveBeenCalled()
    expect(preview.bookedSurplus).toBe(90_000)
    expect(preview.rutor).toMatchObject({ R12: 90_000, R13: 4_000, R14: 1_000, R29: 93_000 })
  })

  it('computes egenavgifter on that base', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    // No periodiseringsfond, so nothing stands between R29 and R42.
    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { pfondDesiredAmount: 0 })
    const egenavgifter = preview.items.find((i) => i.kind === 'egenavgifter')

    expect(egenavgifter?.computation).toMatchObject({ surplusBeforeEgenavgifter: 130_000 })
    expect(preview.rutor).toMatchObject({ R29: 130_000, R42: 130_000, R43: 32_500 })
  })
})

describe('computeEfDeclarationPreview: R42 under 1 000 kr', () => {
  // One sale of 900 kr, no periodiseringsfond: R42 = 900. No egenavgifter are
  // taken under 1 000 kr (socialavgiftslagen 3 kap. 14 §), and Skatteverket's
  // NE instruction for R42: "Du behöver inte göra något schablonavdrag i ruta 43".
  it('makes no schablonavdrag in R43 and carries all of R42 to R47', async () => {
    useRows(() => [row('3001', 'credit', 900)])
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { pfondDesiredAmount: 0 })

    expect(preview.rutor).toMatchObject({ R42: 900, R43: 0, R47: 900, R48: 0 })
  })
})

describe('computeEfDeclarationPreview: the egenavgift category from the birth year (Skatteverket, inkomstår 2025 and 2026)', () => {
  // NE R11 = 120 000 (one sale), no periodiseringsfond: R42 = 120 000. The
  // numbers are fictitious (check digits 0000).
  const PERIOD_2026 = { id: 'fp-1', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }
  const egenavgifterOf = (items: Array<{ kind: string; warnings: string[] }>) => items.find((i) => i.kind === 'egenavgifter')!

  it('uses 10 % for an owner born 1938-1958 who has chosen no category', async () => {
    const { supabase } = makeSupabase('enskild_firma', 'enskild_firma', '500615-0000', PERIOD_2026)

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { pfondDesiredAmount: 0 })

    expect(preview.egenavgiftCategory).toEqual({ category: 'pensioner', source: 'birth_year', birthYear: 1950 })
    expect(preview.rutor).toMatchObject({ R42: 120_000, R43: 12_000 })
    expect(egenavgifterOf(preview.items).warnings.join(' ')).toMatch(/födelseår 1950.*inkomstår 2026.*10,21 procent/)
  })

  it('uses 0 % for an owner born 1937 or earlier, the over-100 plus included', async () => {
    const { supabase } = makeSupabase('enskild_firma', 'enskild_firma', '250615+0000')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { pfondDesiredAmount: 0 })

    expect(preview.egenavgiftCategory).toEqual({ category: 'none', source: 'birth_year', birthYear: 1925 })
    expect(preview.rutor.R43).toBe(0)
  })

  it('keeps the category the owner chose and says what the birth year gives', async () => {
    const { supabase } = makeSupabase('enskild_firma', 'enskild_firma', '500615-0000')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { category: 'full', pfondDesiredAmount: 0 })

    expect(preview.egenavgiftCategory).toEqual({ category: 'full', source: 'chosen', birthYear: 1950 })
    expect(preview.rutor.R43).toBe(30_000)
    expect(egenavgifterOf(preview.items).warnings.join(' ')).toMatch(/Kontrollera vald kategori/)
  })

  it('stays full for an owner born 1959 or later and for a firm number with no birth year', async () => {
    const young = await computeEfDeclarationPreview(makeSupabase('enskild_firma').supabase, 'co-1', 'fp-1', { pfondDesiredAmount: 0 })
    expect(young.egenavgiftCategory).toEqual({ category: 'full', source: 'birth_year', birthYear: 1980 })
    expect(egenavgifterOf(young.items).warnings.join(' ')).not.toMatch(/födelseår/)

    const legalPerson = await computeEfDeclarationPreview(
      makeSupabase('enskild_firma', 'enskild_firma', '969000-0000').supabase,
      'co-1',
      'fp-1',
      { pfondDesiredAmount: 0 },
    )
    expect(legalPerson.egenavgiftCategory).toEqual({ category: 'full', source: 'default', birthYear: null })
    expect(legalPerson.rutor.R43).toBe(30_000)
  })

  it('never proposes passive: R38 stays allowed for an owner the birth year gives the reduced rate', async () => {
    const { supabase } = makeSupabase('enskild_firma', 'enskild_firma', '500615-0000')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { pensionPremiums: 10_000, pfondDesiredAmount: 0 })

    // Born 1950, no category chosen: pensioner, not passive, so R38 is allowed.
    expect(preview.rutor).toMatchObject({ R38: 10_000, R39: 2_426 })
  })
})

describe('computeEfDeclarationPreview: periodiseringsfond base is NE R33 (IL 30 kap 6 §)', () => {
  // NE R11 = 120 000 (one sale). The engine has no R12-R28 adjustments, so
  // R29 = R11. R33 = R29 - R30 (positiv räntefördelning) + R31 (negativ).
  // Egenavgifter (R40-R43) come after R34 on the form: IL 30 kap 6 § adds
  // the avdrag back, so it never reduces the base.
  const pfondOf = (items: Array<{ kind: string }>) =>
    items.find((i) => i.kind === 'periodiseringsfond_avsattning') as
      | { amount: number; ne_ruta: string; computation: Record<string, unknown> }
      | undefined

  it('does not deduct egenavgifter from the base', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1')

    // 30 % of 120 000, not 30 % of (120 000 - 30 000 schablonavdrag).
    expect(pfondOf(preview.items)?.amount).toBe(36_000)
    expect(pfondOf(preview.items)?.computation).toMatchObject({ surplus: 120_000 })
    expect(pfondOf(preview.items)?.ne_ruta).toBe('R34')
  })

  it('deducts positiv räntefördelning (R30) before the 30 % cap', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    // Inkomstår 2025: 1 000 000 x 7,96 % = 79 600 in R30 (8,55 % is the
    // 2026 rate); R33 = 120 000 - 79 600 = 40 400.
    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {
      kapitalunderlag: 1_000_000,
    })

    expect(preview.rutor).toMatchObject({ R30: 79_600, R33: 40_400 })
    expect(pfondOf(preview.items)?.computation).toMatchObject({ surplus: 40_400 })
    expect(pfondOf(preview.items)?.amount).toBe(12_120)
  })

  it('adds negativ räntefördelning (R31) before the 30 % cap', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    // Inkomstår 2025: 600 000 x 2,96 % = 17 760 in R31; R33 = 137 760.
    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {
      kapitalunderlag: -600_000,
    })

    expect(preview.rutor).toMatchObject({ R31: 17_760, R33: 137_760 })
    expect(pfondOf(preview.items)?.computation).toMatchObject({ surplus: 137_760 })
    expect(pfondOf(preview.items)?.amount).toBe(41_328)
  })
})

describe('computeEfDeclarationPreview: expansionsfond uses the closing kapitalunderlag (IL 34 kap)', () => {
  const expansionsfondOf = (items: Array<{ kind: string }>) =>
    items.find((i) => i.kind.startsWith('expansionsfond_')) as
      | { kind: string; amount: number; ne_ruta: string; computation: Record<string, unknown> }
      | undefined

  it('caps the fund at 125,94 % of the closing kapitalunderlag, not the opening one', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {
      // Opening, for räntefördelning (IL 33 kap): cap would be 12 594.
      kapitalunderlag: 10_000,
      // Closing, for expansionsfond: cap is 503 760.
      expansionsfondKapitalunderlag: 400_000,
      expansionsfondDesiredChange: 50_000,
    })

    const exp = expansionsfondOf(preview.items)
    expect(exp?.computation).toMatchObject({ kapitalunderlag: 400_000, maxTotalBalance: 503_760 })
    expect(exp?.amount).toBe(50_000)
    expect(exp?.ne_ruta).toBe('R36')
  })

  it('caps the ökning (R36) at the result before it (R35)', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    // R11 = 120 000, no räntefördelning, no periodiseringsfond: R35 = 120 000.
    // Before this fix R36 was the asked 300 000, an underskott the form
    // forbids ("dock högst överskott vid R35").
    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {
      pfondDesiredAmount: 0,
      expansionsfondKapitalunderlag: 400_000,
      expansionsfondDesiredChange: 300_000,
    })

    expect(expansionsfondOf(preview.items)?.amount).toBe(120_000)
    expect(preview.rutor).toMatchObject({ R35: 120_000, R36: 120_000, R42: 0, R43: 0 })
  })

  it('returns the part of an earlier fund above the cap in R37 without being asked', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {
      pfondDesiredAmount: 0,
      expansionsfondKapitalunderlag: 100_000,
      expansionsfondExistingBalance: 200_000,
    })

    expect(expansionsfondOf(preview.items)).toMatchObject({ kind: 'expansionsfond_ateforing', amount: 74_060 })
    // R42 = 120 000 + 74 060; R43 = 25 %.
    expect(preview.rutor).toMatchObject({ R37: 74_060, R42: 194_060, R43: 48_515 })
    expect(preview.ovrigaUppgifter).toEqual([
      { faltkod: '8012', label: 'Kapitalunderlag expansionsfond (positivt)', amount: 100_000 },
    ])
  })

  it('never borrows the opening kapitalunderlag when the closing one is missing', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {
      kapitalunderlag: 1_000_000,
      expansionsfondDesiredChange: 50_000,
    })

    const exp = expansionsfondOf(preview.items)
    expect(exp?.kind).toBe('expansionsfond_avsattning')
    expect(exp?.computation).toMatchObject({ kapitalunderlag: null, actualChange: 0 })
    expect(exp?.amount).toBe(0)
  })
})

describe('computeEfDeclarationPreview: återföring (R32) of earlier periodiseringsfonder', () => {
  // NE R11 = 120 000 (one sale), fiscal year 2025. Per the
  // swedish-ef-skatteplanering skill a fund returns at the latest in the sixth
  // year after the avsättning (a 2019 fund in 2025), oldest first, in R32, and
  // R33 is the result after räntefördelning and återföring, before this
  // year's avsättning (IL 30 kap 6 §).
  const ateforingOf = (items: Array<{ kind: string }>) =>
    items.find((i) => i.kind === 'periodiseringsfond_ateforing') as
      | { amount: number; label: string; ne_ruta: string; warnings: string[]; computation: Record<string, unknown> }
      | undefined
  const avsattningOf = (items: Array<{ kind: string }>) =>
    items.find((i) => i.kind === 'periodiseringsfond_avsattning') as
      | { amount: number; computation: Record<string, unknown> }
      | undefined

  it('returns a fund in its last year in R32 and adds it to the R33 base', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {
      pfondExistingFonder: [{ cohort_year: 2019, balance: 50_000 }],
    })

    const ateforing = ateforingOf(preview.items)
    expect(ateforing?.amount).toBe(50_000)
    expect(ateforing?.ne_ruta).toBe('R32')
    expect(ateforing?.label).toBe('Periodiseringsfond 2019: återföring')
    // R33 = 120 000 + 50 000; R34 max 30 % = 51 000.
    expect(avsattningOf(preview.items)?.computation).toMatchObject({ surplus: 170_000 })
    expect(avsattningOf(preview.items)?.amount).toBe(51_000)
    const kinds = preview.items.map((i) => i.kind)
    expect(kinds.indexOf('periodiseringsfond_ateforing')).toBeLessThan(kinds.indexOf('periodiseringsfond_avsattning'))
    expect(preview.pfondFonder).toEqual([
      { cohort_year: 2019, balance: 50_000, latest_return_year: 2025, status: 'mandatory' },
    ])
  })

  it('lists a fund not yet due with its last year and never returns it on its own', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {
      pfondExistingFonder: [{ cohort_year: 2021, balance: 30_000 }],
    })

    expect(ateforingOf(preview.items)).toBeUndefined()
    expect(avsattningOf(preview.items)?.amount).toBe(36_000)
    expect(preview.pfondFonder).toEqual([
      { cohort_year: 2021, balance: 30_000, latest_return_year: 2027, status: 'optional' },
    ])
  })

  it('changes nothing without earlier funds', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1')

    expect(ateforingOf(preview.items)).toBeUndefined()
    expect(avsattningOf(preview.items)?.amount).toBe(36_000)
    expect(preview.pfondFonder).toEqual([])
  })

  it('puts every fund that cannot wait in one R32 line naming the years', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {
      pfondExistingFonder: [
        { cohort_year: 2019, balance: 20_000 },
        { cohort_year: 2018, balance: 10_000 },
      ],
    })

    const ateforing = ateforingOf(preview.items)
    expect(preview.items.filter((i) => i.kind === 'periodiseringsfond_ateforing')).toHaveLength(1)
    expect(ateforing?.amount).toBe(30_000)
    expect(ateforing?.label).toBe('Periodiseringsfonder 2018 och 2019: återföring')
    expect(ateforing?.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('senast i 2024 års deklaration')]),
    )
  })
})

describe('computeEfDeclarationPreview: R13 and R14 from the tax adjustments', () => {
  it('adds non-deductible representation back and takes tax-free income out before every later ruta', async () => {
    // R11 = 203 850 + 150 - 4 000 = 200 000 (each ruta öre-truncated).
    useRows(() => [
      row('3001', 'credit', 203_850.6),
      row('6072', 'debit', 4_000.6),
      row('8314', 'credit', 150),
    ])
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {})

    // R13 and R14 are the NE-bilaga's own sida 2, the figures its SRU file carries.
    expect(preview.rutor).toMatchObject({ R12: 200_000, R13: 4_000, R14: 150, R29: 203_850 })
    // Every base after R29 moves with them: the periodiseringsfond cap is 30 %
    // of R33 (no räntefördelning or återföring here), 61 155 kr, not 60 000.
    expect(preview.rutor.R33).toBe(203_850)
    expect(preview.rutor.R34).toBe(61_155)
  })
})

describe('computeEfDeclarationPreview: NE sida 2 from R29 to R43 (SKV 2161)', () => {
  // The form's sums: R33 = R29 - R30 + R31 + R32, R35 = R33 - R34,
  // R42 = R35 - R36 + R37 - R38 - R39 + R40 - R41, and R43 at most 25 % of
  // "det resultat som näringsverksamheten visar före ruta R43" (Skatteverket,
  // NE hjälptext). Inkomstår 2025.
  it('fills every ruta from one worked example', async () => {
    useRows(() => [row('3001', 'credit', 500_000)])
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {
      kapitalunderlag: 1_000_000,
      pfondExistingFonder: [{ cohort_year: 2019, balance: 50_000 }],
      expansionsfondKapitalunderlag: 400_000,
      expansionsfondExistingBalance: 100_000,
      expansionsfondDesiredChange: 200_000,
      priorYearSchablonavdrag: 30_000,
      priorYearActualCharged: 25_000,
    })

    expect(preview.rutor).toEqual({
      R12: 500_000,
      R13: 0,
      R14: 0,
      R29: 500_000,
      R30: 79_600, // 7,96 % of 1 000 000
      R31: 0,
      R32: 50_000, // the 2019 fund, in its sixth year
      R33: 470_400,
      R34: 141_120, // 30 % of R33
      R35: 329_280,
      R36: 200_000, // under both R35 and the 125,94 % room (403 760)
      R37: 0,
      R38: 0,
      R39: 0,
      R40: 30_000,
      R41: 25_000,
      R42: 134_280,
      // Before this fix R43 was 25 % of R11 + R40 - R41 = 126 250, with
      // every deduction above it left out.
      R43: 33_570,
      R47: 100_710, // R42 - R43, R44-R46 not computed
      R48: 0,
    })
    expect(preview.ink1.map((row) => [row.ruta, row.punkt, row.amount])).toEqual([
      ['R47', '10.1', 100_710],
      ['R30', '11.1', 79_600],
      ['R36', '12.1', 200_000],
    ])
    expect(preview.items.map((i) => [i.ne_ruta, i.amount])).toEqual([
      ['R30', 79_600],
      ['R32', 50_000],
      ['R34', 141_120],
      ['R36', 200_000],
      ['R43', 33_570],
    ])
    expect(preview.ovrigaUppgifter).toEqual([
      { faltkod: '8009', label: 'Kapitalunderlag för räntefördelning (positivt)', amount: 1_000_000 },
      { faltkod: '8012', label: 'Kapitalunderlag expansionsfond (positivt)', amount: 400_000 },
    ])
  })

  it('puts a loss in R48 for punkt 10.2, says it goes to R24 next year, and names what R47 and R48 leave out', async () => {
    useRows(() => [row('3001', 'credit', 20_000), row('5010', 'debit', 50_000)])
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { kapitalunderlag: 0 })

    expect(preview.rutor).toMatchObject({ R42: -30_000, R43: 0, R47: 0, R48: 30_000 })
    expect(preview.ink1).toEqual([{ ruta: 'R48', punkt: '10.2', label: 'Underskott av aktiv näringsverksamhet', amount: 30_000 }])
    expect(preview.warnings).toContain(R48_TO_R24_NEXT_YEAR)
    expect(preview.warnings).toContain(R44_R46_NOT_COMPUTED)
  })

  it('sends a passive överskott to punkt 10.3', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { category: 'passive', kapitalunderlag: 0, pfondDesiredAmount: 0 })

    // R42 120 000, schablonavdrag 20 % = 24 000.
    expect(preview.rutor).toMatchObject({ R47: 96_000, R48: 0 })
    expect(preview.ink1).toEqual([{ ruta: 'R47', punkt: '10.3', label: 'Överskott av passiv näringsverksamhet', amount: 96_000 }])
    expect(preview.warnings).not.toContain(R48_TO_R24_NEXT_YEAR)
  })

  it('caps R30 at R29 and reports the saved fördelningsbelopp under Övriga uppgifter', async () => {
    useRows(() => [row('3001', 'credit', 50_000)])
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { kapitalunderlag: 1_000_000 })

    expect(preview.rutor).toMatchObject({ R29: 50_000, R30: 50_000, R33: 0, R34: 0, R42: 0, R43: 0 })
    expect(preview.ovrigaUppgifter).toEqual([
      { faltkod: '8009', label: 'Kapitalunderlag för räntefördelning (positivt)', amount: 1_000_000 },
      { faltkod: '8011', label: 'Positivt fördelningsbelopp som sparas till nästa beskattningsår', amount: 29_600 },
    ])
  })

  it('uses a sparat fördelningsbelopp and states a negative kapitalunderlag in 8010', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {
      kapitalunderlag: -100_000,
      sparatFordelningsbelopp: 20_000,
    })

    expect(preview.rutor).toMatchObject({ R30: 20_000, R31: 0, R33: 100_000 })
    expect(preview.ovrigaUppgifter).toEqual([
      { faltkod: '8010', label: 'Kapitalunderlag för räntefördelning (negativt)', amount: 100_000 },
    ])
  })

  // Skatteverket, "Fylla i NE-bilagan, Skattemässiga justeringar": R38 is
  // the owner's own pension savings, R39 "24,26 procent av beloppet i R38",
  // and R42 sums "posterna från R12-R41", so both come off before R43.
  it('takes own pension savings (R38) and their särskild löneskatt (R39) off R42 before the schablon', async () => {
    useRows(() => [row('3001', 'credit', 400_000)])
    const { supabase } = makeSupabase('enskild_firma')

    const without = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1')
    expect(without.rutor).toMatchObject({ R34: 120_000, R38: 0, R39: 0, R42: 280_000, R43: 70_000 })

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { pensionPremiums: 50_000 })
    expect(preview.rutor).toMatchObject({ R35: 280_000, R38: 50_000, R39: 12_130, R42: 217_870, R43: 54_467 })
    const card = preview.items.find((item) => item.kind === 'pensionssparande')
    expect(card).toMatchObject({ ne_ruta: 'R38', amount: 50_000 })
    expect(card!.description).toContain('punkt 10.6')
    expect(card!.warnings[0]).toContain('högst 35 procent')
    expect(preview.items.map((i) => i.ne_ruta)).toEqual(['R34', 'R38', 'R43'])
  })

  // Skatteverket on R13: "Om du har bokfört pensionsförsäkringspremier ska
  // beloppet skrivas in här. Den som betalat premien drar av det belopp som
  // får dras av i R38." The books cannot say whether the owner's premium was
  // booked as a cost, so every claimed R38 carries the text: a premium left
  // in the booked result and taken again in R38 is deducted twice.
  it('quotes the R13 text with every R38 claim, and says nothing without one', async () => {
    useRows(() => [row('3001', 'credit', 400_000)])
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', { pensionPremiums: 50_000 })
    const card = preview.items.find((item) => item.kind === 'pensionssparande')
    expect(card!.warnings).toContain(PENSIONSSPARANDE_BOOKED_AS_COST)
    expect(PENSIONSSPARANDE_BOOKED_AS_COST).toContain(
      '"Om du har bokfört pensionsförsäkringspremier ska beloppet skrivas in här. Den som betalat premien drar av det belopp som får dras av i R38."',
    )

    const without = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1')
    expect(without.items.some((item) => item.kind === 'pensionssparande')).toBe(false)
    expect(JSON.stringify(without)).not.toContain('Skatteverket om R13')
  })

  it('allows no pension avdrag for passive näringsverksamhet', async () => {
    useRows(() => [row('3001', 'credit', 400_000)])
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1', {
      category: 'passive',
      pensionPremiums: 50_000,
    })

    expect(preview.rutor).toMatchObject({ R38: 0, R39: 0, R42: 280_000, R43: 56_000 })
    const card = preview.items.find((item) => item.kind === 'pensionssparande')
    expect(card?.amount).toBe(0)
    expect(card?.warnings[0]).toContain('passiv näringsverksamhet')
    // No avdrag at all, so a premium booked as a cost goes back in R13 too.
    expect(card?.warnings).toContain(PENSIONSSPARANDE_BOOKED_AS_COST)
  })

  it('tells the owner that R13-R28 and R44-R46 are not included', async () => {
    const { supabase } = makeSupabase('enskild_firma')

    const preview = await computeEfDeclarationPreview(supabase, 'co-1', 'fp-1')

    expect(preview.warnings).toEqual([R29_FROM_BOOKED_RESULT, R44_R46_NOT_COMPUTED])
    expect(preview.ovrigaUppgifter).toEqual([])
  })
})
