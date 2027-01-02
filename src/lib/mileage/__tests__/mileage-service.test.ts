import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BY_THE_PERSON, lookupsOver, OPENED, opened, PERSON, TODAY, unopenedBooks } from '@/lib/bookkeeping/__tests__/unopened-year'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import type { PayrollConfig } from '@/lib/salary/payroll-config'
import type { MileageTrip } from '@/types'

vi.mock('@/lib/supabase/fetch-all', () => ({ fetchAllRows: vi.fn() }))
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/bookkeeping/engine')>()
  return { ...actual, createJournalEntry: vi.fn() }
})
vi.mock('@/lib/salary/payroll-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/salary/payroll-config')>()
  return { ...actual, loadPayrollConfig: vi.fn() }
})
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: vi.fn() }))
vi.mock('@/lib/company/entity-type', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/company/entity-type')>()
  return { ...actual, resolveCompanyEntityType: vi.fn() }
})

import {
  bookMileagePeriod,
  createTrip,
  listOpenMileageForRun,
  previewMileagePeriod,
  pushMileageToSalaryRun,
  ratePerMil,
  summarizeTrips,
} from '@/lib/mileage/mileage-service'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { loadPayrollConfig } from '@/lib/salary/payroll-config'
import { invalidateRunCalculation, invalidateRunCalculationAgain } from '@/lib/salary/invalidate-calculation'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import { resolveCompanyEntityType } from '@/lib/company/entity-type'

// The step every input write takes has its own suite (invalidate-calculation.test.ts).
vi.mock('@/lib/salary/invalidate-calculation', async (original) => ({
  ...(await original<typeof import('@/lib/salary/invalidate-calculation')>()),
  invalidateRunCalculation: vi.fn(async () => null),
  invalidateRunCalculationAgain: vi.fn(async () => undefined),
}))

const CONFIG = {
  milersattningEgenBil: 25,
  milersattningFormansbilFossil: 12,
  milersattningFormansbilEl: 9.5,
} as PayrollConfig

function trip(overrides: Partial<MileageTrip>): MileageTrip {
  return {
    id: 'trip-1',
    company_id: 'company-1',
    user_id: 'user-1',
    employee_id: null,
    trip_date: '2026-05-10',
    vehicle_type: 'own_car',
    vehicle_registration: null,
    odometer_start: null,
    odometer_end: null,
    distance_km: 100,
    from_location: 'Kontoret',
    to_location: 'Kunden',
    purpose: 'Kundbesök',
    visited: null,
    is_round_trip: false,
    status: 'draft',
    journal_entry_id: null,
    salary_run_id: null,
    notes: null,
    created_via: 'manual',
    created_at: '2026-05-10T00:00:00Z',
    updated_at: '2026-05-10T00:00:00Z',
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(resolveCompanyEntityType).mockResolvedValue('aktiebolag')
})

describe('ratePerMil', () => {
  it('maps every vehicle type to its config rate', () => {
    expect(ratePerMil(CONFIG, 'own_car')).toBe(25)
    expect(ratePerMil(CONFIG, 'company_car_fossil')).toBe(12)
    expect(ratePerMil(CONFIG, 'company_car_electric')).toBe(9.5)
  })
})

describe('summarizeTrips', () => {
  it('converts km to mil and applies the schablon rate', () => {
    const [summary] = summarizeTrips([trip({ distance_km: 100 })], CONFIG)
    expect(summary).toMatchObject({
      vehicle_type: 'own_car',
      trip_count: 1,
      total_km: 100,
      total_mil: 10,
      rate_per_mil: 25,
      amount: 250,
    })
  })

  it('keeps öre precision without drift (32.3 km → 80.75 kr)', () => {
    const [summary] = summarizeTrips([trip({ distance_km: 32.3 })], CONFIG)
    expect(summary.total_mil).toBe(3.23)
    expect(summary.amount).toBe(80.75)
  })

  it('groups by vehicle type and sums per group', () => {
    const summaries = summarizeTrips(
      [
        trip({ distance_km: 40 }),
        trip({ distance_km: 60 }),
        trip({ distance_km: 50, vehicle_type: 'company_car_electric' }),
      ],
      CONFIG
    )
    expect(summaries).toHaveLength(2)
    const own = summaries.find((s) => s.vehicle_type === 'own_car')
    const el = summaries.find((s) => s.vehicle_type === 'company_car_electric')
    expect(own).toMatchObject({ trip_count: 2, total_km: 100, amount: 250 })
    expect(el).toMatchObject({ trip_count: 1, total_km: 50, amount: 47.5 })
  })

  it('tolerates numeric-as-string distances from Postgres', () => {
    const [summary] = summarizeTrips(
      [trip({ distance_km: '12.5' as unknown as number })],
      CONFIG
    )
    expect(summary.total_km).toBe(12.5)
    expect(summary.amount).toBe(31.25)
  })
})

describe('createTrip', () => {
  it('rejects a förmånsbil trip without vehicle_registration before any write', async () => {
    const supabase = { from: vi.fn() }
    await expect(
      createTrip(supabase as never, 'company-1', 'user-1', {
        trip_date: '2026-05-10',
        vehicle_type: 'company_car_electric',
        distance_km: 10,
        from_location: 'A',
        to_location: 'B',
        purpose: 'Kundbesök',
      })
    ).rejects.toThrow(/registreringsnummer/)
    expect(supabase.from).not.toHaveBeenCalled()
  })
})

describe('pushMileageToSalaryRun', () => {
  const params = {
    runId: 'run-1',
    employeeId: 'emp-1',
    from: '2026-05-01',
    to: '2026-05-31',
  }

  function salarySupabase(opts: {
    run?: { id: string; status: string } | null
    sre?: { id: string } | null
    itemError?: { message: string; code?: string; hint?: string } | null
  }) {
    // The line insert names its hold on the run (whileRunOpen) before it is awaited.
    const lineWrite: Record<string, unknown> = {}
    lineWrite.setHeader = vi.fn(() => lineWrite)
    lineWrite.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve({ error: opts.itemError ?? null }).then(resolve, reject)
    const insert = vi.fn(() => lineWrite)
    const singleChain = (row: unknown) => {
      const chain: Record<string, unknown> = {}
      for (const method of ['select', 'eq']) {
        chain[method] = vi.fn(() => chain)
      }
      chain.single = vi.fn(() => Promise.resolve({ data: row, error: row ? null : {} }))
      return chain
    }

    return {
      from: vi.fn((table: string) => {
        if (table === 'salary_runs') return singleChain(opts.run ?? null)
        if (table === 'salary_run_employees') return singleChain(opts.sre ?? null)
        if (table === 'salary_line_items') return { insert }
        throw new Error(`unexpected table ${table}`)
      }),
      insert,
      lineWrite,
    }
  }

  it('inserts nothing, so claims no trip, when the calculation cannot be cleared', async () => {
    vi.mocked(fetchAllRows).mockResolvedValue([trip({ id: 't1', employee_id: 'emp-1', distance_km: 100 })])
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
    vi.mocked(invalidateRunCalculation).mockResolvedValueOnce({
      ok: false,
      code: 'INTERNAL_ERROR',
      details: { message: 'boom' },
    })
    const supabase = salarySupabase({
      run: { id: 'run-1', status: 'draft' },
      sre: { id: 'sre-1' },
    })

    await expect(pushMileageToSalaryRun(supabase as never, 'company-1', params)).rejects.toThrow('boom')
    expect(supabase.insert).not.toHaveBeenCalled()
  })

  it('maps missing run / wrong status / missing employee to their codes', async () => {
    const missingRun = salarySupabase({ run: null })
    expect(
      await pushMileageToSalaryRun(missingRun as never, 'company-1', params)
    ).toEqual({ ok: false, code: 'RUN_NOT_FOUND' })

    const bookedRun = salarySupabase({ run: { id: 'run-1', status: 'booked' } })
    expect(
      await pushMileageToSalaryRun(bookedRun as never, 'company-1', params)
    ).toEqual({ ok: false, code: 'RUN_NOT_EDITABLE' })

    const noSre = salarySupabase({ run: { id: 'run-1', status: 'draft' }, sre: null })
    expect(
      await pushMileageToSalaryRun(noSre as never, 'company-1', params)
    ).toEqual({ ok: false, code: 'EMPLOYEE_NOT_IN_RUN' })
  })

  it('inserts one line per vehicle type that names its trips, with kostnadsersättning flags', async () => {
    vi.mocked(fetchAllRows).mockResolvedValue([
      trip({ id: 't1', employee_id: 'emp-1', distance_km: 100 }),
      trip({ id: 't2', employee_id: 'emp-1', distance_km: 100, vehicle_type: 'company_car_electric' }),
      trip({ id: 't3', employee_id: null, distance_km: 100 }),
      trip({ id: 't4', employee_id: 'emp-2', distance_km: 100 }),
    ])
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
    const supabase = salarySupabase({
      run: { id: 'run-1', status: 'draft' },
      sre: { id: 'sre-1' },
    })

    const result = await pushMileageToSalaryRun(supabase as never, 'company-1', params)
    expect(result).toMatchObject({ ok: true, tripCount: 3, totalAmount: 595 })
    const items = (supabase.insert.mock.calls[0] as unknown[][])[0]
    // The insert is what books the trips: the database claims the named ones.
    expect(items).toMatchObject([
      { amount: 95, source_mileage_trip_ids: ['t2'] },
      { amount: 500, source_mileage_trip_ids: ['t1', 't3'] },
    ])
    expect(items[1]).toMatchObject({
      item_type: 'mileage_taxfree',
      is_taxable: false,
      is_avgift_basis: false,
      is_vacation_basis: false,
      is_gross_deduction: false,
      is_net_deduction: false,
      account_number: '7331',
    })
    // Refused in the database if the run is approved before the insert lands.
    expect(supabase.lineWrite.setHeader).toHaveBeenCalledWith('x-accounted-salary-run-open', 'refuse')
    // A run in review takes mileage too: its figures are stale until recalculated.
    expect(invalidateRunCalculation).toHaveBeenCalledWith(supabase, 'company-1', { salaryRunEmployeeId: 'sre-1' })
    expect(vi.mocked(invalidateRunCalculation).mock.invocationCallOrder[0]).toBeLessThan(
      supabase.insert.mock.invocationCallOrder[0],
    )
    // And again after the insert: a calculation that read in between is refused.
    expect(invalidateRunCalculationAgain).toHaveBeenCalledWith(supabase, 'company-1', { salaryRunEmployeeId: 'sre-1' })
    expect(vi.mocked(invalidateRunCalculationAgain).mock.invocationCallOrder[0]).toBeGreaterThan(
      supabase.insert.mock.invocationCallOrder[0],
    )
  })

  // The run approved, or a trip booked, between the checks and the insert:
  // the database refuses every line, and no trip was claimed.
  it.each([
    ['RUN_NOT_EDITABLE', { message: 'SALARY_RUN_NOT_OPEN', code: 'PT409', hint: 'approved' }],
    ['CLAIM_LOST', { message: 'MILEAGE_TRIPS_CHANGED', code: 'PT409' }],
  ])('answers %s when the database refuses the lines', async (code, itemError) => {
    vi.mocked(fetchAllRows).mockResolvedValue([trip({ id: 't1', employee_id: 'emp-1' })])
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
    const supabase = salarySupabase({ run: { id: 'run-1', status: 'draft' }, sre: { id: 'sre-1' }, itemError })
    expect(await pushMileageToSalaryRun(supabase as never, 'company-1', params)).toEqual({ ok: false, code })
  })

  it('throws when the insert fails for another reason', async () => {
    vi.mocked(fetchAllRows).mockResolvedValue([trip({ id: 't1', employee_id: 'emp-1' })])
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
    const supabase = salarySupabase({
      run: { id: 'run-1', status: 'draft' },
      sre: { id: 'sre-1' },
      itemError: { message: 'insert failed' },
    })
    await expect(pushMileageToSalaryRun(supabase as never, 'company-1', params)).rejects.toThrow('insert failed')
  })
})

describe('bookMileagePeriod', () => {
  const params = {
    from: '2026-05-01',
    to: '2026-05-31',
    entryDate: '2026-05-31',
    counterAccount: '2820' as const,
  }

  // Queued mock: each write's .select() consumes the next result (claim
  // first, then the journal_entry_id link). The orphan sweep reads its
  // candidates first (none here); the revert awaits the chain without
  // .select(), so the chain itself is thenable.
  function stampSupabase(selectResults: string[][]) {
    const queue = [...selectResults]
    const chain: Record<string, unknown> = {}
    for (const method of ['update', 'eq', 'in', 'is', 'lt', 'gte', 'lte', 'maybeSingle']) {
      chain[method] = vi.fn(() => chain)
    }
    const noCandidates: Record<string, unknown> = {}
    for (const method of ['eq', 'is', 'lt', 'gte', 'lte']) {
      noCandidates[method] = vi.fn(() => noCandidates)
    }
    noCandidates.then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null }).then(resolve)
    chain.select = vi.fn((columns?: string) => {
      if (columns?.includes('updated_at')) return noCandidates
      const ids = queue.shift() ?? []
      return Promise.resolve({ data: ids.map((id) => ({ id })), error: null })
    })
    chain.then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve({ data: null, error: null }).then(resolve)
    return { from: vi.fn(() => chain), chain }
  }

  it('returns NO_TRIPS when the period has no drafts', async () => {
    vi.mocked(fetchAllRows).mockResolvedValue([])
    const result = await bookMileagePeriod(
      stampSupabase([]) as never,
      'company-1',
      'user-1',
      params
    )
    expect(result).toEqual({ ok: false, code: 'NO_TRIPS' })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('loses a concurrent race cleanly: partial claim reverts as CLAIM_LOST', async () => {
    vi.mocked(fetchAllRows).mockResolvedValue([trip({ id: 't1' }), trip({ id: 't2' })])
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false, fiscal_period_id: 'period-1' })
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)

    // Another booking claimed t2 first: our claim only gets t1.
    const supabase = stampSupabase([['t1']])
    const result = await bookMileagePeriod(supabase as never, 'company-1', 'user-1', params)
    expect(result).toEqual({ ok: false, code: 'CLAIM_LOST' })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('fails as TRIPS_CHANGED when the staged trip set drifted before approval', async () => {
    vi.mocked(fetchAllRows).mockResolvedValue([trip({ id: 't1' }), trip({ id: 't3' })])
    const supabase = stampSupabase([])
    const result = await bookMileagePeriod(supabase as never, 'company-1', 'user-1', {
      ...params,
      expectedTripIds: ['t1', 't2'],
    })
    expect(result).toEqual({ ok: false, code: 'TRIPS_CHANGED' })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('rejects a period spanning calendar years', async () => {
    const supabase = stampSupabase([])
    await expect(
      bookMileagePeriod(supabase as never, 'company-1', 'user-1', {
        ...params,
        from: '2025-12-20',
        to: '2026-01-10',
      })
    ).rejects.toThrow(/kalenderår/)
  })

  it('refuses a period spanning several employees (BFL motpart)', async () => {
    vi.mocked(fetchAllRows).mockResolvedValue([
      trip({ id: 't1', employee_id: 'emp-1' }),
      trip({ id: 't2', employee_id: null }),
    ])
    const result = await bookMileagePeriod(
      stampSupabase([]) as never,
      'company-1',
      'user-1',
      params
    )
    expect(result).toEqual({ ok: false, code: 'MIXED_EMPLOYEES' })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('returns PERIOD_NOT_OPEN without writing when the entry date is locked', async () => {
    vi.mocked(fetchAllRows).mockResolvedValue([trip({})])
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: true, reason: 'period_locked_at_set', fiscal_period_id: 'p1' })
    const result = await bookMileagePeriod(
      stampSupabase([]) as never,
      'company-1',
      'user-1',
      params
    )
    expect(result).toEqual({ ok: false, code: 'PERIOD_NOT_OPEN' })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('opens the räkenskapsår a person dates the verifikat in, once the trips are claimed', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: TODAY })
    try {
      vi.mocked(fetchAllRows).mockResolvedValue([trip({ id: 't1' })])
      vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
      vi.mocked(createJournalEntry).mockResolvedValue({ id: 'je-1', voucher_number: 1, voucher_series: 'A' } as never)
      const inBooks = async <T>(claims: string[][], run: (supabase: never) => Promise<T>) => {
        const db = unopenedBooks('company-1')
        const trips = stampSupabase(claims)
        vi.mocked(checkPeriodLock).mockImplementation(lookupsOver(db.years).checkPeriodLock)
        const from = (table: string) => (table === 'mileage_trips' ? trips.chain : (db.supabase as { from(t: string): unknown }).from(table))
        return { outcome: await runWithActor(PERSON, () => run({ from } as never)), years: opened(db.years()) }
      }
      const book = (entryDate: string, claims: string[][]) =>
        inBooks(claims, (supabase) => bookMileagePeriod(supabase, 'company-1', 'user-1', { ...params, entryDate }))

      expect(await inBooks([], (supabase) => previewMileagePeriod(supabase, 'company-1', { ...params, entryDate: '2027-01-04' }))).toMatchObject({
        outcome: { ok: true, opensFiscalYear: OPENED },
        years: [],
      })
      expect(await book('2027-01-04', [['t1'], ['t1']])).toMatchObject({ outcome: { ok: true, journalEntryId: 'je-1' }, years: BY_THE_PERSON })
      expect(vi.mocked(createJournalEntry).mock.calls[0][3]).toMatchObject({ fiscal_period_id: 'fy-2027', entry_date: '2027-01-04' })

      vi.mocked(createJournalEntry).mockClear()
      expect(await book('2028-01-04', [])).toEqual({ outcome: { ok: false, code: 'PERIOD_NOT_OPEN' }, years: [] })
      // Another booking took the trips first.
      expect(await book('2027-01-04', [[]])).toEqual({ outcome: { ok: false, code: 'CLAIM_LOST' }, years: [] })
      expect(createJournalEntry).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('books one balanced verifikat and stamps the trips', async () => {
    const trips = [
      trip({ id: 't1', distance_km: 100 }),
      trip({ id: 't2', distance_km: 50, vehicle_type: 'company_car_electric' }),
    ]
    vi.mocked(fetchAllRows).mockResolvedValue(trips)
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false, fiscal_period_id: 'period-1' })
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
    vi.mocked(createJournalEntry).mockResolvedValue({
      id: 'je-1',
      voucher_number: 42,
      voucher_series: 'A',
    } as never)

    const supabase = stampSupabase([['t1', 't2'], ['t1', 't2']])
    const result = await bookMileagePeriod(supabase as never, 'company-1', 'user-1', params)

    expect(result).toMatchObject({
      ok: true,
      journalEntryId: 'je-1',
      voucherNumber: 42,
      tripCount: 2,
      totalAmount: 297.5,
    })

    const input = vi.mocked(createJournalEntry).mock.calls[0][3]
    expect(input.fiscal_period_id).toBe('period-1')
    expect(input.source_type).toBe('manual')
    const debits = input.lines.filter((l) => l.debit_amount > 0)
    const credit = input.lines.find((l) => l.credit_amount > 0)
    expect(debits).toHaveLength(2)
    expect(debits.every((l) => l.account_number === '7331')).toBe(true)
    expect(credit?.account_number).toBe('2820')
    const totalDebit = debits.reduce((sum, l) => sum + l.debit_amount, 0)
    expect(Math.round(totalDebit * 100) / 100).toBe(credit?.credit_amount)
  })

  it('credits 2018 by default for an enskild firma owner\'s own trips', async () => {
    vi.mocked(resolveCompanyEntityType).mockResolvedValue('enskild_firma')
    vi.mocked(fetchAllRows).mockResolvedValue([trip({ id: 't1', distance_km: 120 })])
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false, fiscal_period_id: 'period-1' })
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
    vi.mocked(createJournalEntry).mockResolvedValue({ id: 'je-1' } as never)

    const supabase = stampSupabase([['t1'], ['t1']])
    const result = await bookMileagePeriod(supabase as never, 'company-1', 'user-1', {
      ...params,
      counterAccount: undefined,
    })

    expect(result).toMatchObject({ ok: true, totalAmount: 300 })
    const input = vi.mocked(createJournalEntry).mock.calls[0][3]
    const credit = input.lines.find((l) => l.credit_amount > 0)
    expect(credit).toMatchObject({
      account_number: '2018',
      credit_amount: 300,
      line_description: 'Milersättning, egen insättning',
    })
    expect(input.lines.find((l) => l.debit_amount > 0)?.account_number).toBe('7331')
  })

  it('refuses skuld till anställda for an enskild firma owner\'s trips before claiming them', async () => {
    vi.mocked(resolveCompanyEntityType).mockResolvedValue('enskild_firma')
    vi.mocked(fetchAllRows).mockResolvedValue([trip({ id: 't1' })])

    const supabase = stampSupabase([])
    const result = await bookMileagePeriod(supabase as never, 'company-1', 'user-1', params)

    expect(result).toEqual({
      ok: false,
      code: 'COUNTER_ACCOUNT_NOT_ALLOWED',
      allowed: ['2018', '1930'],
    })
    expect(supabase.chain.update).not.toHaveBeenCalledWith({ status: 'booked' })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('keeps 2820 for an employee\'s trips in an enskild firma', async () => {
    vi.mocked(resolveCompanyEntityType).mockResolvedValue('enskild_firma')
    vi.mocked(fetchAllRows).mockResolvedValue([trip({ id: 't1', employee_id: 'emp-1' })])
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false, fiscal_period_id: 'period-1' })
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
    vi.mocked(createJournalEntry).mockResolvedValue({ id: 'je-1' } as never)

    // The employee lookup (motpart in the verifikationstext) reads its own table.
    const stamp = stampSupabase([['t1'], ['t1']])
    const employees: Record<string, unknown> = {}
    employees.select = vi.fn(() => employees)
    employees.eq = vi.fn(() => employees)
    employees.maybeSingle = vi.fn(() =>
      Promise.resolve({ data: { first_name: 'Anna', last_name: 'Andersson' }, error: null })
    )
    const supabase = {
      from: vi.fn((table: string) => (table === 'employees' ? employees : stamp.chain)),
    }
    const result = await bookMileagePeriod(supabase as never, 'company-1', 'user-1', {
      ...params,
      counterAccount: undefined,
    })

    expect(result).toMatchObject({ ok: true })
    const credit = vi.mocked(createJournalEntry).mock.calls[0][3].lines.find((l) => l.credit_amount > 0)
    expect(credit).toMatchObject({ account_number: '2820', line_description: 'Milersättning att utbetala' })
  })

  it('refuses the enskild firma owner account in an aktiebolag', async () => {
    vi.mocked(fetchAllRows).mockResolvedValue([trip({ id: 't1' })])
    const result = await bookMileagePeriod(stampSupabase([]) as never, 'company-1', 'user-1', {
      ...params,
      counterAccount: '2018',
    })
    expect(result).toEqual({
      ok: false,
      code: 'COUNTER_ACCOUNT_NOT_ALLOWED',
      allowed: ['2820', '2893', '1930'],
    })
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('surfaces STAMP_FAILED with the entry id when the entry link mismatches', async () => {
    vi.mocked(fetchAllRows).mockResolvedValue([
      trip({ id: 't1' }),
      trip({ id: 't2' }),
    ])
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false, fiscal_period_id: 'period-1' })
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
    vi.mocked(createJournalEntry).mockResolvedValue({ id: 'je-1', voucher_series: 'A', voucher_number: 7 } as never)

    // Claim succeeds for both trips; the journal_entry_id backfill only lands
    // on one row.
    const supabase = stampSupabase([['t1', 't2'], ['t1']])
    const result = await bookMileagePeriod(supabase as never, 'company-1', 'user-1', params)
    expect(result).toEqual({ ok: false, code: 'STAMP_FAILED', journalEntryId: 'je-1', voucher: 'A7' })
  })

  it('reverts the claim when verifikat creation fails', async () => {
    vi.mocked(fetchAllRows).mockResolvedValue([trip({ id: 't1' })])
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false, fiscal_period_id: 'period-1' })
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
    vi.mocked(createJournalEntry).mockRejectedValue(new Error('period locked'))

    const supabase = stampSupabase([['t1']])
    await expect(
      bookMileagePeriod(supabase as never, 'company-1', 'user-1', params)
    ).rejects.toThrow('period locked')
    // Claim + revert both went through the update chain.
    expect(supabase.chain.update).toHaveBeenCalledWith({ status: 'booked' })
    expect(supabase.chain.update).toHaveBeenCalledWith({ status: 'draft' })
  })

  it.each([
    ['may be posted: the claim stays', undefined, false],
    ['lost its connection: the claim stays', 'PGRST001', false],
    ['was refused by the database: the claim is released', '57014', true],
  ])('a commit that %s', async (_what, pgCode, released) => {
    vi.mocked(fetchAllRows).mockResolvedValue([trip({ id: 't1' })])
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false, fiscal_period_id: 'period-1' })
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
    vi.mocked(createJournalEntry).mockRejectedValue(new BookkeepingDatabaseError('commit_entry', 'fetch failed', pgCode))

    const supabase = stampSupabase([['t1']])
    await expect(bookMileagePeriod(supabase as never, 'company-1', 'user-1', params)).rejects.toThrow()
    expect(vi.mocked(supabase.chain.update as (values: { status?: string }) => unknown).mock.calls.some(([values]) => values.status === 'draft')).toBe(released)
  })
})

describe('bookMileagePeriod after a booking whose verifikat posted but whose trips were never stamped', () => {
  const params = {
    from: '2026-05-01',
    to: '2026-05-31',
    entryDate: '2026-05-31',
    counterAccount: '2820' as const,
  }
  const MINUTE = 60 * 1000
  type Row = Record<string, unknown>
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  /**
   * mileage_trips and journal_entries in memory, for the chains the service
   * runs: an update stamps updated_at as the table's trigger does, and the
   * journal_entry_id stamp can be refused.
   */
  function memoryDb(opts: { trips: MileageTrip[]; entries?: Row[]; refuseStamp?: boolean }) {
    const tables: Record<string, Row[]> = {
      mileage_trips: opts.trips.map((t) => ({ ...t })),
      journal_entries: (opts.entries ?? []).map((e) => ({ ...e })),
    }
    const from = (table: string) => {
      const filters: Array<(row: Row) => boolean> = []
      let patch: Row | null = null
      const run = () => {
        if (patch && 'journal_entry_id' in patch && opts.refuseStamp) {
          return { data: null, error: { message: 'stamp refused' } }
        }
        const hits = (tables[table] ?? []).filter((row) => filters.every((f) => f(row)))
        if (patch) {
          for (const row of hits) Object.assign(row, patch, { updated_at: new Date().toISOString() })
        }
        return { data: hits.map((row) => ({ ...row })), error: null }
      }
      const chain: Record<string, unknown> = {}
      const filter = (test: (row: Row) => boolean) => {
        filters.push(test)
        return chain
      }
      Object.assign(chain, {
        select: () => chain,
        update: (values: Row) => {
          patch = values
          return chain
        },
        eq: (col: string, v: unknown) => filter((r) => r[col] === v),
        is: (col: string, v: unknown) => filter((r) => r[col] === v),
        in: (col: string, vs: unknown[]) => filter((r) => vs.includes(r[col])),
        lt: (col: string, v: string) => filter((r) => String(r[col]) < v),
        lte: (col: string, v: string) => filter((r) => String(r[col]) <= v),
        gte: (col: string, v: string) => filter((r) => String(r[col]) >= v),
        like: (col: string, pattern: string) => {
          const re = new RegExp(`^${pattern.split('%').map(escapeRe).join('.*')}$`)
          return filter((r) => re.test(String(r[col] ?? '')))
        },
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve(run()).then(resolve, reject),
      })
      return chain
    }
    return { supabase: { from }, tables }
  }

  /** Time passes: every write in the tables moves `minutes` into the past. */
  function age(tables: Record<string, Row[]>, minutes: number) {
    const back = (iso: unknown) => new Date(Date.parse(String(iso)) - minutes * MINUTE).toISOString()
    for (const row of tables.mileage_trips) row.updated_at = back(row.updated_at)
    for (const row of tables.journal_entries) row.created_at = back(row.created_at)
  }

  function ledger(tables: Record<string, Row[]>) {
    vi.mocked(fetchAllRows).mockImplementation(
      async () => tables.mileage_trips.filter((r) => r.status === 'draft').map((r) => ({ ...r })) as never
    )
    vi.mocked(checkPeriodLock).mockResolvedValue({ locked: false, fiscal_period_id: 'period-1' })
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
    vi.mocked(createJournalEntry).mockImplementation(async (_sb, companyId, _user, input) => {
      const id = `je-${tables.journal_entries.length + 1}`
      tables.journal_entries.push({
        id,
        company_id: companyId,
        status: 'posted',
        description: input.description,
        created_at: new Date().toISOString(),
      })
      return { id, voucher_number: tables.journal_entries.length, voucher_series: 'A' } as never
    })
  }

  it('books nothing twice when the stamp failed and the period is booked again later', async () => {
    const db = memoryDb({
      trips: [trip({ id: 't1' }), trip({ id: 't2', distance_km: 50 })],
      refuseStamp: true,
    })
    ledger(db.tables)

    const first = await bookMileagePeriod(db.supabase as never, 'company-1', 'user-1', params)
    expect(first).toEqual({ ok: false, code: 'STAMP_FAILED', journalEntryId: 'je-1', voucher: 'A1' })

    // Past the claim's age guard, the trips still claimed and unlinked.
    age(db.tables, 10)
    const second = await bookMileagePeriod(db.supabase as never, 'company-1', 'user-1', params)

    expect(second).toEqual({ ok: false, code: 'NO_TRIPS' })
    expect(createJournalEntry).toHaveBeenCalledTimes(1)
    expect(db.tables.mileage_trips.map((r) => r.status)).toEqual(['booked', 'booked'])
  })

  it('still releases and books a claim no verifikat was posted for', async () => {
    const claimedAt = new Date(Date.now() - 10 * MINUTE).toISOString()
    const db = memoryDb({
      trips: [
        trip({ id: 't1', status: 'booked', updated_at: claimedAt }),
        trip({ id: 't2', status: 'booked', updated_at: claimedAt }),
      ],
    })
    ledger(db.tables)

    const result = await bookMileagePeriod(db.supabase as never, 'company-1', 'user-1', params)

    expect(result).toMatchObject({ ok: true, journalEntryId: 'je-1', tripCount: 2 })
    expect(createJournalEntry).toHaveBeenCalledTimes(1)
    expect(db.tables.mileage_trips.map((r) => r.journal_entry_id)).toEqual(['je-1', 'je-1'])
  })

  it('releases a claim when the verifikat posted in its window books another period', async () => {
    const claimedAt = Date.now() - 10 * MINUTE
    const db = memoryDb({
      trips: [trip({ id: 't1', status: 'booked', updated_at: new Date(claimedAt).toISOString() })],
      entries: [
        {
          id: 'je-june',
          company_id: 'company-1',
          status: 'posted',
          description: 'Milersättning 2026-06-01 till 2026-06-30 (1 resor, 10 mil)',
          created_at: new Date(claimedAt + 1000).toISOString(),
        },
      ],
    })
    ledger(db.tables)

    const result = await bookMileagePeriod(db.supabase as never, 'company-1', 'user-1', params)

    expect(result).toMatchObject({ ok: true, tripCount: 1 })
    expect(db.tables.mileage_trips[0]).toMatchObject({ status: 'booked', journal_entry_id: 'je-2' })
  })
})

describe('listOpenMileageForRun', () => {
  const run = { id: 'run-1', status: 'draft', period_year: 2026, period_month: 5, deviation_period_start: null, deviation_period_end: null }

  function runSupabase(row: Record<string, unknown> | null) {
    const chain: Record<string, unknown> = {}
    for (const method of ['select', 'eq']) chain[method] = vi.fn(() => chain)
    chain.maybeSingle = vi.fn(() => Promise.resolve({ data: row, error: null }))
    return { from: vi.fn(() => chain) } as never
  }

  /** The two paged reads, in order: the company's draft trips, then who is on the run. */
  function reads(trips: MileageTrip[], employees: string[]) {
    vi.mocked(fetchAllRows).mockReset()
    vi.mocked(fetchAllRows)
      .mockResolvedValueOnce(trips)
      .mockResolvedValueOnce(employees.map((employee_id) => ({ employee_id })))
    vi.mocked(loadPayrollConfig).mockResolvedValue(CONFIG)
  }

  it('is null for a run the company does not have, and empty past review', async () => {
    expect(await listOpenMileageForRun(runSupabase(null), 'company-1', 'run-1')).toBeNull()
    expect(await listOpenMileageForRun(runSupabase({ ...run, status: 'approved' }), 'company-1', 'run-1')).toEqual([])
  })

  it('offers each employee their own trips, and nobody the ones that name no one', async () => {
    reads([
      trip({ id: 't1', employee_id: 'emp-1', trip_date: '2026-05-28', distance_km: 100 }),
      trip({ id: 't2', employee_id: 'emp-1', trip_date: '2026-05-02', distance_km: 40 }),
      trip({ id: 't3', employee_id: 'emp-2', trip_date: '2026-05-10', distance_km: 50, vehicle_type: 'company_car_electric' }),
      trip({ id: 't4', employee_id: null, trip_date: '2026-05-11', distance_km: 10 }),
      trip({ id: 't5', employee_id: 'emp-9', trip_date: '2026-05-12', distance_km: 10 }),
    ], ['emp-1', 'emp-2'])
    expect(await listOpenMileageForRun(runSupabase(run), 'company-1', 'run-1')).toEqual([
      {
        employee_id: 'emp-1', trip_count: 2, total_amount: 350, from: '2026-05-02', to: '2026-05-28',
        periods: [{ from: '2026-05-02', to: '2026-05-28' }], include_unassigned: false,
      },
      {
        employee_id: 'emp-2', trip_count: 1, total_amount: 47.5, from: '2026-05-10', to: '2026-05-10',
        periods: [{ from: '2026-05-10', to: '2026-05-10' }], include_unassigned: false,
      },
    ])
  })

  it('offers the trips that name no one to the only employee, unless a trip names somebody else', async () => {
    const unassigned = trip({ id: 't1', employee_id: null, trip_date: '2026-05-02', distance_km: 100 })
    reads([unassigned], ['emp-1'])
    expect(await listOpenMileageForRun(runSupabase(run), 'company-1', 'run-1'))
      .toEqual([expect.objectContaining({ employee_id: 'emp-1', trip_count: 1, total_amount: 250, include_unassigned: true })])
    reads([unassigned, trip({ id: 't2', employee_id: 'emp-2', trip_date: '2026-05-03' })], ['emp-1'])
    expect(await listOpenMileageForRun(runSupabase(run), 'company-1', 'run-1')).toEqual([])
  })

  it('splits trips by calendar year, each at its own year’s rate', async () => {
    reads([
      trip({ id: 't1', employee_id: 'emp-1', trip_date: '2026-01-08', distance_km: 100 }),
      trip({ id: 't2', employee_id: 'emp-1', trip_date: '2025-12-20', distance_km: 100 }),
    ], ['emp-1'])
    vi.mocked(loadPayrollConfig).mockImplementation(async (_supabase, year) => ({ ...CONFIG, milersattningEgenBil: year === 2025 ? 20 : 25 }))
    expect(await listOpenMileageForRun(runSupabase({ ...run, period_month: 1 }), 'company-1', 'run-1')).toEqual([
      expect.objectContaining({
        trip_count: 2, total_amount: 450, from: '2025-12-20', to: '2026-01-08',
        periods: [{ from: '2025-12-20', to: '2025-12-20' }, { from: '2026-01-08', to: '2026-01-08' }],
      }),
    ])
  })
})
