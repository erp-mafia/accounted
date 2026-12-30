import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/posting/port', () => ({
  postingPort: { draftJournalEntry: vi.fn(), commitSqlPosting: vi.fn(), reverseJournalEntry: vi.fn() },
}))
vi.mock('@/lib/bookkeeping/engine', () => ({ cancelDraftEntry: vi.fn() }))
vi.mock('@/lib/core/bookkeeping/period-status', () => ({ resolvePeriodStatusForDate: vi.fn() }))
vi.mock('../currency-revaluation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../currency-revaluation')>()),
  previewCurrencyRevaluation: vi.fn(),
  requireFxExposureScope: vi.fn(),
}))

import { postingPort } from '@/lib/posting/port'
import { cancelDraftEntry } from '@/lib/bookkeeping/engine'
import {
  BookkeepingDatabaseError,
  MonthlyCurrencyRevaluationExistsError,
  TargetPeriodClosedError,
  TargetPeriodLockedError,
} from '@/lib/bookkeeping/errors'
import { resolvePeriodStatusForDate } from '@/lib/core/bookkeeping/period-status'
import { previewCurrencyRevaluation, requireFxExposureScope, ClosingRateUnavailableError } from '../currency-revaluation'
import {
  MonthlyRevaluationError,
  assertMonthEndInsidePeriod,
  executeMonthlyCurrencyRevaluation,
  isMonthEnd,
} from '../currency-revaluation-monthly'

/** A verifikat of the year; a stornoed one (reversed) by a storno dated `stornoed_on`, its own date by default. */
type YearRow = { id: string; source_id: string | null; status: string; entry_date: string; stornoed_on?: string }

let enabled = true
/** What each read of the year's currency_revaluation verifikat answers, in turn; the last one stays. */
let yearReads: YearRow[][] = [[]]

function supabase() {
  let year: YearRow[] = []
  return {
    from: vi.fn((table: string) => {
      const builder: Record<string, unknown> = {}
      let stornos = false
      // readYearRevaluations reads its pages through fetchAllRows: one page
      // here, then the posted stornos of what it read.
      for (const method of ['select', 'in', 'order', 'range']) builder[method] = () => builder
      builder.eq = (column: string, value: unknown) => {
        if (column === 'source_type' && value === 'storno') stornos = true
        return builder
      }
      builder.maybeSingle = async () => ({ data: table === 'company_settings' ? { fx_revaluation_monthly: enabled } : null, error: null })
      builder.single = async () => ({ data: { period_start: '2026-01-01', period_end: '2026-12-31' }, error: null })
      builder.then = (resolve: (value: unknown) => void) => {
        if (stornos) {
          return resolve({
            data: year
              .filter((row) => row.status === 'reversed')
              .map((row) => ({ id: `storno-${row.id}`, reverses_id: row.id, entry_date: row.stornoed_on ?? row.entry_date })),
            error: null,
          })
        }
        year = (yearReads.length > 1 ? yearReads.shift() : yearReads[0]) ?? []
        return resolve({ data: year.map(({ stornoed_on: _stornoedOn, ...row }) => row), error: null })
      }
      return builder
    }),
  } as never
}

const june = (status: string): YearRow => ({ id: 'june', source_id: null, status, entry_date: '2026-06-30' })
const juneReversal = (status: string): YearRow => ({ id: 'june-reversal', source_id: 'june', status, entry_date: '2026-07-01' })
const reverse = vi.mocked(postingPort.reverseJournalEntry)
const periodStatus = vi.mocked(resolvePeriodStatusForDate)
/** The dates the run asked about, in order. */
const datesAsked = () => periodStatus.mock.calls.map((call) => call[2])

const preview = {
  items: [{ type: 'receivable', source_id: 'i1' }],
  lines: [
    { account_number: '1510', debit_amount: 500, credit_amount: 0 },
    { account_number: '3960', debit_amount: 0, credit_amount: 500 },
  ],
  closingRates: { EUR: 11.5 },
  totalGain: 500,
  totalLoss: 0,
  netEffect: 500,
  unconvertedFx: [],
  unconvertedFxCount: 0,
  missingClosingRates: [],
}

const draft = vi.mocked(postingPort.draftJournalEntry)
const commit = vi.mocked(postingPort.commitSqlPosting)

/** The business event the nth draft would record (built only while the port is on). */
function eventOf(call: number) {
  const { event } = draft.mock.calls[call][0]
  return typeof event === 'function' ? event() : event
}

beforeEach(() => {
  vi.clearAllMocks()
  enabled = true
  yearReads = [[]]
  vi.mocked(requireFxExposureScope).mockResolvedValue('all')
  vi.mocked(previewCurrencyRevaluation).mockResolvedValue(preview as never)
  draft.mockReset()
  draft.mockResolvedValueOnce({ id: 'reval-draft' } as never).mockResolvedValueOnce({ id: 'reversal-draft' } as never)
  commit.mockResolvedValue({ entry: { id: 'reval-1' }, reversal: { id: 'reversal-1' } } as never)
  vi.mocked(cancelDraftEntry).mockResolvedValue({} as never)
  periodStatus.mockResolvedValue({ period_id: 'period-1', status: 'open', lock_date: null })
})

describe('month ends', () => {
  it('knows a month end and refuses the balansdag and dates outside the year', () => {
    expect(isMonthEnd('2026-02-28')).toBe(true)
    expect(isMonthEnd('2028-02-28')).toBe(false)
    expect(isMonthEnd('2026-06-15')).toBe(false)
    expect(() => assertMonthEndInsidePeriod('2026-06-30', '2026-01-01', '2026-12-31')).not.toThrow()
    expect(() => assertMonthEndInsidePeriod('2026-12-31', '2026-01-01', '2026-12-31')).toThrow(MonthlyRevaluationError)
    expect(() => assertMonthEndInsidePeriod('2025-12-31', '2026-01-01', '2026-12-31')).toThrow(MonthlyRevaluationError)
  })
})

describe('executeMonthlyCurrencyRevaluation', () => {
  it('books nothing for a month end that is not over', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-30T17:00:00Z') })
    try {
      await expect(
        executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'),
      ).rejects.toMatchObject({ code: 'FX_REVALUATION_DAY_NOT_OVER', firstDay: '2026-07-01' })
      expect(draft).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('drafts the revaluation and its återföring of the next day, and posts both in one call', async () => {
    const result = await executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1')

    expect(result?.entry).toEqual({ id: 'reval-1' })
    expect(result?.reversal).toEqual({ id: 'reversal-1' })
    expect(vi.mocked(previewCurrencyRevaluation).mock.calls[0][2]).toBe('2026-06-30')
    // The invoices only: the valutakonton are valued on balansdagen.
    expect(vi.mocked(previewCurrencyRevaluation).mock.calls[0][3]).toMatchObject({ cashAccounts: false })
    expect(draft.mock.calls[0][0].input).toEqual({
      fiscal_period_id: 'period-1',
      entry_date: '2026-06-30',
      description: 'Omvärdering utländsk valuta 2026-06-30 (månadsskifte)',
      source_type: 'currency_revaluation',
      voucher_series: 'A',
      lines: preview.lines,
    })
    // An ordinary verifikat naming the revaluation, every line on the other
    // side: not a storno, which would say the revaluation was an error.
    expect(draft.mock.calls[1][0].input).toEqual({
      fiscal_period_id: 'period-1',
      entry_date: '2026-07-01',
      description: 'Återföring omvärdering utländsk valuta 2026-06-30 (månadsskifte)',
      source_type: 'currency_revaluation',
      source_id: 'reval-draft',
      voucher_series: 'A',
      lines: [
        { account_number: '1510', debit_amount: 0, credit_amount: 500, line_description: 'Återföring:' },
        { account_number: '3960', debit_amount: 500, credit_amount: 0, line_description: 'Återföring:' },
      ],
    })
    expect(commit).toHaveBeenCalledOnce()
    expect(commit.mock.calls[0][0]).toMatchObject({
      companyId: 'company-1',
      userId: 'user-1',
      fn: 'commit_monthly_currency_revaluation',
      args: [{ revaluation: { id: 'reval-draft' }, reversal: { id: 'reversal-draft' } }],
    })
  })

  it("records each verifikat's business event on its own date", async () => {
    await executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1')

    expect(eventOf(0)).toMatchObject({
      kind: 'ledger.currency_revaluation',
      occurredOn: '2026-06-30',
      amount: 500,
    })
    expect(eventOf(1)).toMatchObject({
      kind: 'ledger.currency_revaluation',
      occurredOn: '2026-07-01',
      amount: 500,
    })
  })

  it('answers FX_MONTHLY_REVALUATION_EXISTS when another request posted the month end first', async () => {
    commit.mockRejectedValueOnce(new MonthlyCurrencyRevaluationExistsError())

    await expect(executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'))
      .rejects.toMatchObject({ name: 'MonthlyRevaluationError', code: 'FX_MONTHLY_REVALUATION_EXISTS' })
  })

  it('passes any other refusal of the pair on as it came', async () => {
    const refused = new Error('refused')
    commit.mockRejectedValueOnce(refused)

    await expect(executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'))
      .rejects.toBe(refused)
  })

  it('cancels the revaluation draft when its återföring cannot be drafted, and posts nothing', async () => {
    const failure = new Error('insert failed')
    draft.mockReset()
    draft.mockResolvedValueOnce({ id: 'reval-draft' } as never).mockRejectedValueOnce(failure)

    await expect(executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'))
      .rejects.toBe(failure)

    expect(cancelDraftEntry).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'reval-draft')
    expect(commit).not.toHaveBeenCalled()
  })

  it('refuses while the option is off, and a second run for the same month end', async () => {
    enabled = false
    await expect(executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'))
      .rejects.toMatchObject({ code: 'FX_MONTHLY_REVALUATION_NOT_ENABLED' })
    enabled = true
    yearReads = [[june('posted'), juneReversal('posted')]]
    await expect(executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'))
      .rejects.toMatchObject({ code: 'FX_MONTHLY_REVALUATION_EXISTS' })
    // The storno that turned the month back before the återföring was its own verifikat.
    yearReads = [[june('reversed')]]
    await expect(executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'))
      .rejects.toMatchObject({ code: 'FX_MONTHLY_REVALUATION_EXISTS' })
    expect(reverse).not.toHaveBeenCalled()
    expect(draft).not.toHaveBeenCalled()
    expect(commit).not.toHaveBeenCalled()
  })

  it('books a month end again once its pair is stornoed whole', async () => {
    yearReads = [[june('reversed'), juneReversal('reversed')]]

    const result = await executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1')

    expect(result?.entry).toEqual({ id: 'reval-1' })
    expect(reverse).not.toHaveBeenCalled()
    expect(commit).toHaveBeenCalledOnce()
  })

  it.each([
    ['its revaluation', [june('reversed'), juneReversal('posted')], 'june-reversal'],
    ['its återföring', [june('posted'), juneReversal('reversed')], 'june'],
  ])('a month undone by a storno of %s: the other half is stornoed on its own date with the new pair, in one call', async (_half, before, standing) => {
    yearReads = [before]
    reverse.mockResolvedValueOnce({ id: 'repair-draft', reverses_id: standing } as never)

    const result = await executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1')

    // Drafted unposted, on its own date, after the pair: a pair that cannot
    // be drafted stops the run before the storno is.
    expect(reverse).toHaveBeenCalledOnce()
    expect(reverse.mock.calls[0][0]).toMatchObject({
      companyId: 'company-1',
      userId: 'user-1',
      entryId: standing,
      role: 'reversal',
      options: { monthEndPairRepairDraft: true },
    })
    expect(reverse.mock.calls[0][0]).not.toHaveProperty('reversalDate')
    expect(draft.mock.invocationCallOrder[1]).toBeLessThan(reverse.mock.invocationCallOrder[0]!)
    expect(commit.mock.calls[0][0]).toMatchObject({
      fn: 'commit_monthly_currency_revaluation',
      args: [{ revaluation: { id: 'reval-draft' }, reversal: { id: 'reversal-draft' }, repairs: [{ id: 'repair-draft' }] }],
    })
    expect(result?.entry).toEqual({ id: 'reval-1' })
  })

  it('a half stornoed on a later day keeps the month end booked until then: refused, nothing drafted', async () => {
    // June's revaluation stornoed by hand; its återföring stornoed by the
    // year's revaluation on the balansdag.
    yearReads = [[june('reversed'), { ...juneReversal('reversed'), stornoed_on: '2026-12-31' }]]

    await expect(executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'))
      .rejects.toMatchObject({ code: 'FX_MONTHLY_REVALUATION_EXISTS' })
    expect(draft).not.toHaveBeenCalled()
    expect(reverse).not.toHaveBeenCalled()
  })

  it('a pair or storno draft that cannot be made cancels every draft made, and posts nothing', async () => {
    yearReads = [[june('reversed'), juneReversal('posted')]]
    const failure = new Error('storno draft failed')
    reverse.mockRejectedValueOnce(failure)

    await expect(executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'))
      .rejects.toBe(failure)
    expect(vi.mocked(cancelDraftEntry).mock.calls.map((call) => call[3])).toEqual(['reval-draft', 'reversal-draft'])
    expect(commit).not.toHaveBeenCalled()
  })

  it('reads the year again when the pair changed under it, and answers from what it reads then', async () => {
    // The återföring left alone when read; stornoed by hand on its own date
    // before the door read it.
    yearReads = [[june('reversed'), juneReversal('posted')], [june('reversed'), juneReversal('reversed')]]
    reverse.mockResolvedValueOnce({ id: 'repair-draft', reverses_id: 'june-reversal' } as never)
    commit.mockRejectedValueOnce(
      new BookkeepingDatabaseError('commit_monthly_currency_revaluation' as never, 'FX_MONTHLY_REVALUATION_PAIR_CHANGED', 'PT409'),
    )
    draft
      .mockResolvedValueOnce({ id: 'reval-draft-2' } as never)
      .mockResolvedValueOnce({ id: 'reversal-draft-2' } as never)

    const result = await executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1')

    expect(result?.entry).toEqual({ id: 'reval-1' })
    expect(commit).toHaveBeenCalledTimes(2)
    expect(commit.mock.calls[1][0]).toMatchObject({
      args: [{ revaluation: { id: 'reval-draft-2' }, reversal: { id: 'reversal-draft-2' }, repairs: [] }],
    })
  })

  it('a refused run stornoes nothing: a missing rate, or a month end booked by another pair', async () => {
    yearReads = [[june('reversed'), juneReversal('posted')]]
    vi.mocked(previewCurrencyRevaluation).mockResolvedValueOnce({
      ...preview, missingClosingRates: [{ currency: 'EUR', date: '2026-06-30' }],
    } as never)
    await expect(executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'))
      .rejects.toBeInstanceOf(ClosingRateUnavailableError)

    // The shape from before the återföring was its own verifikat books the month end on its own.
    yearReads = [[june('reversed'), juneReversal('posted'), { id: 'june-old', source_id: null, status: 'reversed', entry_date: '2026-06-30' }]]
    await expect(executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'))
      .rejects.toMatchObject({ code: 'FX_MONTHLY_REVALUATION_EXISTS' })

    expect(reverse).not.toHaveBeenCalled()
    expect(draft).not.toHaveBeenCalled()
  })

  it('stornoes the half left alone also when nothing is open to value on the month end', async () => {
    yearReads = [[june('reversed'), juneReversal('posted')]]
    vi.mocked(previewCurrencyRevaluation).mockResolvedValueOnce({ ...preview, items: [], lines: [] } as never)

    expect(await executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1')).toBeNull()
    expect(reverse.mock.calls[0]?.[0]).toMatchObject({ entryId: 'june-reversal' })
    expect(draft).not.toHaveBeenCalled()
  })

  it("leaves another month end's pair to its own run and to the close", async () => {
    yearReads = [[
      { id: 'may', source_id: null, status: 'reversed', entry_date: '2026-05-31' },
      { id: 'may-reversal', source_id: 'may', status: 'posted', entry_date: '2026-06-01' },
    ]]

    await executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1')

    expect(reverse).not.toHaveBeenCalled()
    expect(commit).toHaveBeenCalledOnce()
  })

  it('refuses rather than estimate a missing rate, and books nothing without open items', async () => {
    vi.mocked(previewCurrencyRevaluation).mockResolvedValueOnce({
      ...preview, missingClosingRates: [{ currency: 'EUR', date: '2026-06-30' }],
    } as never)
    await expect(executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'))
      .rejects.toBeInstanceOf(ClosingRateUnavailableError)
    vi.mocked(previewCurrencyRevaluation).mockResolvedValueOnce({ ...preview, items: [], lines: [] } as never)
    expect(await executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1')).toBeNull()
    expect(draft).not.toHaveBeenCalled()
  })
  it('asks every date it writes on before its first write: the half left alone on its own date, the pair on the month end and the day after', async () => {
    yearReads = [[june('reversed'), juneReversal('posted')]]
    await executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1')
    expect(datesAsked()).toEqual(['2026-06-30', '2026-07-01'])
    expect(periodStatus.mock.invocationCallOrder.at(-1)).toBeLessThan(reverse.mock.invocationCallOrder[0]!)

    // Nothing open to value: only the storno of the half left alone is written.
    periodStatus.mockClear()
    yearReads = [[june('posted'), juneReversal('reversed')]]
    vi.mocked(previewCurrencyRevaluation).mockResolvedValueOnce({ ...preview, items: [], lines: [] } as never)
    expect(await executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1')).toBeNull()
    expect(datesAsked()).toEqual(['2026-06-30'])

    // Nothing to write at all: nothing asked.
    periodStatus.mockClear()
    yearReads = [[]]
    vi.mocked(previewCurrencyRevaluation).mockResolvedValueOnce({ ...preview, items: [], lines: [] } as never)
    expect(await executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1')).toBeNull()
    expect(datesAsked()).toEqual([])
  })

  it('a refused run posts nothing: a date it writes on behind the lock date, or in a closed year', async () => {
    // The revaluation stornoed by hand before the books were locked through the month end.
    yearReads = [[june('reversed'), juneReversal('posted')]]
    periodStatus.mockImplementation(async (_sb, _company, date) =>
      date <= '2026-06-30'
        ? { period_id: 'period-1', status: 'locked', lock_date: '2026-06-30' }
        : { period_id: 'period-1', status: 'open', lock_date: null },
    )
    const locked = await executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1').catch(
      (error: unknown) => error,
    )
    expect(locked).toBeInstanceOf(TargetPeriodLockedError)
    expect(locked).toMatchObject({ date: '2026-06-30', lockDate: '2026-06-30' })

    periodStatus.mockResolvedValue({ period_id: 'period-1', status: 'closed', lock_date: null })
    await expect(executeMonthlyCurrencyRevaluation(supabase(), 'company-1', 'period-1', '2026-06-30', 'user-1'))
      .rejects.toBeInstanceOf(TargetPeriodClosedError)

    // The återföring left alone, on its open date, is not stornoed first.
    expect(reverse).not.toHaveBeenCalled()
    expect(draft).not.toHaveBeenCalled()
    expect(commit).not.toHaveBeenCalled()
  })
})
