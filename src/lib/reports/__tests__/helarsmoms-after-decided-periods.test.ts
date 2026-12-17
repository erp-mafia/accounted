/**
 * A helårsmoms period after a switch from kvartalsmoms (resolvePeriodDates,
 * placeYearByDecisions).
 *
 * The case: an aktiebolag with räkenskapsår 2024-12-01..2025-11-30 moves to
 * helårsmoms. A change to a beskattningsår applies after the end of the
 * beskattningsår in which Skatteverket was told (SFL 26 kap. 16 §), so that
 * year is declared in quarters: Skatteverket holds decisions for 202412,
 * 202503, 202506 and 202509, and one for 202511, the period ending with the
 * räkenskapsår. The helårsmoms period was the whole räkenskapsår, so the
 * report and the momsredovisning counted December to September again,
 * December's reverse charge included.
 *
 * The period now starts after the last quarter Skatteverket decided, and only
 * when its decision for 202511 equals the books' net from there. Otherwise,
 * or with no such decision stored, it stays the whole räkenskapsår and says
 * why. A year without a separately decided period is untouched. The amounts
 * are made up; the shape is the case's.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/reports/data-status', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/data-status')>()),
  buildRangeDataStatus: vi.fn(async () => null),
}))

import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { computeVatDeclaration, resolvePeriodDates } from '../vat-declaration'
import { buildVatSettlementProposal } from '../vat-settlement'
import { computeVatReport } from '../vat-close-check'
import { buildFiledAmounts } from '../vat-manual-filing'

type Line = { date: string; account: string; debit: number; credit: number }

const FY_2425 = { id: 'fy-2425', company_id: 'c', name: 'Räkenskapsår 2024/2025', period_start: '2024-12-01', period_end: '2025-11-30' }
const FY_2526 = { id: 'fy-2526', company_id: 'c', name: 'Räkenskapsår 2025/2026', period_start: '2025-12-01', period_end: '2026-11-30' }

/** Input VAT through the year and a reverse-charge purchase in December, already declared in 202412. */
const LINES: Line[] = [
  { date: '2024-12-16', account: '4531', debit: 1000, credit: 0 },
  { date: '2024-12-16', account: '2614', debit: 0, credit: 250 },
  { date: '2024-12-16', account: '2645', debit: 250, credit: 0 },
  { date: '2024-12-20', account: '2641', debit: 1250, credit: 0 },
  { date: '2025-02-10', account: '2641', debit: 2000, credit: 0 },
  { date: '2025-05-12', account: '2641', debit: 1500, credit: 0 },
  { date: '2025-08-11', account: '2641', debit: 1000, credit: 0 },
  { date: '2025-10-02', account: '2641', debit: 350, credit: 0 },
  { date: '2025-11-24', account: '2641', debit: 50.3, credit: 0 },
]

/** The net as filed for the months after the last quarter, and for the whole räkenskapsår. */
const REMAINDER_NET = -400
const WHOLE_YEAR_NET = -6150

const QUARTERS = [
  { company_id: 'c', redovisningsperiod: '202412', summa_moms: -1500 },
  { company_id: 'c', redovisningsperiod: '202503', summa_moms: -2000 },
  { company_id: 'c', redovisningsperiod: '202506', summa_moms: -1500 },
  { company_id: 'c', redovisningsperiod: '202509', summa_moms: -1000 },
]

function books(decisions: Array<{ company_id: string; redovisningsperiod: string; summa_moms: number | null }>) {
  const mock = createRowsMockSupabase({
    fiscal_periods: [FY_2425, FY_2526],
    vat_skatteverket_decisions: decisions,
    company_settings: [{ company_id: 'c', moms_period: 'yearly', fiscal_year_start_month: 12, entity_type: 'aktiebolag' }],
  })
  const ledgerReads: Array<{ start: string; end: string }> = []
  // get_vat_declaration_totals over the period asked for: the per-account
  // sums of the lines dated in it, on the accounts asked for.
  mock.setTable('rpc:get_vat_declaration_totals', (chain) => {
    const params = chain[0]!.args[0] as { p_start: string; p_end: string; p_accounts: string[] }
    ledgerReads.push({ start: params.p_start, end: params.p_end })
    const totals = new Map<string, { debit: number; credit: number }>()
    for (const line of LINES) {
      if (line.date < params.p_start || line.date > params.p_end || !params.p_accounts.includes(line.account)) continue
      const t = totals.get(line.account) ?? { debit: 0, credit: 0 }
      t.debit += line.debit
      t.credit += line.credit
      totals.set(line.account, t)
    }
    return {
      data: {
        totals: [...totals].map(([account_number, t]) => ({ account_number, ...t })),
        settlement_shaped_entries: [],
        source_type_counts: {},
      },
      error: null,
    }
  })
  return { supabase: mock.supabase as never, ledgerReads }
}

describe('helårsmoms after a switch from kvartalsmoms: Skatteverket decided the quarters, and 202511', () => {
  it('starts the period after the last decided quarter when the decision for 202511 equals the books from there', async () => {
    const { supabase } = books([...QUARTERS, { company_id: 'c', redovisningsperiod: '202511', summa_moms: REMAINDER_NET }])

    await expect(resolvePeriodDates(supabase, 'c', 'yearly', 2025, 1)).resolves.toEqual({
      start: '2025-10-01',
      end: '2025-11-30',
      source: 'fiscal_period',
      helarsmomsDecisions: {
        applied: true,
        fiscalYearStart: '2024-12-01',
        lastDecidedPeriod: '202509',
        remainderStart: '2025-10-01',
        yearEndPeriod: '202511',
        yearEndDecidedNet: REMAINDER_NET,
        remainderNet: REMAINDER_NET,
      },
    })
    // The räkenskapsår picked on the Moms page resolves the same way.
    await expect(resolvePeriodDates(supabase, 'c', 'yearly', 2025, 1, 'fy-2425')).resolves.toMatchObject({
      start: '2025-10-01',
      end: '2025-11-30',
    })
  })

  it('never falls back to another year when the read of the picked one failed', async () => {
    const mock = createTableMockSupabase({
      fiscal_periods: [
        { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
        { data: [FY_2425, FY_2526] },
      ],
      vat_skatteverket_decisions: { data: [] },
    })
    await expect(
      resolvePeriodDates(mock.supabase as never, 'c', 'yearly', 2026, 1, 'fy-2425'),
    ).rejects.toMatchObject({ code: '57014' })
  })

  it('declares the months after the last quarter only: no quarter and no reverse charge of December counted again', async () => {
    const { supabase } = books([...QUARTERS, { company_id: 'c', redovisningsperiod: '202511', summa_moms: REMAINDER_NET }])

    const { declaration } = await computeVatDeclaration(supabase, 'c', 'yearly', 2025, 1)

    expect(declaration.period).toMatchObject({ start: '2025-10-01', end: '2025-11-30' })
    expect(declaration.rutor).toMatchObject({ ruta22: 0, ruta30: 0, ruta48: 400.3 })
    expect(buildFiledAmounts(declaration.rutor).net).toBe(REMAINDER_NET)
    expect(declaration.helarsmomsDecisions).toMatchObject({ applied: true, remainderStart: '2025-10-01' })
  })

  it('books the momsredovisning of the same months', async () => {
    const { supabase } = books([...QUARTERS, { company_id: 'c', redovisningsperiod: '202511', summa_moms: REMAINDER_NET }])

    const proposal = await buildVatSettlementProposal(supabase, 'c', 'yearly', 2025, 1)

    expect(proposal.period).toMatchObject({ start: '2025-10-01', end: '2025-11-30' })
    expect(proposal.filed_net).toBe(REMAINDER_NET)
    expect(proposal.lines.find((line) => line.account_number === '2641')).toMatchObject({ credit_amount: 400.3 })
    expect(proposal.lines.some((line) => ['2614', '2645'].includes(line.account_number))).toBe(false)
  })

  it('tells the agent report where the period starts and why', async () => {
    const { supabase } = books([...QUARTERS, { company_id: 'c', redovisningsperiod: '202511', summa_moms: REMAINDER_NET }])

    const report = await computeVatReport({ period_type: 'yearly', year: 2025, period: 1 }, 'c', supabase)

    expect(report.period).toMatchObject({ start: '2025-10-01', end: '2025-11-30' })
    expect(report.net_filed).toBe(REMAINDER_NET)
    expect(report.warnings).toContainEqual(expect.stringContaining('Helårsperioden börjar 2025-10-01, inte 2024-12-01'))
  })

  it('keeps the whole räkenskapsår when the decision for 202511 is not the books\' net from October, naming both', async () => {
    // A decision that covered the whole year would equal the whole-year net:
    // then the whole year is what was decided.
    for (const summa of [WHOLE_YEAR_NET, -350]) {
      const { supabase } = books([...QUARTERS, { company_id: 'c', redovisningsperiod: '202511', summa_moms: summa }])

      const { declaration } = await computeVatDeclaration(supabase, 'c', 'yearly', 2025, 1)

      expect(declaration.period).toMatchObject({ start: '2024-12-01', end: '2025-11-30' })
      expect(buildFiledAmounts(declaration.rutor).net).toBe(WHOLE_YEAR_NET)
      expect(declaration.helarsmomsDecisions).toEqual({
        applied: false,
        fiscalYearStart: '2024-12-01',
        lastDecidedPeriod: '202509',
        remainderStart: '2025-10-01',
        yearEndPeriod: '202511',
        yearEndDecidedNet: summa,
        remainderNet: REMAINDER_NET,
      })
    }
  })

  it('keeps the whole räkenskapsår, saying the decision for 202511 is missing, without reading the books for it', async () => {
    for (const decisions of [QUARTERS, [...QUARTERS, { company_id: 'c', redovisningsperiod: '202511', summa_moms: null }]]) {
      const { supabase, ledgerReads } = books(decisions)

      const resolved = await resolvePeriodDates(supabase, 'c', 'yearly', 2025, 1)

      expect(resolved).toMatchObject({ start: '2024-12-01', end: '2025-11-30' })
      expect(resolved.helarsmomsDecisions).toMatchObject({ applied: false, yearEndDecidedNet: null, remainderNet: null })
      expect(ledgerReads).toEqual([])

      const report = await computeVatReport({ period_type: 'yearly', year: 2025, period: 1 }, 'c', supabase)
      expect(report.warnings).toContainEqual(expect.stringContaining('Hämta beslutet för 202511'))
    }
  })
})

describe('helårsmoms without a switch: unchanged', () => {
  it('keeps the whole räkenskapsår and says nothing when Skatteverket decided no earlier period in it', async () => {
    // The next räkenskapsår of the same company is its first helårsmoms year:
    // the quarters of the year before and the 404 for 202512 decide nothing in it.
    const { supabase, ledgerReads } = books([
      ...QUARTERS,
      { company_id: 'c', redovisningsperiod: '202511', summa_moms: REMAINDER_NET },
      { company_id: 'c', redovisningsperiod: '202611', summa_moms: -900 },
    ])

    await expect(resolvePeriodDates(supabase, 'c', 'yearly', 2026, 1)).resolves.toEqual({
      start: '2025-12-01',
      end: '2026-11-30',
      source: 'fiscal_period',
    })
    expect(ledgerReads).toEqual([])
  })

  it('keeps a helårsmoms year with only its own decision, and one with no decision at all', async () => {
    for (const decisions of [[{ company_id: 'c', redovisningsperiod: '202511', summa_moms: WHOLE_YEAR_NET }], []]) {
      const { supabase } = books(decisions)

      const { declaration } = await computeVatDeclaration(supabase, 'c', 'yearly', 2025, 1)

      expect(declaration.period).toMatchObject({ start: '2024-12-01', end: '2025-11-30' })
      expect(declaration).not.toHaveProperty('helarsmomsDecisions')
      expect(buildFiledAmounts(declaration.rutor).net).toBe(WHOLE_YEAR_NET)
    }
  })

  it('never reads the decisions for a quarter or a month: those are calendar periods', async () => {
    const { supabase, ledgerReads } = books([...QUARTERS])

    await expect(resolvePeriodDates(supabase, 'c', 'quarterly', 2025, 4)).resolves.toEqual({
      start: '2025-10-01',
      end: '2025-12-31',
      source: 'calendar',
    })
    expect(ledgerReads).toEqual([])
  })
})
