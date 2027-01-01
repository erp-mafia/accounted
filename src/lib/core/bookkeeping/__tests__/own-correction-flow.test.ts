/**
 * A rättelse of a verifikat a register names goes through the register's own
 * flow while that flow can act: the year's opening balance (Korrigera
 * ingående balanser), a booked salary run's verifikat (Korrigera
 * lönekörning), a planenlig avskrivning (Återför, then the register books
 * the year again) and the verifikat a booked K3 transition was posted with
 * (Återför, then the transition is booked again under Bokslut). So does the
 * year's own currency revaluation (Återför, then the close values the year
 * again), known by its type. Moved out of
 * a locked year, and in every state the flow itself refuses, the generic
 * rättelse stays allowed. Every other verifikat passes with no read.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import {
  BookkeepingDatabaseError,
  CurrencyRevaluationCorrectionOwnFlowError,
  DepreciationCorrectionOwnFlowError,
  K3TransitionCorrectionOwnFlowError,
  OpeningBalanceCorrectionOwnFlowError,
  SalaryRunCorrectionOwnFlowError,
} from '@/lib/bookkeeping/errors'
import { classifyError } from '@/lib/errors/get-structured-error'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import {
  assertNoOwnCorrectionFlow,
  refuseK3TransitionCorrection,
  SALARY_RUN_OWN_FLOW_HINT,
  salaryRunOwnFlowRefusal,
} from '../own-correction-flow'

const COMPANY = 'company-1'
const OPEN = { moved: false }
const MOVED = { moved: true }

const YEAR_2026 = {
  id: 'fp-2026',
  company_id: COMPANY,
  period_start: '2026-01-01',
  period_end: '2026-12-31',
  is_closed: false,
  locked_at: null,
  opening_balances_set: true,
  opening_balance_entry_id: 'je-ib',
}

/** A verifikat booked in 2026 that names nothing. */
const IN_2026 = { source_id: null, fiscal_period_id: 'fp-2026' }

beforeEach(() => vi.clearAllMocks())

describe('a verifikat no register names', () => {
  it.each(['manual', 'bank_transaction', 'invoice_cash_payment', 'correction', null])(
    '%s passes with no read',
    async (sourceType) => {
      const { supabase, tables } = createRowsMockSupabase({})
      await expect(
        assertNoOwnCorrectionFlow(supabase as never, COMPANY, { ...IN_2026, id: 'je-1', entry_date: '2026-03-10', source_type: sourceType }, OPEN),
      ).resolves.toBeUndefined()
      expect(tables()).toEqual([])
    },
  )
})

describe('the year\'s opening balance', () => {
  const ib = { ...IN_2026, id: 'je-ib', entry_date: '2026-01-01', source_type: 'opening_balance' }

  it('is refused in an open year, naming the year', async () => {
    const { supabase } = createRowsMockSupabase({ fiscal_periods: [{ ...YEAR_2026 }], journal_entries: [] })
    const refusal = assertNoOwnCorrectionFlow(supabase as never, COMPANY, ib, OPEN)
    await expect(refusal).rejects.toBeInstanceOf(OpeningBalanceCorrectionOwnFlowError)
    await expect(refusal).rejects.toMatchObject({ code: 'OPENING_BALANCE_CORRECTION_OWN_FLOW', fiscalPeriodId: 'fp-2026' })
  })

  it('is allowed when the correction would be moved (never reached for an IB: its date is fixed)', async () => {
    const { supabase, tables } = createRowsMockSupabase({ fiscal_periods: [{ ...YEAR_2026 }] })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, ib, MOVED)).resolves.toBeUndefined()
    expect(tables()).toEqual([])
  })

  it('is allowed once a bokslut is posted in the year: Rätta ingående balanser refuses until it is reversed', async () => {
    const { supabase } = createRowsMockSupabase({
      fiscal_periods: [{ ...YEAR_2026 }],
      journal_entries: [
        { id: 'je-close', company_id: COMPANY, fiscal_period_id: 'fp-2026', source_type: 'year_end', status: 'posted' },
      ],
    })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, ib, OPEN)).resolves.toBeUndefined()
  })

  it('is refused when the year\'s only year_end verifikat is reversed', async () => {
    const { supabase } = createRowsMockSupabase({
      fiscal_periods: [{ ...YEAR_2026 }],
      journal_entries: [
        { id: 'je-close', company_id: COMPANY, fiscal_period_id: 'fp-2026', source_type: 'year_end', status: 'reversed' },
      ],
    })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, ib, OPEN)).rejects.toBeInstanceOf(
      OpeningBalanceCorrectionOwnFlowError,
    )
  })

  it('is allowed when no year names it (an IB booked without the pointer, or one already replaced)', async () => {
    const unlinked = createRowsMockSupabase({ fiscal_periods: [{ ...YEAR_2026, opening_balance_entry_id: 'je-other' }] })
    await expect(assertNoOwnCorrectionFlow(unlinked.supabase as never, COMPANY, ib, OPEN)).resolves.toBeUndefined()
    const notSet = createRowsMockSupabase({ fiscal_periods: [{ ...YEAR_2026, opening_balances_set: false }] })
    await expect(assertNoOwnCorrectionFlow(notSet.supabase as never, COMPANY, ib, OPEN)).resolves.toBeUndefined()
  })

  it('is allowed when the year\'s first day is behind the company lock date though the verifikat\'s own day is not', async () => {
    const { supabase } = createRowsMockSupabase({
      fiscal_periods: [{ ...YEAR_2026 }],
      journal_entries: [],
      company_settings: [{ company_id: COMPANY, bookkeeping_locked_through: '2026-01-01' }],
    })
    const lateIb = { ...ib, entry_date: '2026-01-02' }
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, lateIb, OPEN)).resolves.toBeUndefined()
  })

  it('reads company-scoped, by the pointer', async () => {
    const { supabase, findCalls } = createRowsMockSupabase({ fiscal_periods: [], journal_entries: [] })
    await assertNoOwnCorrectionFlow(supabase as never, COMPANY, ib, OPEN)
    expect(findCalls('fiscal_periods', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['opening_balance_entry_id', 'je-ib'],
    ])
  })

  it('throws on a failed read: unknown is never let through', async () => {
    const { supabase } = createTableMockSupabase({ fiscal_periods: { data: null, error: { message: 'boom' } } })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, ib, OPEN)).rejects.toBeInstanceOf(
      BookkeepingDatabaseError,
    )
  })
})

describe('a booked salary run\'s verifikat', () => {
  const run = (overrides: Record<string, unknown> = {}) => ({
    id: 'run-1',
    company_id: COMPANY,
    status: 'booked',
    salary_entry_id: 'je-salary',
    avgifter_entry_id: 'je-avgifter',
    vacation_entry_id: null,
    pension_entry_id: null,
    ...overrides,
  })
  const entry = (id: string, entryDate = '2026-03-25', status = 'posted') => ({
    id,
    company_id: COMPANY,
    entry_date: entryDate,
    status,
  })
  const voucher = (id = 'je-salary', sourceId: string | null = 'run-1') => ({
    id,
    entry_date: '2026-03-25',
    source_type: 'salary_payment',
    source_id: sourceId,
    fiscal_period_id: 'fp-2026',
  })

  it.each(['je-salary', 'je-avgifter'])('%s is refused in an open year, naming the run', async (id) => {
    const { supabase, tables } = createRowsMockSupabase({
      salary_runs: [run()],
      journal_entries: [entry('je-salary'), entry('je-avgifter')],
    })
    const refusal = assertNoOwnCorrectionFlow(supabase as never, COMPANY, voucher(id), OPEN)
    await expect(refusal).rejects.toBeInstanceOf(SalaryRunCorrectionOwnFlowError)
    await expect(refusal).rejects.toMatchObject({ code: 'SALARY_RUN_CORRECTION_OWN_FLOW', salaryRunId: 'run-1' })
    // Every verifikat of the run is on the payment date, which is open: no lock read.
    expect(tables()).toEqual(['salary_runs', 'journal_entries'])
  })

  it('is allowed when the correction is moved out of a locked year: Korrigera lönekörning cannot reverse there', async () => {
    const { supabase, tables } = createRowsMockSupabase({ salary_runs: [run()] })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, voucher(), MOVED)).resolves.toBeUndefined()
    expect(tables()).toEqual([])
  })

  it.each(['paid', 'approved', 'corrected'])('is allowed for a %s run: Korrigera lönekörning corrects booked runs only', async (status) => {
    const { supabase } = createRowsMockSupabase({ salary_runs: [run({ status })], journal_entries: [entry('je-salary')] })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, voucher(), OPEN)).resolves.toBeUndefined()
  })

  it('is allowed for a verifikat the run does not name, or one that names no run', async () => {
    const { supabase } = createRowsMockSupabase({ salary_runs: [run()], journal_entries: [] })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, voucher('je-stray'), OPEN)).resolves.toBeUndefined()
    await expect(
      assertNoOwnCorrectionFlow(supabase as never, COMPANY, voucher('je-closure', 'closure-1'), OPEN),
    ).resolves.toBeUndefined()
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, voucher('je-none', null), OPEN)).resolves.toBeUndefined()
  })

  it('is allowed when another verifikat of the run is behind a lock: Korrigera lönekörning would stop at it', async () => {
    const { supabase } = createRowsMockSupabase({
      salary_runs: [run()],
      journal_entries: [entry('je-salary'), entry('je-avgifter', '2026-02-28')],
      company_settings: [{ company_id: COMPANY, bookkeeping_locked_through: '2026-02-28' }],
      fiscal_periods: [{ ...YEAR_2026 }],
    })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, voucher(), OPEN)).resolves.toBeUndefined()
  })

  it('is refused when the run\'s other verifikat lie on another open day', async () => {
    const { supabase } = createRowsMockSupabase({
      salary_runs: [run()],
      journal_entries: [entry('je-salary'), entry('je-avgifter', '2026-03-31')],
      company_settings: [{ company_id: COMPANY, bookkeeping_locked_through: '2026-02-28' }],
      fiscal_periods: [{ ...YEAR_2026 }],
    })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, voucher(), OPEN)).rejects.toBeInstanceOf(
      SalaryRunCorrectionOwnFlowError,
    )
  })

  it('reads company-scoped, by the run id the verifikat names', async () => {
    const { supabase, findCalls } = createRowsMockSupabase({ salary_runs: [] })
    await assertNoOwnCorrectionFlow(supabase as never, COMPANY, voucher(), OPEN)
    expect(findCalls('salary_runs', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['id', 'run-1'],
    ])
  })

  it('throws on a failed read: unknown is never let through', async () => {
    const { supabase } = createTableMockSupabase({ salary_runs: { data: null, error: { message: 'boom' } } })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, voucher(), OPEN)).rejects.toBeInstanceOf(
      BookkeepingDatabaseError,
    )
  })
})

describe('the inline rättelse refusal of a booked salary run\'s verifikat (correct_entry_lines_inline, correct_entry_metadata)', () => {
  it('is the error correctEntry throws for it, naming the run the DETAIL carries', () => {
    const refusal = salaryRunOwnFlowRefusal({ hint: SALARY_RUN_OWN_FLOW_HINT, details: 'run-1' })
    expect(refusal).toBeInstanceOf(SalaryRunCorrectionOwnFlowError)
    expect(refusal).toMatchObject({ code: 'SALARY_RUN_CORRECTION_OWN_FLOW', salaryRunId: 'run-1' })
    expect(classifyError(refusal)).toMatchObject({ code: 'SALARY_RUN_CORRECTION_OWN_FLOW', details: { salaryRunId: 'run-1' } })
  })

  it.each([
    ['another hint', { hint: 'salary_run_in_bank_payment', details: 'run-1' }],
    ['no hint', { details: 'run-1' }],
    ['no run id', { hint: SALARY_RUN_OWN_FLOW_HINT, details: '' }],
    ['a null hint and detail', { hint: null, details: null }],
  ])('is null for %s', (_label, error) => {
    expect(salaryRunOwnFlowRefusal(error)).toBeNull()
  })

  it('is raised by the newest definition with this HINT and the registry\'s Swedish sentence', () => {
    const dir = resolve(__dirname, '../../../../../supabase/migrations')
    const newest = readdirSync(dir)
      .filter((file) => file.endsWith('.sql'))
      .sort()
      .map((file) => readFileSync(resolve(dir, file), 'utf8'))
      .filter((sql) => sql.includes('CREATE OR REPLACE FUNCTION public.correct_entry_lines_inline('))
      .pop()
    expect(newest).toBeDefined()
    expect(newest).toContain(`HINT = '${SALARY_RUN_OWN_FLOW_HINT}'`)
    expect(newest).toContain(`RAISE EXCEPTION '${getErrorEntry('SALARY_RUN_CORRECTION_OWN_FLOW')?.message_sv}'`)
  })

  it('is raised by the newest correct_entry_metadata for a date change only, with this HINT and the same sentence', () => {
    const dir = resolve(__dirname, '../../../../../supabase/migrations')
    const head = 'CREATE OR REPLACE FUNCTION public.correct_entry_metadata('
    const sql = readdirSync(dir)
      .filter((file) => file.endsWith('.sql'))
      .sort()
      .map((file) => readFileSync(resolve(dir, file), 'utf8'))
      .filter((text) => text.includes(head))
      .pop()
    expect(sql).toBeDefined()
    // The function alone: from its CREATE to the end of its body.
    const start = sql!.indexOf(head)
    const bodyStart = sql!.indexOf('AS $function$', start) + 'AS $function$'.length
    const fn = sql!.slice(start, sql!.indexOf('$function$', bodyStart))
    expect(fn).toContain("IF v_new_date <> v_entry.entry_date AND v_entry.source_type = 'salary_payment' THEN")
    expect(fn).toContain(`HINT = '${SALARY_RUN_OWN_FLOW_HINT}'`)
    expect(fn).toContain(`RAISE EXCEPTION '${getErrorEntry('SALARY_RUN_CORRECTION_OWN_FLOW')?.message_sv}'`)
  })
})

describe('a planenlig avskrivning in the asset register', () => {
  const depreciation = { ...IN_2026, id: 'je-dep', entry_date: '2026-12-31', source_type: 'year_end' }

  it('is refused in an open year, naming the asset', async () => {
    const { supabase } = createRowsMockSupabase({
      depreciation_schedules: [{ id: 'ds-1', company_id: COMPANY, asset_id: 'asset-1', journal_entry_id: 'je-dep' }],
    })
    const refusal = assertNoOwnCorrectionFlow(supabase as never, COMPANY, depreciation, OPEN)
    await expect(refusal).rejects.toBeInstanceOf(DepreciationCorrectionOwnFlowError)
    await expect(refusal).rejects.toMatchObject({ code: 'DEPRECIATION_CORRECTION_OWN_FLOW', assetId: 'asset-1' })
  })

  it('is allowed when the correction would be moved (never reached for year_end: its date is fixed)', async () => {
    const { supabase, tables } = createRowsMockSupabase({
      depreciation_schedules: [{ id: 'ds-1', company_id: COMPANY, asset_id: 'asset-1', journal_entry_id: 'je-dep' }],
    })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, depreciation, MOVED)).resolves.toBeUndefined()
    expect(tables()).toEqual([])
  })

  it('is allowed for a year_end verifikat the register does not name (a bokslut)', async () => {
    const { supabase } = createRowsMockSupabase({
      depreciation_schedules: [{ id: 'ds-1', company_id: COMPANY, asset_id: 'asset-1', journal_entry_id: 'je-other' }],
    })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, depreciation, OPEN)).resolves.toBeUndefined()
  })

  it('throws on a failed read: unknown is never let through', async () => {
    const { supabase } = createTableMockSupabase({ depreciation_schedules: { data: null, error: { message: 'boom' } } })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, depreciation, OPEN)).rejects.toBeInstanceOf(
      BookkeepingDatabaseError,
    )
  })
})

// The verifikat a booked transition to K3 was posted with
// (k3_transitions.journal_entry_id). Not moved, a rättelse's storno reverses
// it, which opens the transition again, and its corrected verifikat books the
// adjustment as an ordinary verifikat: booked again under Bokslut, the
// transition would stand twice. Moved past a lock, nothing is written to it
// and the transition stays booked on it.
describe('the verifikat a booked K3 transition was posted with', () => {
  const transitionVoucher = { ...IN_2026, id: 'je-k3', entry_date: '2026-01-01', source_type: 'system' }
  const TRANSITION = { id: 'k3t-1', company_id: COMPANY, fiscal_period_id: 'fp-2026', journal_entry_id: 'je-k3' }

  it('is refused in an open year, naming the verifikat, with one read of the transition', async () => {
    const { supabase, tables } = createRowsMockSupabase({ k3_transitions: [{ ...TRANSITION }] })
    const refusal = assertNoOwnCorrectionFlow(supabase as never, COMPANY, transitionVoucher, OPEN)
    await expect(refusal).rejects.toBeInstanceOf(K3TransitionCorrectionOwnFlowError)
    await expect(refusal).rejects.toMatchObject({ code: 'K3_TRANSITION_CORRECTION_OWN_FLOW', journalEntryId: 'je-k3' })
    expect(tables()).toEqual(['k3_transitions'])
  })

  it('is allowed when the correction is moved out of a locked year: the transition stays booked on it', async () => {
    const { supabase, tables } = createRowsMockSupabase({ k3_transitions: [{ ...TRANSITION }] })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, transitionVoucher, MOVED)).resolves.toBeUndefined()
    expect(tables()).toEqual([])
  })

  it('is allowed for a system verifikat the transition does not name, or with no transition at all', async () => {
    const other = createRowsMockSupabase({ k3_transitions: [{ ...TRANSITION, journal_entry_id: 'je-new' }] })
    await expect(assertNoOwnCorrectionFlow(other.supabase as never, COMPANY, transitionVoucher, OPEN)).resolves.toBeUndefined()
    const none = createRowsMockSupabase({ k3_transitions: [] })
    await expect(assertNoOwnCorrectionFlow(none.supabase as never, COMPANY, transitionVoucher, OPEN)).resolves.toBeUndefined()
  })

  it('reads company-scoped, by the verifikat', async () => {
    const { supabase, findCalls } = createRowsMockSupabase({ k3_transitions: [] })
    await assertNoOwnCorrectionFlow(supabase as never, COMPANY, transitionVoucher, OPEN)
    expect(findCalls('k3_transitions', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['journal_entry_id', 'je-k3'],
    ])
  })

  it('throws on a failed read: unknown is never let through', async () => {
    const { supabase } = createTableMockSupabase({ k3_transitions: { data: null, error: { message: 'boom' } } })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, transitionVoucher, OPEN)).rejects.toBeInstanceOf(
      BookkeepingDatabaseError,
    )
  })

  it('is the same refusal alone, for the redate preview, whose storno is never moved', async () => {
    const { supabase } = createRowsMockSupabase({ k3_transitions: [{ ...TRANSITION }] })
    await expect(refuseK3TransitionCorrection(supabase as never, COMPANY, transitionVoucher)).rejects.toMatchObject({
      code: 'K3_TRANSITION_CORRECTION_OWN_FLOW',
      journalEntryId: 'je-k3',
    })
    const manual = createRowsMockSupabase({ k3_transitions: [{ ...TRANSITION }] })
    await expect(
      refuseK3TransitionCorrection(manual.supabase as never, COMPANY, { ...transitionVoucher, source_type: 'manual' }),
    ).resolves.toBeUndefined()
    expect(manual.tables()).toEqual([])
  })
})

// The year counts as valued, and the next year turns the valuation back, by
// the type currency_revaluation alone. A rättelse's corrected verifikat has
// the type correction, so the close booked the revaluation again beside it.
describe("the year's own currency revaluation", () => {
  const revaluation = {
    id: 'je-fx',
    company_id: COMPANY,
    status: 'posted',
    entry_date: '2026-12-31',
    source_type: 'currency_revaluation',
    source_id: null as string | null,
    fiscal_period_id: 'fp-2026',
  }
  const books = (...entries: (typeof revaluation)[]) => {
    const { supabase } = createRowsMockSupabase({ fiscal_periods: [{ ...YEAR_2026 }], journal_entries: entries })
    return supabase as never
  }

  it('is refused in an open year, naming the verifikat', async () => {
    const refusal = assertNoOwnCorrectionFlow(books(revaluation), COMPANY, revaluation, OPEN)
    await expect(refusal).rejects.toBeInstanceOf(CurrencyRevaluationCorrectionOwnFlowError)
    await expect(refusal).rejects.toMatchObject({ code: 'CURRENCY_REVALUATION_CORRECTION_OWN_FLOW', journalEntryId: 'je-fx' })
  })

  it('is refused on a month end no återföring turns back, where the v1 and the MCP door can value the year', async () => {
    const midYear = { ...revaluation, entry_date: '2026-06-30' }
    await expect(assertNoOwnCorrectionFlow(books(midYear), COMPANY, midYear, OPEN)).rejects.toBeInstanceOf(
      CurrencyRevaluationCorrectionOwnFlowError,
    )
  })

  // Its way out is the month end run again, not the close: Återför alone
  // would leave the other half standing. Behind a lock too, as correctEntry
  // answers it, so the dry run does.
  it.each([['in an open year', OPEN], ['behind a lock', MOVED]])(
    "leaves both halves of a month end's pair their own refusal, %s",
    async (_where, target) => {
      const half = { ...revaluation, id: 'je-june', entry_date: '2026-06-30' }
      const turnBack = { ...revaluation, id: 'je-july', entry_date: '2026-07-01', source_id: 'je-june' }
      for (const entry of [half, turnBack]) {
        await expect(assertNoOwnCorrectionFlow(books(half, turnBack), COMPANY, entry, target)).rejects.toMatchObject({
          code: 'FX_MONTHLY_REVALUATION_CORRECTION_REFUSED',
          journalEntryId: entry.id,
        })
      }
    },
  )

  // A moved correction leaves the revaluation posted with a storno against
  // it: the close stopped on it, and Återför was refused as done already.
  it('is refused behind a lock too while the year is not closed: the close needs the date open anyway', async () => {
    await expect(assertNoOwnCorrectionFlow(books(revaluation), COMPANY, revaluation, MOVED)).rejects.toMatchObject({
      code: 'CURRENCY_REVALUATION_CORRECTION_OWN_FLOW',
      journalEntryId: 'je-fx',
    })
  })

  it('is allowed in a closed year, which no close values again', async () => {
    const { supabase } = createRowsMockSupabase({
      fiscal_periods: [{ ...YEAR_2026, is_closed: true }],
      journal_entries: [revaluation],
    })
    await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, revaluation, MOVED)).resolves.toBeUndefined()
  })

  it.each([['in an open year', OPEN], ['behind a lock', MOVED]])(
    'is allowed for the återföring of the year before, which names its revaluation, %s',
    async (_where, target) => {
      const turnBack = { ...revaluation, id: 'je-back', entry_date: '2026-01-01', source_id: 'je-fx-2025' }
      await expect(assertNoOwnCorrectionFlow(books(turnBack), COMPANY, turnBack, target)).resolves.toBeUndefined()
    },
  )

  it.each([['in an open year', OPEN], ['behind a lock', MOVED]])(
    'throws on a failed read, %s: unknown is never let through',
    async (_where, target) => {
      const { supabase } = createTableMockSupabase({ fiscal_periods: { data: null, error: { message: 'boom' } } })
      await expect(assertNoOwnCorrectionFlow(supabase as never, COMPANY, revaluation, target)).rejects.toBeInstanceOf(
        BookkeepingDatabaseError,
      )
    },
  )
})

describe('the refusals as every door answers them', () => {
  it.each([
    [new OpeningBalanceCorrectionOwnFlowError('fp-2026'), { fiscalPeriodId: 'fp-2026' }, /Rätta ingående balanser/, /Correct opening balances/],
    [new SalaryRunCorrectionOwnFlowError('run-1'), { salaryRunId: 'run-1' }, /Korrigera lönekörning/, /Correct payroll run/],
    [new DepreciationCorrectionOwnFlowError('asset-1'), { assetId: 'asset-1' }, /Återför det.*Bokslut/, /Reverse it.*Year-end/],
    [
      new K3TransitionCorrectionOwnFlowError('je-k3'),
      { journal_entry_id: 'je-k3' },
      /övergången till K3.*Återför det med storno.*bokföras på nytt under Bokslut/,
      /transition to K3.*Reverse it \(storno\).*booked again under Year-end/,
    ],
    [
      new CurrencyRevaluationCorrectionOwnFlowError('je-fx'),
      { journal_entry_id: 'je-fx' },
      /valutaomvärdering.*Återför det med storno.*Bokslutet bokför sedan omvärderingen på nytt.*först tillbaka låsdatumet/,
      /currency revaluation.*Reverse it \(storno\).*books the revaluation again.*first move the lock date back/,
    ],
  ])('%s: its own code, details, a 409 and the step that works', (error, details, sv, en) => {
    expect(classifyError(error)).toMatchObject({ code: error.code, details })
    expect(getErrorEntry(error.code)?.httpStatus).toBe(409)
    expect(getErrorMessage(error)).toMatch(sv)
    expect(getErrorMessage(error, { locale: 'en' })).toMatch(en)
  })
})

describe('the K3 transition refusal as an agent reads it', () => {
  it('names Återför as the next step and says why, with nothing written', () => {
    const entry = getErrorEntry('K3_TRANSITION_CORRECTION_OWN_FLOW')
    expect(entry?.remediation?.tool).toBe('gnubok_reverse_journal_entry')
    expect(entry?.remediation?.description).toMatch(/Nothing was written/)
    expect(entry?.remediation?.description).toMatch(/gnubok_commit_k3_transition/)
    expect(entry?.remediation?.description).toMatch(/first open period/)
  })
})
