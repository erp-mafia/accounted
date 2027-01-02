/**
 * The year's bolagsskatt and the skattereduktion for gåvor (INK2 1.16, 1581).
 * The reduction is set off against the statlig inkomstskatt of the year (IL
 * 67 kap. 2 §) and lowers the year's tax cost (K2: BFNAR 2016:10 punkt 9.14
 * and the comment on Skatt på årets resultat in chapter 4). The step took the
 * underlag nowhere: it proposed the tax before the reduction, called the
 * right tax wrong when it was booked by hand, and held the year open on it.
 *
 * The figures are Skatteverket's own example (Skattereduktion för gåvor från
 * juridiska personer, Lunavia AB).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/bokslut/framework-for-year', () => ({
  frameworkForYear: vi.fn(async () => 'k2'),
  frameworkOnDate: vi.fn(async () => 'k2'),
}))
vi.mock('@/lib/bokslut/tax-provision/bokslut-tax-voucher', () => ({
  bokslutTaxVoucher: vi.fn(async () => null),
  bokslutAvsattningVoucher: vi.fn(async () => null),
}))
vi.mock('@/lib/bokslut/tax-provision/bolagsskatt-calculator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/tax-provision/bolagsskatt-calculator')>()),
  getBookedBolagsskatt: vi.fn(async () => 0),
}))
vi.mock('@/lib/bokslut/tax-provision/result-before-tax', () => ({ readYearResult: vi.fn() }))
vi.mock('@/lib/bokslut/tax-provision/tax-adjustment-service', () => ({
  loadBuildingTaxAdjustment: vi.fn(async () => ({ net: 0, lines: [], warnings: [] })),
  loadTaxAdjustmentSnapshot: vi.fn(async () => ({
    items: [],
    nonDeductibleExpenses: 0,
    nonTaxableIncome: 0,
    deficitCarryforward: 0,
  })),
}))
vi.mock('@/lib/bokslut/tax-provision/sarskild-loneskatt-calculator', () => ({
  assessSarskildLoneskatt: vi.fn(async () => ({ proposal: null, completed: null })),
}))
vi.mock('@/lib/bokslut/reserves/overavskrivningar-calculator', () => ({
  calculateOveravskrivningar: vi.fn(async () => ({
    status: 'not_applicable',
    proposal: null,
    currentReserve: 0,
    currentPeriodChange: 0,
    targetReserve: 0,
    maximumSignedChange: 0,
  })),
}))
vi.mock('@/lib/reports/ink2/prior-year-deficit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/ink2/prior-year-deficit')>()),
  priorYearDeficit: vi.fn(async () => null),
}))
vi.mock('@/lib/bokslut/reserves/periodiseringsfond-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/reserves/periodiseringsfond-service')>()),
  listExistingPeriodiseringsfonder: vi.fn(async () => []),
}))

import { getBookedBolagsskatt } from '@/lib/bokslut/tax-provision/bolagsskatt-calculator'
import { readYearResult } from '@/lib/bokslut/tax-provision/result-before-tax'
import { bolagsskattOnLedger, bookedDispositionCorrections, buildDispositionsProposal } from '../dispositions-proposal-builder'

/** A year and what is saved for its INK2. */
function supabaseFor(periodEnd: string, fieldValues: Record<string, unknown> | null, isClosed = false) {
  const answers: Record<string, unknown> = {
    fiscal_periods: {
      id: 'period-1',
      name: 'Räkenskapsår',
      period_start: periodEnd.endsWith('12-31') ? `${periodEnd.slice(0, 4)}-01-01` : `${Number(periodEnd.slice(0, 4)) - 1}-11-01`,
      period_end: periodEnd,
      is_closed: isClosed,
      opening_balance_entry_id: null,
    },
    company_settings: { entity_type: 'aktiebolag' },
    companies: { entity_type: 'aktiebolag' },
    ink2_declaration_inputs: fieldValues ? { field_values: fieldValues } : null,
  }
  return {
    from: vi.fn((table: string) => {
      const answer = { data: answers[table] ?? null, error: null }
      const query: Record<string, unknown> = {}
      for (const method of ['select', 'eq', 'in', 'neq', 'order', 'range', 'limit']) query[method] = vi.fn(() => query)
      query.single = vi.fn(async () => answer)
      query.maybeSingle = vi.fn(async () => answer)
      query.then = (resolve: (value: unknown) => unknown) => resolve({ data: [], error: null })
      return query
    }),
  } as unknown as SupabaseClient
}

/** The step with the avsättning to periodiseringsfond skipped, so the tax is on the överskott itself. */
const build = (supabase: SupabaseClient) =>
  buildDispositionsProposal(supabase, 'company-1', 'period-1', { skip: ['periodiseringsfond_avsattning'] })

/** formatCurrency writes a no-break space between thousands and before kr. */
const plain = (text: string) => text.replace(/\s/g, ' ')

beforeEach(() => {
  vi.mocked(getBookedBolagsskatt).mockResolvedValue(0)
  vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 300_000, beforeTax: 300_000 })
})

describe('the skattereduktion for gåvor in the bolagsskatt the bokslut books', () => {
  it("proposes Skatteverket's example: 300 000 kr överskott and a 10 000 kr gåva give 59 740 kr", async () => {
    const proposal = (await build(supabaseFor('2026-12-31', { '1581': 10_000 }))).proposals.find((p) => p.kind === 'bolagsskatt')

    expect(proposal?.amount).toBe(59_740)
    expect(proposal?.lines.map((line) => [line.account_number, line.debit_amount, line.credit_amount])).toEqual([
      ['8910', 59_740, 0],
      ['2512', 0, 59_740],
    ])
  })

  it('takes the reduced tax as booked when the company booked it by hand, so the year can be closed', async () => {
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(59_740)
    const proposal = await build(supabaseFor('2026-12-31', { '1581': 10_000 }))

    expect(proposal.completedDispositions).toEqual([
      expect.objectContaining({ kind: 'bolagsskatt', amount: 59_740, status: 'booked', warnings: [] }),
    ])
  })

  it('hands the same verdict to a caller that closes the year without the wizard', async () => {
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(59_740)
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 400_000, beforeTax: 400_000 })

    // 400 000 less the 100 000 kr avsättning proposed is the example's 300 000 kr.
    expect(await bookedDispositionCorrections(supabaseFor('2026-12-31', { '1581': 10_000 }), 'company-1', 'period-1')).toEqual([])
  })

  it('still wants the tax before the reduction corrected once 1.16 is filled in, and says what was taken off', async () => {
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(61_800)
    const [tax] = (await build(supabaseFor('2026-12-31', { '1581': 10_000 }))).completedDispositions ?? []

    expect(tax).toMatchObject({ status: 'needs_correction', amount: 61_800 })
    expect(plain(tax.warnings[0])).toContain('bokföringen som den ser ut nu ger 59 740 kr. Skattereduktionen för gåva (punkt 1.16) på 2 060 kr är avdragen.')
  })

  it('leaves the tax before the reduction alone in a closed year: 1.16 was filled in after the close', async () => {
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 400_000, beforeTax: 400_000 })
    const closed = () => bookedDispositionCorrections(supabaseFor('2026-12-31', { '1581': 10_000 }, true), 'company-1', 'period-1')

    for (const booked of [61_800, 59_740]) {
      vi.mocked(getBookedBolagsskatt).mockResolvedValue(booked)
      expect(await closed()).toEqual([])
    }
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(50_000)
    expect(await closed()).toHaveLength(1)
  })

  it('takes the reduction in a year to 30 April, whose 1.16 holds gåvor all paid by then', async () => {
    const proposal = await build(supabaseFor('2027-04-30', { '1581': 10_000 }))

    expect(proposal.proposals.find((p) => p.kind === 'bolagsskatt')?.amount).toBe(59_740)
    expect(proposal.warnings?.some((warning) => warning.includes('1.16')) ?? false).toBe(false)
  })

  it('says where the underlag is entered when a lower tax is booked and 1.16 is empty', async () => {
    vi.mocked(getBookedBolagsskatt).mockResolvedValue(59_740)
    const lower = (await build(supabaseFor('2026-12-31', null))).completedDispositions?.[0]
    expect(lower?.status).toBe('needs_correction')
    expect(lower?.warnings[0]).toContain('fyller du i underlaget i punkt 1.16 på sidan Inkomstdeklaration')

    vi.mocked(getBookedBolagsskatt).mockResolvedValue(70_000)
    const higher = (await build(supabaseFor('2026-12-31', null))).completedDispositions?.[0]
    expect(higher?.warnings[0]).not.toContain('1.16')
  })

  it('books no tax when the reduction takes all of it', async () => {
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 5_000, beforeTax: 5_000 })
    const supabase = supabaseFor('2026-12-31', { '1581': 10_000 })

    expect((await build(supabase)).proposals.find((p) => p.kind === 'bolagsskatt')).toBeUndefined()
    expect(await bolagsskattOnLedger(supabase, 'company-1', 'period-1')).toBe(0)
  })

  it('reads no underlag for a year whose INK2 has no 1.16', async () => {
    const supabase = supabaseFor('2025-12-31', { '1581': 10_000 })
    const proposal = (await build(supabase)).proposals.find((p) => p.kind === 'bolagsskatt')

    expect(proposal?.amount).toBe(61_800)
    expect(supabase.from).not.toHaveBeenCalledWith('ink2_declaration_inputs')
  })

  describe('a year to 31 October 2026, whose 1.16 takes the gåvor of all of 2026', () => {
    // 10 000 kr paid by the balansdag and 10 000 kr after it.
    const october = () => supabaseFor('2026-10-31', { '1581': 20_000 })

    it('proposes the tax without the reduction, and says so', async () => {
      const proposal = await build(october())

      expect(proposal.proposals.find((p) => p.kind === 'bolagsskatt')?.amount).toBe(61_800)
      const said = proposal.warnings?.map(plain).find((warning) => warning.includes('1.16'))
      expect(said).toContain('(20 000 kr) gäller gåvor under hela kalenderåret 2026, också efter balansdagen')
      expect(said).toContain('Är gåvor betalda senast 2026-10-31')
      expect(said).not.toContain('hoppar du över förslaget')
    })

    it('says to skip the proposal when the gåvor can take the whole tax: there is no lower tax to book', async () => {
      vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 5_000, beforeTax: 5_000 })
      const proposal = await build(october())

      expect(proposal.proposals.find((p) => p.kind === 'bolagsskatt')?.amount).toBe(1_030)
      expect(proposal.warnings?.find((warning) => warning.includes('1.16'))).toContain('Blir skatten 0 kr hoppar du över förslaget i stället.')
    })

    it('says the gåvor a lowered tax rests on, since 1.16 does not say when they were paid', async () => {
      vi.mocked(getBookedBolagsskatt).mockResolvedValue(59_740)
      const [lowered] = (await build(october())).completedDispositions ?? []
      expect(lowered.warnings.map(plain)).toEqual([
        'Den bokförda skatten är 2 060 kr lägre än skatten utan skattereduktion för gåva. Det motsvarar gåvor på ungefär 10 000 kr betalda senast 2026-10-31. Kontrollera att det stämmer.',
      ])

      vi.mocked(getBookedBolagsskatt).mockResolvedValue(61_800)
      const [full] = (await build(october())).completedDispositions ?? []
      expect(full.warnings).toEqual([])
    })

    it('takes as booked the tax with none, some or all of the reduction, and nothing outside it', async () => {
      const verdicts = [
        [61_800, 'booked'],
        [59_740, 'booked'],
        [57_680, 'booked'],
        [57_000, 'needs_correction'],
        [61_900, 'needs_correction'],
      ] as const
      for (const [booked, status] of verdicts) {
        vi.mocked(getBookedBolagsskatt).mockResolvedValue(booked)
        const proposal = await build(october())
        expect(proposal.completedDispositions?.[0]).toMatchObject({ amount: booked, status })
        expect(proposal.warnings?.some((warning) => warning.includes('1.16'))).toBe(false)
      }
    })
  })
})
