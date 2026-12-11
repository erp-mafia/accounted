import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
import {
  FinanceLeaseError,
  bookFinanceLeaseYear,
  capitalisedFinanceLeases,
  capitalisedFinanceLeasesOfYear,
  capitalisedInYear,
  leasedAssetsOutsideRegister,
  createFinanceLease,
  deleteFinanceLease,
  financeLeasesMissingAtTransition,
  type FinanceLeaseRow,
} from '../register'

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
const PERIOD_2027 = { id: 'period-2', period_start: '2027-01-01', period_end: '2027-12-31' }
/** The company's fiscal years in the books: 2025, 2026 and 2027. */
const YEARS = [{ id: 'period-0', period_start: '2025-01-01', period_end: '2025-12-31' }, PERIOD, PERIOD_2027]

/** The company's VAT classification: `own` maps an account to the ruta its momskod reports to. */
const vatAccounts = (own: Record<string, string> = {}) =>
  ({
    mappingByAccount: new Map(Object.entries(own).map(([account, box]) => [account, { box }])),
    explicitAccounts: new Set<string>(),
  }) as never

/** The same with 2024 before them, for a company back on K3 after a K2 year. */
const YEARS_FROM_2024 = [{ id: 'period-a', period_start: '2024-01-01', period_end: '2024-12-31' }, ...YEARS]

/** 2025 reported under K2, every other year under K3. */
const k2In2025 = () =>
  vi.mocked(frameworkForYear).mockImplementation(async (_supabase, _company, periodId) => (periodId === 'period-0' ? 'k2' : 'k3'))

/** The first transition to K3, as the register words it for a lease named Grävmaskin. */
const FIRST_TRANSITION_SV =
  'Leasingavtalet Grävmaskin började före det första räkenskapsåret enligt K3 i bokföringen och bokförs inte av leasingregistret. ' +
  'Första gången ett företag tillämpar K3 tas ett finansiellt leasingavtal som löper vid övergången upp i ingångsbalansräkningen ' +
  '(BFNAR 2012:1 punkt 35.9 a), och ett avtal som tidigare redovisats som operationellt får där värderas till det återstående värde ' +
  'det har enligt avtalet vid övergången (punkt 35.28).'

/** A return to K3 after a K2 year, as the register words it for a lease named Grävmaskin. */
const RETURN_TO_K3_SV =
  'Leasingavtalet Grävmaskin började under ett räkenskapsår som inte redovisas enligt K3, efter ett räkenskapsår enligt K3 i bokföringen, ' +
  'och bokförs inte av leasingregistret. Ett företag som åter tillämpar K3 efter en period med annan normgivning tillämpar inte ' +
  'kapitel 35 en gång till (BFNAR 2012:1 punkt 35.1 andra stycket) utan reglerna om byte av redovisningsprincip i kapitel 10 ' +
  '(kommentaren till punkt 35.1).'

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
const book2027 = () => bookFinanceLeaseYear(mock.supabase as never, 'company-1', 'user-1', 'period-2')

/** What a booking reads before it drafts: the choice, the year, whether it is booked, the leases. */
function bookingOf(period: typeof PERIOD, rows: FinanceLeaseRow[]) {
  mock.enqueueMany([{ data: { finance_lease_capitalisation: true } }, { data: period }, { data: null }, { data: rows }])
}

/** The same for 2027, then the years and the booked years read for the leases that began before it unbooked. */
function booking2027WithEarlier(rows: FinanceLeaseRow[], bookedYears: string[] = [], years = YEARS) {
  bookingOf(PERIOD_2027, rows)
  mock.enqueueMany([{ data: years }, { data: bookedYears.map((id) => ({ fiscal_period_id: id })) }])
}

async function refusal(promise: Promise<unknown>): Promise<FinanceLeaseError> {
  const error = await promise.catch((e: unknown) => e)
  expect(error).toBeInstanceOf(FinanceLeaseError)
  return error as FinanceLeaseError
}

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

  it('drafts the start of a new lease and the year-end adjustment, and commits them with the year in one call', async () => {
    bookingOf(PERIOD, [lease(), lease({ id: 'lease-2', name: 'Senare', start_date: '2027-03-01' })])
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
    bookingOf(PERIOD_2027, [lease({ initial_entry_id: 'entry-0' })])
    const result = await book2027()
    expect(result.initialEntries).toEqual([])
    expect(postingPort.draftJournalEntry).toHaveBeenCalledTimes(1)
    expect(vi.mocked(postingPort.draftJournalEntry).mock.calls[0][0].input.source_type).toBe('year_end')
    expect(vi.mocked(postingPort.commitSqlPosting).mock.calls[0][0].args).toEqual([
      { fiscalPeriodId: 'period-2', starts: [], yearEnd: { id: 'draft-1' } },
    ])
  })

  it.each([
    ['no lease begins by its end', [lease({ start_date: '2027-03-01' })]],
    ['its only lease ended before it', [lease({ start_date: '2020-01-01', initial_entry_id: 'entry-0' })]],
  ])('records no year when there is nothing to post (%s), so a lease added later can still be booked', async (_why, rows) => {
    bookingOf(PERIOD, rows)
    await expect(book()).resolves.toEqual({ initialEntries: [], yearEndEntry: null })
    expectNothingDrafted()
  })

  it.each(['FINANCE_LEASE_YEAR_ALREADY_POSTED', 'FINANCE_LEASE_NOT_K3', 'FINANCE_LEASE_NOT_ENABLED', 'FINANCE_LEASE_STALE'] as const)(
    'answers the database refusing the year (%s) with that code',
    async (reason) => {
      vi.mocked(postingPort.commitSqlPosting).mockRejectedValueOnce(new FinanceLeaseRefusedError(reason))
      bookingOf(PERIOD, [lease()])
      const error = await refusal(book())
      expect(error).toMatchObject({ code: reason })
    },
  )

  it('posts the year-end verifikat once when the year is booked again after a failure', async () => {
    // The first attempt fails where the year is recorded; the second is the retry.
    vi.mocked(postingPort.commitSqlPosting).mockRejectedValueOnce(new Error('connection reset'))
    bookingOf(PERIOD, [lease()])
    await expect(book()).rejects.toThrow('connection reset')
    // Its drafts are cancelled: none is left to be committed on its own later.
    expect(vi.mocked(cancelDraftEntry).mock.calls.map((call) => call[3])).toEqual(['draft-1', 'draft-2'])

    // Nothing of the failed attempt stands: the lease's start is still unbooked.
    mock.reset()
    bookingOf(PERIOD, [lease()])
    await book()
    expect(await postedYearEnds()).toBe(1)
  })
})

describe('bookFinanceLeaseYear and a lease that began before the year without its start booked', () => {
  it.each([
    ['in a year reported under K2', '2025-06-01'],
    ['before every year in the books', '2024-03-01'],
  ])('refuses one that began before the first K3 year (%s), by name, with the first transition (35.9 a, 35.28)', async (_where, startDate) => {
    k2In2025()
    booking2027WithEarlier([lease({ start_date: startDate })])
    const error = await refusal(book2027())
    expect(error).toMatchObject({ code: 'FINANCE_LEASE_STARTED_BEFORE_K3', details: { leases: ['Grävmaskin'] } })
    expect(error.messages?.sv).toBe(`${FIRST_TRANSITION_SV} Ta bort avtalet ur registret, så kan övriga avtal bokföras.`)
    expect(error.messages?.en).toBe(
      'The lease Grävmaskin began before the first financial year under K3 in the books and is not booked by the lease register. ' +
        'The first time a company applies K3, a finance lease running at the transition is taken up in the opening balance sheet ' +
        '(BFNAR 2012:1 paragraph 35.9 a), and one reported as an operating lease before may be valued there at its remaining value ' +
        'under the agreement at the transition (paragraph 35.28). Delete it from the register, so the other leases can be booked.',
    )
    expect(error.messages?.sv).not.toContain('35.1 ')
    expectNothingDrafted()
  })

  it('refuses one that began in a K2 year after a K3 year, by name, with the return to K3 (35.1, not chapter 35)', async () => {
    k2In2025()
    booking2027WithEarlier([lease({ start_date: '2025-06-01' })], [], YEARS_FROM_2024)
    const error = await refusal(book2027())
    expect(error).toMatchObject({ code: 'FINANCE_LEASE_STARTED_BEFORE_K3', details: { leases: ['Grävmaskin'] } })
    expect(error.messages?.sv).toBe(`${RETURN_TO_K3_SV} Ta bort avtalet ur registret, så kan övriga avtal bokföras.`)
    expect(error.messages?.en).toBe(
      'The lease Grävmaskin began in a financial year not reported under K3, after a financial year under K3 in the books, ' +
        'and is not booked by the lease register. A company that applies K3 again after a period under another framework ' +
        'does not apply chapter 35 a second time (BFNAR 2012:1 paragraph 35.1, second subparagraph) but the rules on changes in ' +
        'accounting policies in chapter 10 (the comment on paragraph 35.1). Delete it from the register, so the other leases can be booked.',
    )
    expect(error.messages?.sv).not.toMatch(/35\.9|35\.28|före det första/)
    expectNothingDrafted()
  })

  it('names both kinds in one refusal: a lease from before the first K3 year and one from after a return', async () => {
    // 2023 under K2, 2024 under K3, 2025 under K2, K3 again from 2026.
    vi.mocked(frameworkForYear).mockImplementation(async (_supabase, _company, periodId) =>
      periodId === 'period-z' || periodId === 'period-0' ? 'k2' : 'k3',
    )
    booking2027WithEarlier(
      [
        lease({ id: 'a', name: 'Bil', start_date: '2023-03-01' }),
        lease({ id: 'b', name: 'Truck', start_date: '2025-09-01' }),
      ],
      [],
      [{ id: 'period-z', period_start: '2023-01-01', period_end: '2023-12-31' }, ...YEARS_FROM_2024],
    )
    const error = await refusal(book2027())
    expect(error).toMatchObject({ code: 'FINANCE_LEASE_STARTED_BEFORE_K3', details: { leases: ['Bil', 'Truck'] } })
    expect(error.messages?.sv).toBe(
      `${FIRST_TRANSITION_SV.replace('Grävmaskin', 'Bil')} ${RETURN_TO_K3_SV.replace('Grävmaskin', 'Truck')} ` +
        'Ta bort avtalen ur registret, så kan övriga avtal bokföras.',
    )
  })

  it('refuses one that began in a year booked without it, by name, with the way on', async () => {
    booking2027WithEarlier([lease({ start_date: '2026-06-01' })], ['period-1'])
    const error = await refusal(book2027())
    expect(error).toMatchObject({ code: 'FINANCE_LEASE_START_YEAR_BOOKED', details: { leases: ['Grävmaskin'] } })
    expect(error.messages?.sv).toBe(
      'Leasingavtalet Grävmaskin började under ett räkenskapsår som redan är bokfört i leasingregistret utan avtalet, ' +
        'och registret bokför inte i efterhand ett avtal i ett bokfört år. Ta bort avtalet ur registret, så kan övriga avtal bokföras.',
    )
    expectNothingDrafted()
  })

  it('refuses one whose year is not booked yet: book that year first, or delete it', async () => {
    booking2027WithEarlier([lease()])
    const error = await refusal(book2027())
    expect(error).toMatchObject({ code: 'FINANCE_LEASE_START_NOT_BOOKED', details: { leases: ['Grävmaskin'] } })
    expect(error.messages?.sv).toBe(
      'Leasingavtalet Grävmaskin började ett tidigare räkenskapsår som inte är bokfört i leasingregistret. ' +
        'Bokför det året först, eller ta bort avtalet ur registret om det inte ska bokföras här.',
    )
    expect(error.messages?.en).toBe(
      'The lease Grävmaskin began in an earlier financial year the lease register has not booked. ' +
        'Book that year first, or delete it from the register if it is not to be booked here.',
    )
    expectNothingDrafted()
  })

  it('names every lease it can never book, those outside K3 first', async () => {
    k2In2025()
    booking2027WithEarlier([
      lease({ id: 'a', name: 'Bil', start_date: '2025-02-01' }),
      lease({ id: 'b', name: 'Truck', start_date: '2025-09-01' }),
      lease({ id: 'c', name: 'Grävmaskin', start_date: '2026-01-01' }),
    ])
    const error = await refusal(book2027())
    expect(error).toMatchObject({ code: 'FINANCE_LEASE_STARTED_BEFORE_K3', details: { leases: ['Bil', 'Truck'] } })
    expect(error.messages?.sv).toMatch(/^Leasingavtalen Bil och Truck började före /)
    expect(error.messages?.sv).toMatch(/Ta bort avtalen ur registret, så kan övriga avtal bokföras\.$/)
    expect(error.messages?.en).toMatch(/^The leases Bil and Truck began before .* and are not booked /)
    // One read of each year's framework, however many leases began in it.
    expect(vi.mocked(frameworkForYear).mock.calls.map((call) => call[2])).toEqual(['period-2', 'period-0', 'period-1'])
  })
})

describe('bookFinanceLeaseYear and the momsdeklaration', () => {
  it('refuses a line on an account a momsruta reads, naming the lease and the account: a new lease is added again', async () => {
    vi.mocked(fetchDynamicVatAccounts).mockResolvedValue(vatAccounts({ '5220': 'ruta21' }))
    // Paid in advance, so the year-end moves the first payment off 5220 in 2026.
    bookingOf(PERIOD, [lease({ payments_in_advance: true })])
    const error = await refusal(book())
    expect(error).toMatchObject({
      code: 'FINANCE_LEASE_ACCOUNT_VAT',
      details: { lease: 'Grävmaskin', account: '5220', ruta: 'ruta21' },
    })
    expect(error.messages?.sv).toBe(
      'Leasingavtalet Grävmaskin bokför i år på konto 5220, som momsdeklarationen läser i ruta 21. ' +
        'Registrets verifikat flyttar bara belopp mellan avtalets konton och får inte ändra deklarationen. ' +
        'Ta bort avtalet ur registret och lägg upp det igen med ett konto som ingen ruta läser.',
    )
    expectNothingDrafted()
  })

  it('tells how a lease whose start is booked goes on: its accounts stay, the momskod decides', async () => {
    vi.mocked(fetchDynamicVatAccounts).mockResolvedValue(vatAccounts({ '5220': 'ruta21' }))
    bookingOf(PERIOD_2027, [lease({ initial_entry_id: 'entry-0' })])
    const error = await refusal(book2027())
    expect(error).toMatchObject({ code: 'FINANCE_LEASE_ACCOUNT_VAT', details: { lease: 'Grävmaskin', account: '5220' } })
    expect(error.messages?.sv).toBe(
      'Leasingavtalet Grävmaskin bokför i år på konto 5220, som momsdeklarationen läser i ruta 21. ' +
        'Registrets verifikat flyttar bara belopp mellan avtalets konton och får inte ändra deklarationen. ' +
        'Avtalets konton kan inte bytas när dess start är bokförd, så året kan bokföras först när ingen ruta läser kontot. ' +
        'Vilken ruta som läser ett konto styrs av kontots momskod i kontoplanen.',
    )
    expectNothingDrafted()
  })

  it('checks only the accounts the year books on: a lease with no payment in the year stops nothing', async () => {
    // Paid in arrears from 2026-01-01: the first payment falls in 2027.
    vi.mocked(fetchDynamicVatAccounts).mockResolvedValue(vatAccounts({ '5220': 'ruta21' }))
    bookingOf(PERIOD, [lease()])
    await expect(book()).resolves.toMatchObject({ initialEntries: [{ id: 'draft-1' }] })
    const accounts = vi
      .mocked(postingPort.draftJournalEntry)
      .mock.calls.flatMap(([request]) => request.input.lines.map((line) => line.account_number))
    expect(accounts).not.toContain('5220')
  })

  it('checks only the accounts the year books on: an ended lease stops nothing', async () => {
    // Three yearly payments from 2020 and written off over the same three
    // years: nothing of it is booked in 2026.
    vi.mocked(fetchDynamicVatAccounts).mockResolvedValue(vatAccounts({ '5221': 'ruta21' }))
    bookingOf(PERIOD, [
      lease({ id: 'old', name: 'Gammal', start_date: '2020-01-01', lease_cost_account: '5221', initial_entry_id: 'entry-0' }),
      lease(),
    ])
    const result = await book()
    expect(result.initialEntries).toEqual([{ id: 'draft-1', status: 'posted' }])
    const accounts = vi
      .mocked(postingPort.draftJournalEntry)
      .mock.calls.flatMap(([request]) => request.input.lines.map((line) => line.account_number))
    expect(accounts).not.toContain('5221')
  })

  it('reads no account for direct costs the lease does not have', async () => {
    bookingOf(PERIOD, [lease({ direct_costs: '0', direct_cost_account: '4535' })])
    await expect(book()).resolves.toMatchObject({ initialEntries: [{ id: 'draft-1' }] })
  })
})

describe('bookFinanceLeaseYear when drafting fails', () => {
  it('cancels the drafts it made and numbers nothing', async () => {
    vi.mocked(postingPort.draftJournalEntry)
      .mockResolvedValueOnce({ id: 'draft-1' } as never)
      .mockRejectedValueOnce(new Error('insert failed'))
    bookingOf(PERIOD, [lease()])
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
    bookingOf(PERIOD, [lease()])
    await expect(book()).rejects.toThrow('insert failed')
  })
})

describe('createFinanceLease', () => {
  const input = () => {
    const { id: _id, company_id: _company, initial_entry_id: _entry, created_at: _created, ...rest } = lease()
    return rest
  }
  const create = (overrides: Partial<ReturnType<typeof input>> = {}) =>
    createFinanceLease(mock.supabase as never, 'company-1', 'user-1', { ...input(), ...overrides })

  /** The company's years and the years the register booked, read before the lease is taken in. */
  const startYears = (booked: string[] = []) =>
    mock.enqueueMany([{ data: YEARS }, { data: booked.map((id) => ({ fiscal_period_id: id })) }])

  it.each([
    ['before the first K3 year: the first transition', YEARS, FIRST_TRANSITION_SV],
    ['in a K2 year after a K3 year: the return to K3', YEARS_FROM_2024, RETURN_TO_K3_SV],
  ])('refuses a lease that began %s, by name, before it is saved', async (_case, years, message) => {
    k2In2025()
    mock.enqueueMany([{ data: years }, { data: [] }])
    const error = await refusal(create({ start_date: '2025-06-01' }))
    expect(error).toMatchObject({ code: 'FINANCE_LEASE_STARTED_BEFORE_K3', details: { leases: ['Grävmaskin'] } })
    expect(error.messages?.sv).toBe(message)
    expect(mock.findCall('finance_leases', 'insert')).toBeUndefined()
  })

  it('refuses a lease that begins in a year the register has booked', async () => {
    startYears(['period-1'])
    const error = await refusal(create({ start_date: '2026-06-01' }))
    expect(error).toMatchObject({ code: 'FINANCE_LEASE_START_YEAR_BOOKED', details: { leases: ['Grävmaskin'] } })
    expect(error.messages?.sv).toBe(
      'Leasingavtalet Grävmaskin börjar under ett räkenskapsår som redan är bokfört i leasingregistret, ' +
        'och registret bokför inte i efterhand ett avtal i ett bokfört år.',
    )
    expect(mock.findCall('finance_leases', 'insert')).toBeUndefined()
  })

  it('refuses an account the momsdeklaration reads, before the lease is saved', async () => {
    vi.mocked(fetchDynamicVatAccounts).mockResolvedValue(vatAccounts({ '5220': 'ruta22' }))
    startYears()
    const error = await refusal(create())
    expect(error).toMatchObject({
      code: 'FINANCE_LEASE_ACCOUNT_VAT',
      details: { lease: 'Grävmaskin', account: '5220', ruta: 'ruta22' },
    })
    expect(error.messages?.sv).toBe(
      'Konto 5220 läses av momsdeklarationen i ruta 22. Leasingregistrets verifikat flyttar bara belopp mellan avtalets konton ' +
        'och får inte ändra deklarationen, så välj ett konto som ingen ruta läser.',
    )
    expect(mock.findCall('finance_leases', 'insert')).toBeUndefined()
  })

  it('refuses a BAS basis account of the declaration (4535, ruta 21) as the direct cost account', async () => {
    startYears()
    await expect(create({ direct_costs: '500', direct_cost_account: '4535' })).rejects.toMatchObject({
      code: 'FINANCE_LEASE_ACCOUNT_VAT',
      details: { account: '4535', ruta: 'ruta21' },
    })
  })

  it('reads no direct cost account for a lease without direct costs', async () => {
    startYears()
    mock.enqueue({ data: lease() })
    await expect(create({ direct_costs: '0', direct_cost_account: '4535' })).resolves.toMatchObject({ id: 'lease-1' })
  })

  it.each([
    ['in a K3 year not booked yet', '2026-06-01'],
    ['after every year in the books', '2028-02-01'],
  ])('saves a lease that begins %s on accounts no ruta reads', async (_where, startDate) => {
    startYears(['period-0'])
    mock.enqueue({ data: lease() })
    await expect(create({ start_date: startDate })).resolves.toMatchObject({ id: 'lease-1' })
    expect(mock.findCall('finance_leases', 'insert')).toEqual([
      expect.objectContaining({ company_id: 'company-1', lease_cost_account: '5220', start_date: startDate }),
    ])
  })
})

describe('deleteFinanceLease', () => {
  const remove = () => deleteFinanceLease(mock.supabase as never, 'company-1', 'lease-1')

  it('removes a lease whose start is not booked, and only while it is not', async () => {
    mock.enqueueMany([{ data: { id: 'lease-1', name: 'Grävmaskin', initial_entry_id: null } }, { data: [{ id: 'lease-1' }] }])
    await expect(remove()).resolves.toBeUndefined()
    const deleteAt = mock.calls.findIndex((call) => call.table === 'finance_leases' && call.method === 'delete')
    expect(deleteAt).toBeGreaterThan(-1)
    expect(mock.calls.slice(deleteAt + 1).map((call) => [call.method, ...call.args])).toEqual([
      ['eq', 'company_id', 'company-1'],
      ['eq', 'id', 'lease-1'],
      ['is', 'initial_entry_id', null],
      ['select', 'id'],
    ])
  })

  it('keeps a lease whose start is booked: it is part of the books', async () => {
    mock.enqueue({ data: { id: 'lease-1', name: 'Grävmaskin', initial_entry_id: 'entry-1' } })
    await expect(remove()).rejects.toMatchObject({ code: 'FINANCE_LEASE_BOOKED', details: { lease: 'Grävmaskin' } })
    expect(mock.findCall('finance_leases', 'delete')).toBeUndefined()
  })

  it('keeps a lease whose start a booking linked in the meantime, read again after the delete removed nothing', async () => {
    mock.enqueueMany([
      { data: { id: 'lease-1', name: 'Grävmaskin', initial_entry_id: null } },
      { data: [] },
      { data: { id: 'lease-1', name: 'Grävmaskin', initial_entry_id: 'entry-1' } },
    ])
    await expect(remove()).rejects.toMatchObject({ code: 'FINANCE_LEASE_BOOKED', details: { lease: 'Grävmaskin' } })
    expect(mock.calls.filter((call) => call.table === 'finance_leases' && call.method === 'maybeSingle')).toHaveLength(2)
  })

  it('answers a lease an earlier delete took in the meantime as not found, not as booked', async () => {
    mock.enqueueMany([{ data: { id: 'lease-1', name: 'Grävmaskin', initial_entry_id: null } }, { data: [] }, { data: null }])
    await expect(remove()).rejects.toMatchObject({ code: 'FINANCE_LEASE_NOT_FOUND' })
  })

  it('calls a lease neither gone nor booked when it is still there unbooked and the delete removed nothing', async () => {
    const unbooked = { data: { id: 'lease-1', name: 'Grävmaskin', initial_entry_id: null } }
    mock.enqueueMany([unbooked, { data: [] }, unbooked])
    const error = await remove().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(FinanceLeaseError)
  })

  it('answers a lease outside the company as not found', async () => {
    mock.enqueue({ data: null })
    await expect(remove()).rejects.toMatchObject({ code: 'FINANCE_LEASE_NOT_FOUND' })
    expect(mock.findCall('finance_leases', 'delete')).toBeUndefined()
  })
})

describe('capitalisedFinanceLeases', () => {
  // Grävmaskin from 2026-01-01: the present value 99 474,08 kr of three
  // yearly payments of 40 000 kr at 10 %, depreciated over the 36 months.
  const booked = lease({ initial_entry_id: 'je-start' })

  it('holds a lease whose start the register booked, at its carrying amount on the balansdag', () => {
    expect(capitalisedFinanceLeases([booked], '2026-01-01', '2026-12-31')).toEqual([{ row: booked, carrying: 66_316.05 }])
    expect(capitalisedFinanceLeases([booked], '2027-01-01', '2027-12-31')).toEqual([{ row: booked, carrying: 33_158.03 }])
  })

  it('holds a lease while its term runs, its asset depreciated to nothing included', () => {
    // The last payment falls due 2029-01-01: on 2028-12-31 the lease runs.
    expect(capitalisedFinanceLeases([booked], '2028-01-01', '2028-12-31')).toEqual([{ row: booked, carrying: 0 }])
  })

  it('holds no lease with its start unbooked, begun after the balansdag, or whose term has ended by it', () => {
    expect(capitalisedFinanceLeases([lease()], '2026-01-01', '2026-12-31')).toEqual([])
    expect(capitalisedFinanceLeases([booked], '2025-01-01', '2025-12-31')).toEqual([])
    expect(capitalisedFinanceLeases([booked], '2029-01-01', '2029-12-31')).toEqual([])
  })

  it('holds no lease whose term has ended, even when the asset passed to the company and is still depreciated', () => {
    // Ownership passes at the end of the term: depreciated over 60 months, 20 % is left on 2029-12-31.
    const owned = lease({ initial_entry_id: 'je-start', ownership_transfers: true })
    expect(capitalisedFinanceLeases([owned], '2028-01-01', '2028-12-31').map((held) => held.carrying)).toEqual([39_789.63])
    expect(capitalisedFinanceLeases([owned], '2029-01-01', '2029-12-31')).toEqual([])
  })

  it('holds no lease whose term ended during the year, though the lease ran in it', () => {
    // From 2025-07-01 for 36 months: the term ends 2028-07-01 and the asset passes to the company.
    const owned = lease({ initial_entry_id: 'je-start', ownership_transfers: true, start_date: '2025-07-01' })
    expect(capitalisedFinanceLeases([owned], '2027-01-01', '2027-12-31')).toHaveLength(1)
    expect(capitalisedFinanceLeases([owned], '2028-01-01', '2028-12-31')).toEqual([])
    expect(capitalisedInYear([owned], '2028-01-01', '2028-12-31')).toBe(true)
  })
})

describe('capitalisedInYear', () => {
  const booked = lease({ initial_entry_id: 'je-start' })

  it('holds a lease the register booked that ran at some time in the year, the year its term ends in included', () => {
    expect(capitalisedInYear([booked], '2026-01-01', '2026-12-31')).toBe(true)
    // The term ends 2029-01-01: the lease runs through 2028-12-31, also in a year that goes on past it.
    expect(capitalisedInYear([booked], '2028-01-01', '2028-12-31')).toBe(true)
    expect(capitalisedInYear([booked], '2028-07-01', '2029-06-30')).toBe(true)
  })

  it('holds no lease with its start unbooked, begun after the year, or ended before it', () => {
    expect(capitalisedInYear([lease()], '2026-01-01', '2026-12-31')).toBe(false)
    expect(capitalisedInYear([booked], '2025-01-01', '2025-12-31')).toBe(false)
    expect(capitalisedInYear([booked], '2029-01-01', '2029-12-31')).toBe(false)
  })
})

describe('leasedAssetsOutsideRegister', () => {
  const balance = (account: string, debit: number, credit = 0) => ({ account_number: account, closing_debit: debit, closing_credit: credit })
  // The register debited 1227 with the Grävmaskin's initial asset, 99 474,08 kr.
  const booked = lease({ initial_entry_id: 'je-start' })

  it('gives what 1217 and 1227 hold beyond the initial assets the register booked on them', () => {
    expect(leasedAssetsOutsideRegister([balance('1227', 180_000), balance('1229', 0, 36_000)], [], '2026-12-31')).toEqual([
      { account: '1227', amount: 180_000 },
    ])
    expect(leasedAssetsOutsideRegister([balance('1217', 50_000), balance('1227', 279_474.08)], [booked], '2026-12-31')).toEqual([
      { account: '1217', amount: 50_000 },
      { account: '1227', amount: 180_000 },
    ])
  })

  it('finds nothing when the register booked all of it, a lease whose term has ended included', () => {
    expect(leasedAssetsOutsideRegister([balance('1227', 99_474.08)], [booked], '2026-12-31')).toEqual([])
    expect(leasedAssetsOutsideRegister([balance('1227', 99_474.08)], [booked], '2030-12-31')).toEqual([])
  })

  it('counts no register lease whose start is unbooked or after the balansdag, and reads no other account', () => {
    expect(leasedAssetsOutsideRegister([balance('1227', 99_474.08)], [lease()], '2026-12-31')).toEqual([
      { account: '1227', amount: 99_474.08 },
    ])
    expect(leasedAssetsOutsideRegister([balance('1227', 99_474.08)], [booked], '2025-12-31')).toEqual([
      { account: '1227', amount: 99_474.08 },
    ])
    expect(leasedAssetsOutsideRegister([balance('1220', 180_000), balance('1227', 0)], [], '2026-12-31')).toEqual([])
  })

  it('gives the whole balance when the account holds less than the register booked on it', () => {
    // 60 000 kr of the start moved off 1227, and 40 000 kr of another asset booked on it.
    expect(leasedAssetsOutsideRegister([balance('1227', 79_474.08)], [booked], '2026-12-31')).toEqual([
      { account: '1227', amount: 79_474.08 },
    ])
  })
})

describe('capitalisedFinanceLeasesOfYear', () => {
  const year = { id: 'period-1', start: '2026-01-01', end: '2026-12-31' }

  it('says whether the register booked the year, as only then the carrying amounts are the books\'', async () => {
    mock.enqueueMany([
      { data: [lease({ initial_entry_id: 'je-start' })] },
      { data: { finance_lease_capitalisation: true } },
      { data: [{ id: 'je-start', status: 'posted' }] },
      { data: [{ id: 'period-1' }] },
      { data: [{ fiscal_period_id: 'period-1', journal_entry_id: 'je-2026' }] },
      { data: [{ id: 'je-2026', status: 'posted' }] },
    ])
    const result = await capitalisedFinanceLeasesOfYear(mock.supabase as never, 'company-1', year, [])
    expect(result.leases.map((capitalised) => capitalised.carrying)).toEqual([66_316.05])
    expect(result.yearsBooked).toBe(true)
    expect(result.inYear).toBe(true)
    expect(result.capitalisationChosen).toBe(true)
    expect(mock.findCalls('finance_lease_postings', 'in')).toEqual([['fiscal_period_id', ['period-1']]])

    mock.enqueueMany([
      { data: [lease({ initial_entry_id: 'je-start' })] },
      { data: null },
      { data: [{ id: 'je-start', status: 'posted' }] },
      { data: [{ id: 'period-1' }] },
      { data: [] },
    ])
    expect((await capitalisedFinanceLeasesOfYear(mock.supabase as never, 'company-1', year, [])).yearsBooked).toBe(false)
  })

  it('asks every year since the earliest lease began to be booked, as each holds its depreciation', async () => {
    // The Grävmaskin began 2026-01-01; in 2027 the register must have booked 2026 and 2027.
    const year2027 = { id: 'period-2', start: '2027-01-01', end: '2027-12-31' }
    const years = { data: [{ id: 'period-1' }, { id: 'period-2' }] }
    const start = { data: [{ id: 'je-start', status: 'posted' }] }
    mock.enqueueMany([
      { data: [lease({ initial_entry_id: 'je-start' })] },
      { data: null },
      start,
      years,
      { data: [{ fiscal_period_id: 'period-2', journal_entry_id: 'je-2027' }] },
      { data: [{ id: 'je-2027', status: 'posted' }] },
    ])
    expect((await capitalisedFinanceLeasesOfYear(mock.supabase as never, 'company-1', year2027, [])).yearsBooked).toBe(false)
    expect(mock.findCalls('fiscal_periods', 'lte')).toEqual([['period_start', '2027-12-31']])
    expect(mock.findCalls('fiscal_periods', 'gte')).toEqual([['period_end', '2026-01-01']])

    mock.enqueueMany([
      { data: [lease({ initial_entry_id: 'je-start' })] },
      { data: null },
      start,
      years,
      {
        data: [
          { fiscal_period_id: 'period-1', journal_entry_id: 'je-2026' },
          { fiscal_period_id: 'period-2', journal_entry_id: 'je-2027' },
        ],
      },
      { data: [{ id: 'je-2026', status: 'posted' }, { id: 'je-2027', status: 'posted' }] },
    ])
    expect((await capitalisedFinanceLeasesOfYear(mock.supabase as never, 'company-1', year2027, [])).yearsBooked).toBe(true)
  })

  // A storno keeps the posting row and the lease's initial_entry_id: the
  // reversed verifikat no longer carries the year, nor the start.
  it('reads a year whose verifikat was reversed as not booked, and a reversed start as not booked', async () => {
    mock.enqueueMany([
      { data: [lease({ initial_entry_id: 'je-start' })] },
      { data: null },
      { data: [{ id: 'je-start', status: 'posted' }] },
      { data: [{ id: 'period-1' }] },
      { data: [{ fiscal_period_id: 'period-1', journal_entry_id: 'je-2026' }] },
      { data: [{ id: 'je-2026', status: 'reversed' }] },
    ])
    expect((await capitalisedFinanceLeasesOfYear(mock.supabase as never, 'company-1', year, [])).yearsBooked).toBe(false)

    mock.enqueueMany([
      { data: [lease({ initial_entry_id: 'je-start' })] },
      { data: null },
      { data: [{ id: 'je-start', status: 'reversed' }] },
    ])
    const books = [{ account_number: '1227', closing_debit: 99_474.08, closing_credit: 0 }]
    const reversedStart = await capitalisedFinanceLeasesOfYear(mock.supabase as never, 'company-1', year, books)
    expect(reversedStart.leases).toEqual([])
    expect(reversedStart.yearsBooked).toBe(false)
    expect(reversedStart.outsideRegister).toEqual([{ account: '1227', amount: 99_474.08 }])
  })

  it('reads no postings when the register holds no capitalised lease, and the leased assets in the books either way', async () => {
    mock.enqueueMany([{ data: [lease()] }, { data: { finance_lease_capitalisation: false } }])
    const books = [{ account_number: '1227', closing_debit: 180_000, closing_credit: 0 }]
    expect(await capitalisedFinanceLeasesOfYear(mock.supabase as never, 'company-1', year, books)).toEqual({
      leases: [],
      yearsBooked: false,
      inYear: false,
      outsideRegister: [{ account: '1227', amount: 180_000 }],
      capitalisationChosen: false,
    })
    expect(mock.findCall('finance_lease_postings', 'select')).toBeUndefined()
  })
})

// K3 35.9 a: every asset and liability K3 recognises is in the opening
// balance of the first K3 year, 2027 here.
describe('financeLeasesMissingAtTransition', () => {
  beforeEach(() => vi.stubEnv('NEXT_PUBLIC_FINANCE_LEASE_ENABLED', 'true'))
  afterEach(() => vi.unstubAllEnvs())

  const missing = () => financeLeasesMissingAtTransition(mock.supabase as never, 'company-1', '2027-01-01')
  const chose = { data: { finance_lease_capitalisation: true } }

  it('names a lease that began before the transition date, runs past it and is not booked', async () => {
    // The Grävmaskin runs from 2026-01-01 to 2028-12-31.
    mock.enqueueMany([chose, { data: [lease(), lease({ id: 'lease-2', name: 'Lastbil', start_date: '2026-06-01' })] }])
    expect(await missing()).toEqual(['Grävmaskin', 'Lastbil'])
  })

  it('names a lease taken in before the switch to K3, while its start fell after every year in the books', async () => {
    // Every year in the books, 2025 to 2027, under K2: a start in 2028 is
    // after them all, so the register takes the lease in without asking
    // which framework that year will have.
    vi.mocked(frameworkForYear).mockResolvedValue('k2')
    const { id: _id, company_id: _company, initial_entry_id: _entry, ...input } = lease({ start_date: '2028-02-01' })
    mock.enqueueMany([{ data: YEARS }, { data: [] }, { data: lease({ start_date: '2028-02-01' }) }])
    await createFinanceLease(mock.supabase as never, 'company-1', 'user-1', input)
    expect(frameworkForYear).not.toHaveBeenCalled()
    // 2028 then reported under K2 too, and 2029 the first K3 year: the lease
    // began before that transition date and runs past it.
    mock.enqueueMany([chose, { data: [lease({ start_date: '2028-02-01' })] }])
    expect(await financeLeasesMissingAtTransition(mock.supabase as never, 'company-1', '2029-01-01')).toEqual(['Grävmaskin'])
  })

  it('names one whose start was reversed by storno, and none whose start stands', async () => {
    const booked = { data: [lease({ initial_entry_id: 'je-start' })] }
    mock.enqueueMany([chose, booked, { data: [{ id: 'je-start', status: 'reversed' }] }])
    expect(await missing()).toEqual(['Grävmaskin'])
    mock.enqueueMany([chose, booked, { data: [{ id: 'je-start', status: 'posted' }] }])
    expect(await missing()).toEqual([])
  })

  it('names no lease when the register holds none', async () => {
    mock.enqueueMany([chose, { data: [] }])
    expect(await missing()).toEqual([])
  })

  it('names no lease that begins on the transition date or later: the register books its start', async () => {
    mock.enqueueMany([chose, { data: [lease({ start_date: '2027-01-01' }), lease({ start_date: '2027-03-01' })] }])
    expect(await missing()).toEqual([])
  })

  it('names no lease that has ended by the transition date, and one that runs on past it', async () => {
    // Three years from 2024-01-01 end on 2026-12-31; from 2024-02-01 they end on 2027-01-31.
    mock.enqueueMany([chose, { data: [lease({ start_date: '2024-01-01' })] }])
    expect(await missing()).toEqual([])
    mock.enqueueMany([chose, { data: [lease({ start_date: '2024-02-01' })] }])
    expect(await missing()).toEqual(['Grävmaskin'])
  })

  it('names none under the relief of K3 20.29, where every lease is operational', async () => {
    mock.enqueueMany([{ data: { finance_lease_capitalisation: false } }])
    expect(await missing()).toEqual([])
    expect(mock.findCall('finance_leases', 'select')).toBeUndefined()
  })

  it('names none, and reads nothing, while the register is switched off', async () => {
    vi.stubEnv('NEXT_PUBLIC_FINANCE_LEASE_ENABLED', '')
    expect(await missing()).toEqual([])
    expect(mock.findCall('company_settings', 'select')).toBeUndefined()
  })
})
