/**
 * gnubok_run_year_end: the staged preview names the closing account the
 * year-end service will actually post to (resultClosingAccounts(form)), so
 * the approval card never promises 2099 to a form that closes elsewhere.
 * The description stays account-agnostic for the same reason.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { ResultAppropriationPreview } from '@/types'

// The omföring disclosure comes from previewYearEndClosing (covered in
// lib/core/bookkeeping tests); here only what the approval card makes of it.
vi.mock('@/lib/core/bookkeeping/year-end-service', () => ({
  validateYearEndReadiness: vi.fn(),
  previewYearEndClosing: vi.fn(),
}))

// Default: no next year yet, without a read (the queue below hands rows out in
// call order). The closed-or-locked tests give one.
vi.mock('@/lib/core/bookkeeping/period-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/bookkeeping/period-service')>()),
  findNextPeriod: vi.fn(),
}))

// Default: no currency revaluation in the year, without a read.
vi.mock('@/lib/bookkeeping/currency-revaluation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/currency-revaluation')>()),
  readYearRevaluations: vi.fn(),
}))

// Default: no underlag on their way from a previous program, without a read.
const { readUnderlagFetch } = vi.hoisted(() => ({ readUnderlagFetch: vi.fn() }))
vi.mock('@/lib/providers/underlag-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/providers/underlag-fetch')>()),
  readUnderlagFetch,
}))

import { tools } from '../server'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { previewYearEndClosing } from '@/lib/core/bookkeeping/year-end-service'
import { findNextPeriod } from '@/lib/core/bookkeeping/period-service'
import { readYearRevaluations } from '@/lib/bookkeeping/currency-revaluation'

const runYearEnd = tools.find((t) => t.name === 'gnubok_run_year_end')!

const PERIOD = {
  id: 'fp-1',
  name: 'Räkenskapsår 2026',
  period_start: '2026-01-01',
  period_end: '2026-12-31',
  is_closed: false,
  locked_at: null,
}

type Staged = { staged: boolean; preview: Record<string, unknown> }

async function stageFor(entityType: string): Promise<Staged> {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: PERIOD }) // fiscal_periods
  enqueue({ data: { bookkeeping_locked_through: null } }) // company_settings (the lock on the year's last day)
  enqueue({ data: PERIOD }) // fiscal_periods (the period covering it)
  enqueue({ data: { entity_type: entityType } }) // companies (resolveCompanyEntityType)
  enqueue({ data: { id: 'op-1' } }) // pending_operations insert
  return (await runYearEnd.execute(
    { fiscal_period_id: 'fp-1' },
    'company-1',
    'user-1',
    supabase as never,
    { type: 'api_key' },
  )) as Staged
}

function omforing(overrides: Partial<ResultAppropriationPreview> = {}): ResultAppropriationPreview {
  return {
    from_account: '2099',
    to_account: '2098',
    amount: 150000,
    direction: 'profit',
    entry_date: '2027-01-01',
    skipped_reason: null,
    disposed_by: [],
    mismatch: null,
    ...overrides,
  }
}

// Default: a year with a result to close. The tests of a year without one override.
const SALES = { account_number: '3001', account_name: 'Försäljning', amount: 150000 }
const CLOSING = [
  { account_number: '8999', debit_amount: 150000, credit_amount: 0 },
  { account_number: '2099', debit_amount: 0, credit_amount: 150000 },
]

function previewWith(resultAppropriation: ResultAppropriationPreview | null, overrides: Record<string, unknown> = {}) {
  vi.mocked(previewYearEndClosing).mockResolvedValue({
    closingLines: CLOSING,
    resultAccountSummary: [SALES],
    currencyRevaluation: null,
    resultAppropriation,
    ...overrides,
  } as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(findNextPeriod).mockResolvedValue(null)
  vi.mocked(readYearRevaluations).mockResolvedValue([])
  readUnderlagFetch.mockResolvedValue(null)
  previewWith(null)
})

describe('gnubok_run_year_end: form-aware preview', () => {
  it('keeps the description free of a specific account', () => {
    expect(runYearEnd.description).not.toContain('2099')
    expect(runYearEnd.description).toMatch(/result account/)
  })

  it('names 2069 Årets resultat for an ideell förening', async () => {
    const result = await stageFor('ideell_forening')
    expect(result.staged).toBe(true)
    expect(result.preview.closing_account).toBe('2069')
    expect(result.preview.closing_account_name).toBe('Årets resultat')
    expect(String(result.preview.will)).toMatch(/on 8999 against 2069 Årets resultat/)
    expect(String(result.preview.will)).not.toContain('2099')
  })

  it('still names 2099 for an aktiebolag', async () => {
    const result = await stageFor('aktiebolag')
    expect(result.preview.closing_account).toBe('2099')
    expect(String(result.preview.will)).toMatch(/on 8999 against 2099/)
  })

  it('refuses to stage when the company form is unknown instead of defaulting it', async () => {
    await expect(stageFor('handelsbolag')).rejects.toThrow(/Unknown company entity_type/)
  })
})

// The closing entry is dated the year's last day: a company lock date on or
// after it (where the automatic lock puts it) refused the close at approval.
describe('gnubok_run_year_end: the company lock date over the year\'s last day', () => {
  async function stageWithLockDate(lockedThrough: string) {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: PERIOD }) // fiscal_periods
    enqueue({ data: { bookkeeping_locked_through: lockedThrough } }) // company_settings
    enqueue({ data: PERIOD }) // fiscal_periods (the period covering the date)
    enqueue({ data: { entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { id: 'op-1' } }) // pending_operations insert
    const staging = runYearEnd.execute({ fiscal_period_id: 'fp-1' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
    return { staging, staged: () => findCalls('pending_operations', 'insert') }
  }

  it('refuses to stage, naming the lock date and the tool that moves it', async () => {
    const { staging, staged } = await stageWithLockDate('2026-12-31')

    const refusal = await staging.then(
      () => null,
      (err: unknown) => err,
    )
    expect(refusal).toMatchObject({ code: 'YEAR_END_COMPANY_LOCK_DATE' })
    expect((refusal as Error).message).toMatch(/company lock date \(2026-12-31\).*gnubok_update_bookkeeping_lock.*auto_lock_period_days/)
    // What the agent and the user read: the English text as thrown, the
    // registry's Swedish sentence beside it, and the tool that moves the date.
    const structured = getStructuredError(refusal)
    expect(structured.code).toBe('YEAR_END_COMPANY_LOCK_DATE')
    expect(structured.message_sv).toBe(getErrorEntry('YEAR_END_COMPANY_LOCK_DATE')!.message_sv)
    expect(structured.message_en).toBe((refusal as Error).message)
    expect(structured.remediation?.tool).toBe('gnubok_update_bookkeeping_lock')
    expect(staged()).toHaveLength(0)
  })

  it('stages when the lock date is the day before', async () => {
    const { staging, staged } = await stageWithLockDate('2026-12-30')

    expect(((await staging) as Staged).staged).toBe(true)
    expect(staged()).toHaveLength(1)
  })
})

// The close books the year's revaluation itself and refuses beside another one:
// the card was staged, showed it twice, and was refused once approved.
describe('gnubok_run_year_end: a currency revaluation booked alone in the year', () => {
  const row = (overrides: object) => ({
    id: 'fx-1', source_id: null, status: 'posted', entry_date: '2026-12-31', voucher_series: 'A', voucher_number: 3, ...overrides,
  })
  /** The year before's, turned back on this year's first day. */
  const TURNS_BACK_2025 = row({ id: 'fx-0', source_id: 'fx-2025', entry_date: '2026-01-01', voucher_number: 1 })

  const run = (supabase: unknown) =>
    runYearEnd.execute({ fiscal_period_id: 'fp-1' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })

  it('refuses to stage, naming the verifikat and the tool that takes it back', async () => {
    vi.mocked(readYearRevaluations).mockResolvedValue([TURNS_BACK_2025, row({})])
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: PERIOD }) // fiscal_periods
    enqueue({ data: { bookkeeping_locked_through: null } }) // company_settings
    enqueue({ data: PERIOD }) // fiscal_periods (the period covering the date)
    enqueue({ data: [] }) // journal_entries (a closing entry posted in the year)

    const refusal = await Promise.resolve(run(supabase)).then(() => null, (err: unknown) => err)

    expect(readYearRevaluations).toHaveBeenCalledWith(supabase, 'company-1', 'fp-1')
    expect(getStructuredError(refusal)).toMatchObject({
      code: 'CURRENCY_REVALUATION_ALREADY_EXISTS',
      message_sv: expect.stringMatching(/redan bokförd \(verifikat A3, 2026-12-31\).*Återför verifikat A3 med storno/),
      message_en: expect.stringMatching(/already posted \(verifikat A3, 2026-12-31\).*Reverse verifikat A3/),
      remediation: { tool: 'gnubok_reverse_journal_entry' },
    })
    expect(findCalls('pending_operations', 'insert')).toHaveLength(0)
  })

  it('refuses with the closing entry first when a close stopped halfway', async () => {
    vi.mocked(readYearRevaluations).mockResolvedValue([row({})])
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD }) // fiscal_periods
    enqueue({ data: { bookkeeping_locked_through: null } }) // company_settings
    enqueue({ data: PERIOD }) // fiscal_periods (the period covering the date)
    enqueue({ data: [{ id: 'closing-1', voucher_series: 'I', voucher_number: 1 }] }) // journal_entries

    const refusal = await Promise.resolve(run(supabase)).then(() => null, (err: unknown) => err)

    expect(getStructuredError(refusal)).toMatchObject({
      code: 'CURRENCY_REVALUATION_ALREADY_EXISTS',
      message_sv: expect.stringMatching(/stannat halvvägs.*återför du först verifikat I1 med storno, sedan verifikat A3/),
      message_en: expect.stringMatching(/stopped halfway.*reverse verifikat I1 first, then verifikat A3/),
    })
  })

  it.each([
    ["only holds what turns the year before back", PERIOD, [TURNS_BACK_2025], 1],
    ["has its closing entry, whose revaluation is the close's own: the approval says so", { ...PERIOD, closing_entry_id: 'closing-1' }, [row({})], 0],
  ])('stages a year that %s', async (_why, period, revaluations, reads) => {
    vi.mocked(readYearRevaluations).mockResolvedValue(revaluations)
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: period }) // fiscal_periods
    enqueue({ data: { bookkeeping_locked_through: null } }) // company_settings
    enqueue({ data: PERIOD }) // fiscal_periods (the period covering the date)
    enqueue({ data: { entity_type: 'aktiebolag' } }) // companies
    enqueue({ data: { id: 'op-1' } }) // pending_operations insert

    expect(((await run(supabase)) as Staged).staged).toBe(true)
    expect(readYearRevaluations).toHaveBeenCalledTimes(reads)
  })
})

// The close books the next year's opening balances after it has locked and
// closed this year; a closed or locked next year refused them at approval.
describe('gnubok_run_year_end: a next year that cannot take its opening balances', () => {
  const NEXT = { id: 'fp-2', name: 'Räkenskapsår 2027', period_start: '2027-01-01', period_end: '2027-12-31', is_closed: false, locked_at: null }

  async function stageWithNext(next: Record<string, unknown>, opts: { hasIb?: boolean; entityType?: string } = {}) {
    vi.mocked(findNextPeriod).mockResolvedValue({ ...NEXT, ...next } as never)
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: PERIOD }) // fiscal_periods
    enqueue({ data: { bookkeeping_locked_through: null } }) // company_settings
    enqueue({ data: PERIOD }) // fiscal_periods (the period covering the date)
    if (next.is_closed || next.locked_at || next.import_hold) {
      // findExistingOpeningBalance: the pointer, then a posted IB without one.
      enqueue({ data: { opening_balances_set: opts.hasIb ?? false, opening_balance_entry_id: opts.hasIb ? 'ib-1' : null, opening_balance_entry: null } })
      if (!opts.hasIb) enqueue({ data: null })
    }
    enqueue({ data: { entity_type: opts.entityType ?? 'aktiebolag' } }) // companies
    enqueue({ data: { id: 'op-1' } }) // pending_operations insert
    const outcome = await runYearEnd
      .execute({ fiscal_period_id: 'fp-1' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then((value) => ({ staged: value as Staged, refusal: null }), (err: unknown) => ({ staged: null, refusal: err }))
    return { ...outcome, inserts: findCalls('pending_operations', 'insert') }
  }

  it.each([
    ['locked', { locked_at: '2028-02-01T00:00:00Z' }, /är låst.*Lås upp det året/, /is locked.*Unlock that year/],
    ['closed', { locked_at: '2028-02-01T00:00:00Z', is_closed: true }, /är stängt.*Öppna det året igen/, /is closed.*Reopen that year/],
  ])('refuses to stage when it is %s, naming the year and the way out', async (_state, next, sv, en) => {
    const { refusal, inserts } = await stageWithNext(next)

    const structured = getStructuredError(refusal)
    expect(structured.code).toBe('YEAR_END_NEXT_YEAR_LOCKED')
    expect(structured.message_sv).toMatch(sv)
    expect(structured.message_sv).toContain('2027-01-01 till 2027-12-31')
    expect(structured.message_en).toMatch(en)
    expect(structured.remediation?.description).toMatch(/gnubok_close_fiscal_period_external/)
    expect(structured.retryable).toBe(false)
    expect(inserts).toHaveLength(0)
  })

  it('refuses to stage while an SIE import holds it, with the import\'s own code and tool', async () => {
    const { refusal, inserts } = await stageWithNext({ import_hold: 'imp-1' })

    const structured = getStructuredError(refusal)
    expect(structured.code).toBe('PERIOD_HAS_UNFINISHED_SIE_IMPORT')
    expect(structured.message_sv).toMatch(/SIE-import för nästa räkenskapsår \(2027-01-01 till 2027-12-31\) är inte klar/)
    expect(structured.message_en).toMatch(/is not finished.*resume or undo it/)
    expect(structured.remediation?.tool).toBe('gnubok_sie_import_status')
    expect(inserts).toHaveLength(0)
  })

  it('refuses an enskild firma too: its close books opening balances as well', async () => {
    const { refusal } = await stageWithNext({ locked_at: '2028-02-01T00:00:00Z' }, { entityType: 'enskild_firma' })
    expect(getStructuredError(refusal).code).toBe('YEAR_END_NEXT_YEAR_LOCKED')
  })

  it('stages when the next year is open', async () => {
    const { staged, inserts } = await stageWithNext({})
    expect(staged?.staged).toBe(true)
    expect(inserts).toHaveLength(1)
  })

  it('leaves a locked year that already has its opening balances to readiness: opening it would not help', async () => {
    const { refusal } = await stageWithNext({ locked_at: '2028-02-01T00:00:00Z' }, { hasIb: true })
    expect(refusal).toBeNull()
  })
})

// The close locks the year, and a locked year takes no underlag: readiness
// refuses it at approval, so it is refused before it is staged.
describe('gnubok_run_year_end: underlag still being fetched from the previous program', () => {
  it('refuses to stage, naming how far the fetch has come and where to follow it', async () => {
    readUnderlagFetch.mockResolvedValue({ state: 'expected', provider: 'bokio', providerName: 'Bokio', scanned: 0, total: 0 })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: PERIOD }) // fiscal_periods
    enqueue({ data: { bookkeeping_locked_through: null } }) // company_settings
    enqueue({ data: PERIOD }) // fiscal_periods (the period covering the date)
    enqueue({ data: null, count: 3 }) // verifikat from the previous program

    const refusal = await runYearEnd
      .execute({ fiscal_period_id: 'fp-1' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err)

    const structured = getStructuredError(refusal)
    expect(structured.code).toBe('PERIOD_UNDERLAG_FETCH_UNFINISHED')
    expect(structured.message_sv).toContain('Räkenskapsår 2026 kan inte stängas med bokslut än. Underlagen från Bokio hämtas strax')
    expect(structured.remediation).toMatchObject({ tool: 'gnubok_connect_migration', args: { provider: 'bokio' } })
    expect(findCalls('pending_operations', 'insert')).toHaveLength(0)
  })
})

// Feedback seq 707985: approving run_year_end also booked an omföring in the
// next period that the card never mentioned. The card now discloses it.
describe('gnubok_run_year_end: discloses the omföring into the next period', () => {
  it('names the omföring, its accounts, amount and date for an aktiebolag', async () => {
    previewWith(omforing())

    const result = await stageFor('aktiebolag')

    expect(result.preview.result_appropriation).toEqual(omforing())
    expect(String(result.preview.will)).toMatch(
      /then book the omföring 2099 → 2098 of about 150000 on 2027-01-01/,
    )
    expect(previewYearEndClosing).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'fp-1', { resultAppropriation: true })
  })

  it('names 2069 -> 2068 for an ideell förening, never 2099', async () => {
    previewWith(omforing({ from_account: '2069', to_account: '2068', amount: 35059.47 }))

    const result = await stageFor('ideell_forening')

    expect(result.preview.result_appropriation).toMatchObject({ from_account: '2069', to_account: '2068' })
    expect(String(result.preview.will)).toMatch(/omföring 2069 → 2068 of about 35059.47/)
    expect(String(result.preview.will)).not.toContain('2099')
  })

  it('says no omföring will be booked when the next period already disposes the result', async () => {
    previewWith(
      omforing({
        from_account: '2069',
        to_account: '2068',
        amount: 0,
        skipped_reason: 'already_disposed',
        disposed_by: ['A1172'],
      }),
    )

    const result = await stageFor('ideell_forening')

    expect(result.preview.result_appropriation).toMatchObject({
      skipped_reason: 'already_disposed',
      disposed_by: ['A1172'],
    })
    expect(String(result.preview.will)).toMatch(/no omföring 2069 → 2068: already disposed by A1172/)
    expect(String(result.preview.will)).not.toMatch(/then book the omföring/)
  })

  it('refuses to stage a close whose omföring the next year\'s account will not hold', async () => {
    previewWith(omforing({ amount: 1000, mismatch: { on_account: 600, booked_directly: 400 } }))
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: PERIOD }) // fiscal_periods
    enqueue({ data: { bookkeeping_locked_through: null } }) // company_settings
    enqueue({ data: PERIOD }) // fiscal_periods (the period covering the date)
    enqueue({ data: { entity_type: 'aktiebolag' } }) // companies

    const refusal = await runYearEnd
      .execute({ fiscal_period_id: 'fp-1' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err)

    // Both languages name the amounts, and the hint names the tool that corrects the booking.
    const structured = getStructuredError(refusal)
    expect(structured.code).toBe('YEAR_END_NEXT_YEAR_RESULT_MOVED')
    expect(structured.message_sv).toMatch(/flyttar 1\s000\skr .* visar då 600\skr.*mot 2098 i stället för 2099/)
    expect(structured.message_en).toMatch(/moves 1000 SEK .* show 600 SEK.*against 2098 instead of 2099/)
    expect(structured.remediation?.tool).toBe('gnubok_correct_entry')
    expect(structured.retryable).toBe(false)
    expect(findCalls('pending_operations', 'insert')).toHaveLength(0)
  })

  it('adds nothing, and does not estimate one, for a form without an omföring (enskild firma)', async () => {
    const result = await stageFor('enskild_firma')

    expect(result.preview.result_appropriation).toBeNull()
    expect(String(result.preview.will)).not.toMatch(/omföring/)
    expect(previewYearEndClosing).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'fp-1', { resultAppropriation: false })
  })
})

// A year closed in the previous program often comes with that program's own
// closing verifikat: the result is in equity already, and approving the close
// could only fail.
describe('gnubok_run_year_end: a year with nothing to close', () => {
  async function stage(entityType: string) {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: PERIOD }) // fiscal_periods
    enqueue({ data: { bookkeeping_locked_through: null } }) // company_settings
    enqueue({ data: PERIOD }) // fiscal_periods (the period covering the date)
    enqueue({ data: { entity_type: entityType } }) // companies
    enqueue({ data: { id: 'op-1' } }) // pending_operations insert
    const refusal = await runYearEnd
      .execute({ fiscal_period_id: 'fp-1' }, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
      .then(() => null, (err: unknown) => err)
    return { refusal, inserts: findCalls('pending_operations', 'insert') }
  }

  it.each(['aktiebolag', 'enskild_firma'])('refuses to stage a result that is in equity already, naming both ways out (%s)', async (entityType) => {
    previewWith(null, { closingLines: [] })
    const { refusal, inserts } = await stage(entityType)

    const structured = getStructuredError(refusal)
    expect(structured.code).toBe('YEAR_END_RESULT_ZERO')
    expect(structured.message_sv).toMatch(/klarmarkera året på sidan Bokslut/)
    expect(structured.remediation?.description).toMatch(/gnubok_close_fiscal_period_external/)
    expect(inserts).toHaveLength(0)
  })

  it('refuses to stage a year without anything on a result account', async () => {
    previewWith(null, { closingLines: [], resultAccountSummary: [] })
    const { refusal, inserts } = await stage('aktiebolag')

    expect(getStructuredError(refusal).code).toBe('YEAR_END_NO_ACTIVITY')
    expect(inserts).toHaveLength(0)
  })

  it('refuses to stage a year whose class 9 is not zero, with the accounts and the tool that books it', async () => {
    const uncarriedBalance = 'Konto 9110 Internhyra (250,00 kr) ligger utanför klass 1-8 och är inte noll.'
    previewWith(null, { uncarriedBalance })
    const { refusal, inserts } = await stage('aktiebolag')

    const structured = getStructuredError(refusal)
    expect(structured.code).toBe('YEAR_END_CLASS_9_NOT_ZERO')
    expect(structured.message_sv).toBe(uncarriedBalance)
    expect(structured.remediation?.tool).toBe('gnubok_create_voucher')
    expect(inserts).toHaveLength(0)
  })

  it('stages it while a currency revaluation is due: the close books that first', async () => {
    previewWith(null, { closingLines: [], currencyRevaluation: { netEffect: 120 } })
    const { refusal, inserts } = await stage('aktiebolag')

    expect(refusal).toBeNull()
    expect(inserts).toHaveLength(1)
  })
})
