/**
 * A momsredovisning dated in a räkenskapsår nobody may have opened yet: the
 * year's last VAT period when the lock date covers its last day, so that the
 * proposal dates it the first day after the lock (firstBookableSettlementDate),
 * and a VAT period that ends in the year after a broken räkenskapsår. A
 * person's booking opens that year, as their other bookings do. The date and
 * the year are the ones a company with the year already open gets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import type { CommitActor } from '@/lib/bookkeeping/actor-context'
import { BY_THE_PERSON, OPENED, opened, PERSON, unopenedBooks } from '@/lib/bookkeeping/__tests__/unopened-year'
import type { VatSettlementProposal } from '@/lib/reports/vat-settlement'
import type { VatPeriodInput } from '@/lib/reports/filing-report-service'

vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  createJournalEntry: vi.fn(),
}))
vi.mock('@/lib/reports/vat-settlement', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/vat-settlement')>()),
  buildVatSettlementProposal: vi.fn(),
}))

const { createJournalEntry } = await import('@/lib/bookkeeping/engine')
const { buildVatSettlementProposal, firstBookableSettlementDate } = await import('@/lib/reports/vat-settlement')
const { bookVatSettlement } = await import('../vat-settlement-booking')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never
const YEAR_2027 = { id: 'fy-2027-own', company_id: COMPANY, period_start: '2027-01-01', period_end: '2027-12-31', is_closed: false, locked_at: null }

const DECEMBER: VatPeriodInput = { period_type: 'monthly', year: 2026, period: 12 }
const Q4: VatPeriodInput = { period_type: 'quarterly', year: 2026, period: 4 }
const WHOLE_YEAR: VatPeriodInput = { period_type: 'yearly', year: 2026, period: 1 }

/** The books, and the proposal on the date the builder's own rule gives in them. */
function books(
  lockedThrough: string | null,
  { open2027, latest, periodEnd = '2026-12-31' }: { open2027?: boolean; latest?: [start: string, end: string]; periodEnd?: string } = {},
) {
  const db = unopenedBooks(COMPANY, { company_settings: [{ company_id: COMPANY, bookkeeping_locked_through: lockedThrough }] })
  if (open2027) db.tables.fiscal_periods.push(YEAR_2027)
  if (latest) Object.assign(db.tables.fiscal_periods[0]!, { period_start: latest[0], period_end: latest[1] })
  vi.mocked(buildVatSettlementProposal).mockImplementation(async (_sb, _company, type, year, period): Promise<VatSettlementProposal> => ({
    period: { type, year, period, start: '2026-10-01', end: periodEnd },
    period_label: 'Kvartal 4 2026',
    ...firstBookableSettlementDate(periodEnd, lockedThrough, db.years() as never),
    description: 'Momsredovisning Kvartal 4 2026',
    lines: [
      { account_number: '2611', debit_amount: 2500, credit_amount: 0 },
      { account_number: '2641', debit_amount: 0, credit_amount: 500 },
      { account_number: '2650', debit_amount: 0, credit_amount: 2000, line_description: 'Moms att betala' },
    ],
    filed_net: 2000,
    rounding_amount: 0,
    is_empty: false,
    partly_settled: false,
    existing_entries: [],
  }))
  const settle = (input: VatPeriodInput, dryRun = false, actor: CommitActor = PERSON) =>
    runWithActor(actor, () => bookVatSettlement({ supabase: db.supabase, companyId: COMPANY, userId: 'user-1', log }, input, { dryRun }))
  return { ...db, settle }
}

/** What the engine was handed: the year and the day of the verifikat. */
const posted = () => vi.mocked(createJournalEntry).mock.calls.map(([, , , input]) => [input.fiscal_period_id, input.entry_date])

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-12T10:00:00Z') })
  vi.mocked(createJournalEntry).mockImplementation(async (_sb, _company, _user, input) => ({
    id: 'je-1',
    voucher_series: 'A',
    voucher_number: 1,
    entry_date: input.entry_date,
  }) as never)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the momsredovisning of a period whose last day is locked, before anyone has opened the next year', () => {
  it.each([
    ['December', DECEMBER],
    ['the fourth quarter', Q4],
    ['the whole year', WHOLE_YEAR],
  ])('%s: the booking opens the year and is dated its first day', async (_name, input) => {
    const { settle, years } = books('2026-12-31')

    expect(await settle(input)).toMatchObject({ ok: true, data: { journal_entry_id: 'je-1', entry_date: '2027-01-01' } })

    expect(opened(years())).toEqual(BY_THE_PERSON)
    expect(posted()).toEqual([['fy-2027', '2027-01-01']])
  })

  it('the dry run names the year and writes nothing', async () => {
    const { settle, years, writes } = books('2026-12-31')

    expect(await settle(Q4, true)).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { journal_entry: { entry_date: '2027-01-01', opens_fiscal_year: OPENED } },
    })

    expect(opened(years())).toEqual([])
    expect(writes).toEqual([])
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('a company whose 2027 is open gets the same date in the year it has', async () => {
    const { settle, writes } = books('2026-12-31', { open2027: true })

    const dry = await settle(Q4, true)
    expect(dry).toMatchObject({ preview: { journal_entry: { fiscal_period_id: 'fy-2027-own', entry_date: '2027-01-01' } } })
    expect(JSON.stringify(dry)).not.toContain('opens_fiscal_year')
    expect(await settle(Q4)).toMatchObject({ ok: true })

    expect(posted()).toEqual([['fy-2027-own', '2027-01-01']])
    expect(writes).toEqual([])
  })

  it('a VAT period that ends after a broken year is settled on its own last day, in the year the booking opens', async () => {
    vi.setSystemTime(new Date('2026-10-12T10:00:00Z'))
    const { settle, years } = books(null, { latest: ['2025-09-01', '2026-08-31'], periodEnd: '2026-09-30' })

    expect(await settle({ period_type: 'quarterly', year: 2026, period: 3 })).toMatchObject({ ok: true, data: { entry_date: '2026-09-30' } })

    expect(opened(years())).toEqual([{ start: '2026-09-01', end: '2027-08-31', opened_by: 'user-1' }])
  })

  it('an unlocked period is settled on its last day, in the year that holds it', async () => {
    const { settle, writes } = books(null)

    expect(await settle(Q4)).toMatchObject({ ok: true })

    expect(posted()).toEqual([['fy-2026', '2026-12-31']])
    expect(writes).toEqual([])
  })

  it.each<[string, string, CommitActor]>([
    ['nobody who keeps the books asks', '2026-12-31', { type: 'system' }],
    ['the day after the lock is a whole year further on', '2027-12-31', PERSON],
  ])('is refused as before when %s', async (_case, lockedThrough, actor) => {
    const { settle, writes } = books(lockedThrough)

    for (const dryRun of [true, false]) {
      expect(await settle(Q4, dryRun, actor)).toMatchObject({ ok: false, code: 'VAT_SETTLEMENT_NO_FISCAL_PERIOD' })
    }

    expect(writes).toEqual([])
    expect(createJournalEntry).not.toHaveBeenCalled()
  })
})
