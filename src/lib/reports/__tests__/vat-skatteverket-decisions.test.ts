/**
 * Skatteverket's stored beslut (lib/reports/vat-skatteverket-decisions.ts): what a
 * /beslutat body is read as, how a decision is kept and read back, and where
 * the decisions say a helårsmoms period of a räkenskapsår starts. The
 * placement through resolvePeriodDates, with the amount check against the
 * books, is in lib/reports/__tests__/helarsmoms-after-decided-periods.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import {
  helarsmomsDecisionsNote,
  readVatDecisionBody,
  readVatDecisions,
  recordVatDecision,
  redovisningsperiodOf,
  yearAfterDecidedPeriods,
  type VatDecision,
} from '../vat-skatteverket-decisions'

const decided = (...periods: Array<[string, number | null]>): VatDecision[] =>
  periods.map(([redovisningsperiod, summaMoms]) => ({ redovisningsperiod, summaMoms }))

describe('readVatDecisionBody', () => {
  it('reads summaMoms and beslutadTidpunkt off a beslut', () => {
    expect(
      readVatDecisionBody({
        redovisningsperiod: '202511',
        beslutadTidpunkt: '2026-01-12T08:00:00Z',
        momsuppgift: { ingaendeMomsAvdrag: 400, summaMoms: -400 },
      }),
    ).toEqual({ summaMoms: -400, decidedAt: '2026-01-12T08:00:00Z' })
  })

  it('reads a zero net as zero and a numeric string as its number', () => {
    expect(readVatDecisionBody({ momsuppgift: { summaMoms: 0 } }).summaMoms).toBe(0)
    expect(readVatDecisionBody({ momsuppgift: { summaMoms: -0 } }).summaMoms).toBe(0)
    expect(readVatDecisionBody({ momsuppgift: { summaMoms: '1250' } }).summaMoms).toBe(1250)
  })

  it('reads no amount from a body that carries no whole krona net, and no time from an unreadable one', () => {
    for (const body of [
      null,
      'beslut',
      [],
      {},
      { momsuppgift: null },
      { momsuppgift: {} },
      { momsuppgift: { summaMoms: 12.5 } },
      { momsuppgift: { summaMoms: '' } },
      { momsuppgift: { summaMoms: 'många' } },
      { summaMoms: 400 },
    ]) {
      expect(readVatDecisionBody(body).summaMoms).toBeNull()
    }
    expect(readVatDecisionBody({ beslutadTidpunkt: 'igår' }).decidedAt).toBeNull()
    expect(readVatDecisionBody({ beslutadTidpunkt: 20260112 }).decidedAt).toBeNull()
  })
})

describe('recordVatDecision', () => {
  it('upserts the decision on the company and period, the newest read replacing the stored one', async () => {
    const { supabase, payloads, findCall } = createTableMockSupabase({ vat_skatteverket_decisions: { data: null } })

    await recordVatDecision(
      supabase as never,
      'company-1',
      '202511',
      { beslutadTidpunkt: '2026-01-12T08:00:00Z', momsuppgift: { summaMoms: -400 } },
      new Date('2026-12-02T22:20:00Z'),
    )

    expect(payloads('vat_skatteverket_decisions', 'upsert')).toEqual([
      {
        company_id: 'company-1',
        redovisningsperiod: '202511',
        summa_moms: -400,
        decided_at: '2026-01-12T08:00:00Z',
        fetched_at: '2026-12-02T22:20:00.000Z',
      },
    ])
    expect(findCall('vat_skatteverket_decisions', 'upsert')?.[1]).toEqual({ onConflict: 'company_id,redovisningsperiod' })
  })

  it('keeps a beslut without an amount as decided, with no amount', async () => {
    const { supabase, payloads } = createTableMockSupabase({ vat_skatteverket_decisions: { data: null } })

    await recordVatDecision(supabase as never, 'company-1', '202509', {})

    expect(payloads('vat_skatteverket_decisions', 'upsert')).toEqual([
      expect.objectContaining({ redovisningsperiod: '202509', summa_moms: null, decided_at: null }),
    ])
  })

  it('refuses a period that is not YYYYMM before writing, and throws a failed write', async () => {
    const { supabase, payloads } = createTableMockSupabase({
      vat_skatteverket_decisions: { data: null, error: { message: 'boom' } },
    })

    await expect(recordVatDecision(supabase as never, 'company-1', '2025-11', {})).rejects.toThrow('Not a redovisningsperiod')
    expect(payloads('vat_skatteverket_decisions', 'upsert')).toEqual([])
    await expect(recordVatDecision(supabase as never, 'company-1', '202511', {})).rejects.toThrow(
      'vat_skatteverket_decisions write failed: boom',
    )
  })
})

describe('readVatDecisions', () => {
  it("reads the company's decisions in the range, oldest first, and nothing of another company's", async () => {
    const { supabase } = createRowsMockSupabase({
      vat_skatteverket_decisions: [
        { company_id: 'c', redovisningsperiod: '202511', summa_moms: -400 },
        { company_id: 'c', redovisningsperiod: '202503', summa_moms: 1200 },
        { company_id: 'c', redovisningsperiod: '202411', summa_moms: 10 },
        { company_id: 'c', redovisningsperiod: '202512', summa_moms: 20 },
        { company_id: 'other', redovisningsperiod: '202506', summa_moms: 30 },
      ],
    })

    await expect(readVatDecisions(supabase as never, 'c', '202412', '202511')).resolves.toEqual(
      decided(['202503', 1200], ['202511', -400]),
    )
  })

  it('reads a missing amount as none', async () => {
    const { supabase } = createRowsMockSupabase({
      vat_skatteverket_decisions: [{ company_id: 'c', redovisningsperiod: '202511', summa_moms: null }],
    })

    await expect(readVatDecisions(supabase as never, 'c', '202412', '202511')).resolves.toEqual(decided(['202511', null]))
  })

  it('reads none while the table is not deployed yet, and throws any other failed read', async () => {
    const notYet = createTableMockSupabase({
      vat_skatteverket_decisions: { data: null, error: { code: 'PGRST205', message: 'not in the schema cache' } },
    })
    await expect(readVatDecisions(notYet.supabase as never, 'c', '202412', '202511')).resolves.toEqual([])

    const broken = createTableMockSupabase({
      vat_skatteverket_decisions: { data: null, error: { code: '57014', message: 'canceling statement' } },
    })
    await expect(readVatDecisions(broken.supabase as never, 'c', '202412', '202511')).rejects.toThrow(
      'vat_skatteverket_decisions read failed: canceling statement',
    )
  })
})

describe('yearAfterDecidedPeriods', () => {
  const BROKEN_YEAR = { period_start: '2024-12-01', period_end: '2025-11-30' }

  it('places a räkenskapsår declared in quarters up to a switch after its last decided quarter, with the decision for its last month', () => {
    expect(
      yearAfterDecidedPeriods(
        BROKEN_YEAR,
        decided(['202412', -900], ['202503', -1200], ['202506', -700], ['202509', -300], ['202511', -400]),
      ),
    ).toEqual({
      lastDecidedPeriod: '202509',
      remainderStart: '2025-10-01',
      yearEndPeriod: '202511',
      yearEndDecidedNet: -400,
    })
  })

  it('finds the last decided period whatever the order and gaps of the decisions read', () => {
    expect(
      yearAfterDecidedPeriods(BROKEN_YEAR, decided(['202511', -400], ['202506', -700], ['202509', null])),
    ).toMatchObject({ lastDecidedPeriod: '202509', remainderStart: '2025-10-01', yearEndDecidedNet: -400 })
  })

  it('leaves a year without a separately decided period alone, a helårsmoms year with its own decision too', () => {
    expect(yearAfterDecidedPeriods(BROKEN_YEAR, [])).toBeNull()
    expect(yearAfterDecidedPeriods(BROKEN_YEAR, decided(['202511', -6150]))).toBeNull()
    // Decisions before the räkenskapsår starts or after it ends are another year's.
    expect(yearAfterDecidedPeriods(BROKEN_YEAR, decided(['202411', 10], ['202512', 20], ['202602', 30]))).toBeNull()
  })

  it('carries no amount when the period ending with the räkenskapsår has no decision, or one without an amount', () => {
    expect(yearAfterDecidedPeriods(BROKEN_YEAR, decided(['202509', -300]))).toMatchObject({
      yearEndPeriod: '202511',
      yearEndDecidedNet: null,
    })
    expect(yearAfterDecidedPeriods(BROKEN_YEAR, decided(['202509', -300], ['202511', null]))).toMatchObject({
      yearEndDecidedNet: null,
    })
  })

  it('places a calendar räkenskapsår declared in quarters through the switch after its third quarter', () => {
    expect(
      yearAfterDecidedPeriods(
        { period_start: '2025-01-01', period_end: '2025-12-31' },
        decided(['202503', 1], ['202506', 2], ['202509', 3], ['202512', 4]),
      ),
    ).toEqual({ lastDecidedPeriod: '202509', remainderStart: '2025-10-01', yearEndPeriod: '202512', yearEndDecidedNet: 4 })
  })

  it('places a year declared monthly up to a switch after its eleventh month, across the turn of a calendar year', () => {
    const months = ['202504', '202505', '202506', '202507', '202508', '202509', '202510', '202511', '202512', '202601', '202602']
    expect(
      yearAfterDecidedPeriods(
        { period_start: '2025-04-01', period_end: '2026-03-31' },
        decided(...months.map((m): [string, number] => [m, 100]), ['202603', 55]),
      ),
    ).toEqual({ lastDecidedPeriod: '202602', remainderStart: '2026-03-01', yearEndPeriod: '202603', yearEndDecidedNet: 55 })
    expect(
      yearAfterDecidedPeriods({ period_start: '2025-01-01', period_end: '2025-12-31' }, decided(['202511', 1])),
    ).toMatchObject({ remainderStart: '2025-12-01' })
  })

  it('reads a first räkenskapsår that starts mid-month by its months', () => {
    expect(
      yearAfterDecidedPeriods({ period_start: '2025-07-03', period_end: '2026-12-31' }, decided(['202507', 5], ['202612', 9])),
    ).toEqual({ lastDecidedPeriod: '202507', remainderStart: '2025-08-01', yearEndPeriod: '202612', yearEndDecidedNet: 9 })
  })
})

describe('redovisningsperiodOf', () => {
  it('names the month of a date as Skatteverket does', () => {
    expect(redovisningsperiodOf('2025-11-30')).toBe('202511')
    expect(redovisningsperiodOf('2024-12-01')).toBe('202412')
  })
})

describe('helarsmomsDecisionsNote', () => {
  const PLACED = {
    fiscalYearStart: '2024-12-01',
    lastDecidedPeriod: '202509',
    remainderStart: '2025-10-01',
    yearEndPeriod: '202511',
  }

  it('says where the period starts and why when the decision matches the books', () => {
    const note = helarsmomsDecisionsNote(
      { ...PLACED, applied: true, yearEndDecidedNet: -400, remainderNet: -400 },
      '2025-11-30',
    )
    expect(note).toContain('Helårsperioden börjar 2025-10-01, inte 2024-12-01')
    expect(note).toContain('till och med 202509')
    expect(note).toContain('(summaMoms -400 kr) stämmer med bokföringen 2025-10-01..2025-11-30')
  })

  it('says the whole year is kept and what to fetch when no decided amount is stored', () => {
    const note = helarsmomsDecisionsNote(
      { ...PLACED, applied: false, yearEndDecidedNet: null, remainderNet: null },
      '2025-11-30',
    )
    expect(note).toContain('Perioden omfattar hela räkenskapsåret 2024-12-01..2025-11-30')
    expect(note).toContain('Hämta beslutet för 202511 (gnubok_vat_declaration_status, state decided)')
  })

  it('names both amounts when they differ', () => {
    const note = helarsmomsDecisionsNote(
      { ...PLACED, applied: false, yearEndDecidedNet: -350, remainderNet: -400 },
      '2025-11-30',
    )
    expect(note).toContain('Beslutet för 202511 (summaMoms -350 kr) stämmer inte med bokföringen 2025-10-01..2025-11-30 (-400 kr)')
  })
})
