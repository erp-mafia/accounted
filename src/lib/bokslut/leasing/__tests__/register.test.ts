import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/posting/port', () => ({
  postingPort: { postJournalEntry: vi.fn(), draftJournalEntry: vi.fn(), commitSqlPosting: vi.fn() },
}))
vi.mock('@/lib/bokslut/framework-for-year', () => ({ frameworkForYear: vi.fn() }))
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  cancelDraftEntry: vi.fn(),
}))
vi.mock('@/lib/reports/vat-revenue-accounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/vat-revenue-accounts')>()),
  fetchDynamicVatAccounts: vi.fn(),
}))

import { postingPort } from '@/lib/posting/port'
import { cancelDraftEntry } from '@/lib/bookkeeping/engine'
import { frameworkForYear } from '@/lib/bokslut/framework-for-year'
import { fetchDynamicVatAccounts } from '@/lib/reports/vat-revenue-accounts'
import { FinanceLeaseRefusedError } from '@/lib/bookkeeping/errors'
import { FinanceLeaseError, bookFinanceLeaseYear, createFinanceLease, type FinanceLeaseRow } from '../register'

const lease = (overrides: Partial<FinanceLeaseRow> = {}): FinanceLeaseRow => ({
  id: 'lease-1',
  company_id: 'company-1',
  name: 'Grävmaskin',
  start_date: '2026-01-01',
  fair_value: '100000.00',
  payment: '40000.00',
  number_of_payments: 3,
  periods_per_year: 1,
  payments_in_advance: false,
  guaranteed_residual: '0',
  annual_rate_percent: '10',
  direct_costs: '0',
  useful_life_months: 60,
  ownership_transfers: false,
  asset_account: '1227',
  accumulated_depreciation_account: '1229',
  liability_account: '2399',
  lease_cost_account: '5220',
  interest_account: '8419',
  accrued_interest_account: '2960',
  depreciation_account: '7836',
  direct_cost_account: null,
  initial_entry_id: null,
  ...overrides,
})

const PERIOD = { id: 'period-1', period_start: '2026-01-01', period_end: '2026-12-31' }

/** The company's VAT classification: `own` maps an account to the ruta its momskod reports to. */
const vatAccounts = (own: Record<string, string> = {}) =>
  ({
    mappingByAccount: new Map(Object.entries(own).map(([account, box]) => [account, { box }])),
    explicitAccounts: new Set<string>(),
  }) as never

let mock: ReturnType<typeof createQueuedMockSupabase>

beforeEach(() => {
  vi.clearAllMocks()
  mock = createQueuedMockSupabase()
  let n = 0
  vi.mocked(postingPort.draftJournalEntry).mockImplementation(async () => ({ id: `draft-${++n}` }) as never)
  vi.mocked(postingPort.commitSqlPosting).mockImplementation(async (request) => {
    const [input] = request.args as [{ starts: Array<{ draft: { id: string } }>; yearEnd: { id: string } | null }]
    return {
      starts: input.starts.map((start) => ({ ...start.draft, status: 'posted' })),
      yearEnd: input.yearEnd ? { ...input.yearEnd, status: 'posted' } : null,
    } as never
  })
  vi.mocked(cancelDraftEntry).mockResolvedValue({} as never)
  vi.mocked(frameworkForYear).mockResolvedValue('k3')
  vi.mocked(fetchDynamicVatAccounts).mockResolvedValue(vatAccounts())
})

const book = () => bookFinanceLeaseYear(mock.supabase as never, 'company-1', 'user-1', 'period-1')

/** Every year_end verifikat that reached the ledger, however it was posted. */
async function postedYearEnds(): Promise<number> {
  const posted = vi
    .mocked(postingPort.postJournalEntry)
    .mock.calls.filter(([request]) => request.input.source_type === 'year_end').length
  const committed = await Promise.all(
    vi.mocked(postingPort.commitSqlPosting).mock.results.map((result) =>
      Promise.resolve(result.value).then(
        (value: { yearEnd?: unknown } | undefined) => (value?.yearEnd ? 1 : 0),
        () => 0,
      ),
    ),
  )
  return posted + committed.reduce((sum, n) => sum + n, 0)
}

function expectNothingDrafted() {
  expect(postingPort.postJournalEntry).not.toHaveBeenCalled()
  expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  expect(postingPort.commitSqlPosting).not.toHaveBeenCalled()
}

describe('bookFinanceLeaseYear', () => {
  it('is refused while the company keeps the 20.29 relief', async () => {
    mock.enqueue({ data: { finance_lease_capitalisation: false } })
    await expect(book()).rejects.toMatchObject({ code: 'FINANCE_LEASE_NOT_ENABLED' })
    expectNothingDrafted()
  })

  it('is refused for a financial year outside the company', async () => {
    mock.enqueueMany([{ data: { finance_lease_capitalisation: true } }, { data: null }])
    await expect(book()).rejects.toMatchObject({ code: 'FINANCE_LEASE_NO_PERIOD' })
  })

  it('is refused in a year reported under K2, where every lease is operational', async () => {
    vi.mocked(frameworkForYear).mockResolvedValue('k2')
    mock.enqueueMany([{ data: { finance_lease_capitalisation: true } }, { data: PERIOD }])
    await expect(book()).rejects.toMatchObject({ code: 'FINANCE_LEASE_NOT_K3', details: { framework: 'k2' } })
    expect(frameworkForYear).toHaveBeenCalledWith(mock.supabase, 'company-1', 'period-1')
    expectNothingDrafted()
  })

  it('never books a year twice', async () => {
    mock.enqueueMany([{ data: { finance_lease_capitalisation: true } }, { data: PERIOD }, { data: { id: 'posting-1' } }])
    await expect(book()).rejects.toMatchObject({ code: 'FINANCE_LEASE_YEAR_ALREADY_POSTED' })
    expectNothingDrafted()
  })

  it('refuses a lease that began in an earlier year whose start is not booked', async () => {
    mock.enqueueMany([
      { data: { finance_lease_capitalisation: true } },
      { data: { ...PERIOD, period_start: '2027-01-01', period_end: '2027-12-31' } },
      { data: null },
      { data: [lease()] },
    ])
    const error = await book().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(FinanceLeaseError)
    expect(error).toMatchObject({ code: 'FINANCE_LEASE_START_NOT_BOOKED', details: { leases: ['Grävmaskin'] } })
    expectNothingDrafted()
  })

  it('refuses a lease whose cost account a momsruta reads, before any verifikat', async () => {
    vi.mocked(fetchDynamicVatAccounts).mockResolvedValue(vatAccounts({ '5220': 'ruta21' }))
    mock.enqueueMany([
      { data: { finance_lease_capitalisation: true } },
      { data: PERIOD },
      { data: null },
      { data: [lease()] },
    ])
    await expect(book()).rejects.toMatchObject({
      code: 'FINANCE_LEASE_ACCOUNT_VAT',
      details: { lease: 'Grävmaskin', account: '5220', ruta: 'ruta21' },
    })
    expectNothingDrafted()
  })

  it('drafts the start of a new lease and the year-end adjustment, and commits them with the year in one call', async () => {
    mock.enqueueMany([
      { data: { finance_lease_capitalisation: true } },
      { data: PERIOD },
      { data: null },
      { data: [lease(), lease({ id: 'lease-2', name: 'Senare', start_date: '2027-03-01' })] },
    ])
    const result = await book()
    expect(result.initialEntries).toEqual([{ id: 'draft-1', status: 'posted' }])
    expect(result.yearEndEntry).toEqual({ id: 'draft-2', status: 'posted' })

    const [start, yearEnd] = vi.mocked(postingPort.draftJournalEntry).mock.calls.map((c) => c[0])
    expect(start.input).toMatchObject({
      entry_date: '2026-01-01',
      source_type: 'system',
      voucher_series: 'A',
      fiscal_period_id: 'period-1',
    })
    expect(start.input.lines).toEqual([
      expect.objectContaining({ account_number: '1227', debit_amount: 99_474.08, credit_amount: 0 }),
      expect.objectContaining({ account_number: '2399', debit_amount: 0, credit_amount: 99_474.08 }),
    ])
    expect(yearEnd.input).toMatchObject({ entry_date: '2026-12-31', source_type: 'year_end' })
    for (const call of [start, yearEnd]) {
      const net = call.input.lines.reduce((sum, l) => sum + l.debit_amount - l.credit_amount, 0)
      expect(Math.abs(net)).toBeLessThan(0.005)
    }

    expect(postingPort.commitSqlPosting).toHaveBeenCalledTimes(1)
    expect(vi.mocked(postingPort.commitSqlPosting).mock.calls[0][0]).toMatchObject({
      companyId: 'company-1',
      userId: 'user-1',
      fn: 'commit_finance_lease_year',
      args: [{ fiscalPeriodId: 'period-1', starts: [{ leaseId: 'lease-1', draft: { id: 'draft-1' } }], yearEnd: { id: 'draft-2' } }],
    })
    // The link and the year are written by commit_finance_lease_year, in the same transaction.
    expect(mock.findCall('finance_leases', 'update')).toBeUndefined()
    expect(mock.findCall('finance_lease_postings', 'insert')).toBeUndefined()
    expect(postingPort.postJournalEntry).not.toHaveBeenCalled()
  })

  it('skips the start of a lease already booked', async () => {
    mock.enqueueMany([
      { data: { finance_lease_capitalisation: true } },
      { data: { ...PERIOD, period_start: '2027-01-01', period_end: '2027-12-31' } },
      { data: null },
      { data: [lease({ initial_entry_id: 'entry-0' })] },
    ])
    const result = await book()
    expect(result.initialEntries).toEqual([])
    expect(postingPort.draftJournalEntry).toHaveBeenCalledTimes(1)
    expect(vi.mocked(postingPort.draftJournalEntry).mock.calls[0][0].input.source_type).toBe('year_end')
    expect(vi.mocked(postingPort.commitSqlPosting).mock.calls[0][0].args).toEqual([
      { fiscalPeriodId: 'period-1', starts: [], yearEnd: { id: 'draft-1' } },
    ])
  })

  it.each(['FINANCE_LEASE_YEAR_ALREADY_POSTED', 'FINANCE_LEASE_NOT_K3', 'FINANCE_LEASE_NOT_ENABLED', 'FINANCE_LEASE_STALE'] as const)(
    'answers the database refusing the year (%s) with that code',
    async (reason) => {
      vi.mocked(postingPort.commitSqlPosting).mockRejectedValueOnce(new FinanceLeaseRefusedError(reason))
      mock.enqueueMany([
        { data: { finance_lease_capitalisation: true } },
        { data: PERIOD },
        { data: null },
        { data: [lease()] },
      ])
      const error = await book().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(FinanceLeaseError)
      expect(error).toMatchObject({ code: reason })
    },
  )

  it('posts the year-end verifikat once when the year is booked again after a failure', async () => {
    // The first attempt fails where the year is recorded; the second is the retry.
    vi.mocked(postingPort.commitSqlPosting).mockRejectedValueOnce(new Error('connection reset'))
    mock.enqueueMany([
      { data: { finance_lease_capitalisation: true } },
      { data: PERIOD },
      { data: null },
      { data: [lease()] },
    ])
    await expect(book()).rejects.toThrow('connection reset')
    // Its drafts are cancelled: none is left to be committed on its own later.
    expect(vi.mocked(cancelDraftEntry).mock.calls.map((call) => call[3])).toEqual(['draft-1', 'draft-2'])

    // Nothing of the failed attempt stands: the lease's start is still unbooked.
    mock.reset()
    mock.enqueueMany([
      { data: { finance_lease_capitalisation: true } },
      { data: PERIOD },
      { data: null },
      { data: [lease()] },
    ])
    await book()
    expect(await postedYearEnds()).toBe(1)
  })
})

describe('bookFinanceLeaseYear when drafting fails', () => {
  it('cancels the drafts it made and numbers nothing', async () => {
    vi.mocked(postingPort.draftJournalEntry)
      .mockResolvedValueOnce({ id: 'draft-1' } as never)
      .mockRejectedValueOnce(new Error('insert failed'))
    mock.enqueueMany([
      { data: { finance_lease_capitalisation: true } },
      { data: PERIOD },
      { data: null },
      { data: [lease()] },
    ])
    await expect(book()).rejects.toThrow('insert failed')
    expect(cancelDraftEntry).toHaveBeenCalledTimes(1)
    expect(cancelDraftEntry).toHaveBeenCalledWith(mock.supabase, 'company-1', 'user-1', 'draft-1')
    expect(postingPort.commitSqlPosting).not.toHaveBeenCalled()
  })

  it('answers the drafting error even when a cancel fails', async () => {
    vi.mocked(cancelDraftEntry).mockRejectedValueOnce(new Error('cancel failed'))
    vi.mocked(postingPort.draftJournalEntry)
      .mockResolvedValueOnce({ id: 'draft-1' } as never)
      .mockRejectedValueOnce(new Error('insert failed'))
    mock.enqueueMany([
      { data: { finance_lease_capitalisation: true } },
      { data: PERIOD },
      { data: null },
      { data: [lease()] },
    ])
    await expect(book()).rejects.toThrow('insert failed')
  })
})

describe('createFinanceLease', () => {
  const input = () => {
    const { id: _id, company_id: _company, initial_entry_id: _entry, created_at: _created, ...rest } = lease()
    return rest
  }

  it('refuses an account the momsdeklaration reads, before the lease is saved', async () => {
    vi.mocked(fetchDynamicVatAccounts).mockResolvedValue(vatAccounts({ '5220': 'ruta22' }))
    await expect(createFinanceLease(mock.supabase as never, 'company-1', 'user-1', input())).rejects.toMatchObject({
      code: 'FINANCE_LEASE_ACCOUNT_VAT',
      details: { lease: 'Grävmaskin', account: '5220', ruta: 'ruta22' },
    })
    expect(mock.findCall('finance_leases', 'insert')).toBeUndefined()
  })

  it('refuses a BAS basis account of the declaration (4535, ruta 21) as the direct cost account', async () => {
    await expect(
      createFinanceLease(mock.supabase as never, 'company-1', 'user-1', { ...input(), direct_costs: '500', direct_cost_account: '4535' }),
    ).rejects.toMatchObject({ code: 'FINANCE_LEASE_ACCOUNT_VAT', details: { account: '4535', ruta: 'ruta21' } })
  })

  it('saves a lease whose accounts no ruta reads', async () => {
    mock.enqueue({ data: lease() })
    await expect(createFinanceLease(mock.supabase as never, 'company-1', 'user-1', input())).resolves.toMatchObject({
      id: 'lease-1',
    })
    expect(mock.findCall('finance_leases', 'insert')).toEqual([
      expect.objectContaining({ company_id: 'company-1', lease_cost_account: '5220' }),
    ])
  })
})
