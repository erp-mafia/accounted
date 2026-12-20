/**
 * The dividend register's services with the engine boundary mocked: the
 * posting port records what each capital verifikat hands the engine (lines,
 * date, source type), and refuses like the engine does for a locked period.
 * The aktiebok and the fritt eget kapital check are mocked to fixed answers.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPagedMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

vi.mock('@/lib/posting/port', () => ({ postingPort: { draftJournalEntry: vi.fn(), commitJournalEntry: vi.fn(), reverseJournalEntry: vi.fn() } }))
vi.mock('@/lib/bookkeeping/engine', () => ({ findFiscalPeriod: vi.fn() }))
vi.mock('@/lib/reports/trial-balance', () => ({ generateTrialBalance: vi.fn() }))
vi.mock('@/lib/bookkeeping/entry-lines', () => ({ fetchEntryLines: vi.fn() }))
vi.mock('@/lib/bolaget/share-register', () => ({ loadShareRegisterData: vi.fn() }))
vi.mock('@/lib/bolaget/people', async (importOriginal) => ({
  loadRegisterParties: vi.fn(),
  ensureRegisterParty: vi.fn(),
  loadFullPersonnummer: vi.fn(),
  checkPartyRef: vi.fn(),
  loadRegisterPeople: vi.fn(async () => []),
  // The real name rule, so the dry run's duplicate check is the commit's.
  matchRegisterPerson: (await importOriginal<typeof import('@/lib/bolaget/people')>()).matchRegisterPerson,
  PartyRefError: class PartyRefError extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message)
    }
  },
}))
vi.mock('../free-equity', () => ({ checkFreeEquity: vi.fn() }))
vi.mock('../deadlines', () => ({
  syncKu31Deadline: vi.fn(),
  upsertCapitalDeadline: vi.fn(),
  completeCapitalDeadlines: vi.fn(),
  settleKu31Deadline: vi.fn(),
  ku31DeadlineKey: (year: number) => `bolaget:ku31:${year}`,
}))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => '2026-10-29',
}))

const { postingPort } = await import('@/lib/posting/port')
const { findFiscalPeriod } = await import('@/lib/bookkeeping/engine')
const { generateTrialBalance } = await import('@/lib/reports/trial-balance')
const { fetchEntryLines } = await import('@/lib/bookkeeping/entry-lines')
const { loadShareRegisterData } = await import('@/lib/bolaget/share-register')
const { loadRegisterParties, loadRegisterPeople, ensureRegisterParty } = await import('@/lib/bolaget/people')
const { checkFreeEquity } = await import('../free-equity')
const { syncKu31Deadline, upsertCapitalDeadline, completeCapitalDeadlines, settleKu31Deadline } = await import('../deadlines')
const { createDividend, bookDividend, payDividend, cancelDividend, recordLedgerDividend, recordLedgerPayout, loadDistributions, payoutsNotCountedAsReceived, ledgerDividendPayouts, listPayoutsAwaitingRecipients, dividendsOfOtherYears } = await import('../dividends')
const { linesBalance } = await import('../postings')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const DIVIDEND = '00000000-0000-4000-8000-0000000d0001'
const ANNA = '00000000-0000-4000-8000-0000000b0001'
const BO = '00000000-0000-4000-8000-0000000b0002'
const BOLAG = '00000000-0000-4000-8000-0000000b0003'
const CLASS_A = '00000000-0000-4000-8000-0000000ca001'

const JOHN = '00000000-0000-4000-8000-0000000b0009'
const parties = new Map([
  [ANNA, { party_id: ANNA, name: 'Anna Ek', kind: 'person', org_number: null, personnummer_masked: 'XXXXXXXX-1234', foreign_id_masked: null, birth_date: null, address: null, email: null }],
  [BO, { party_id: BO, name: 'Bo Ek', kind: 'person', org_number: null, personnummer_masked: null, foreign_id_masked: null, birth_date: null, address: null, email: null }],
  [BOLAG, { party_id: BOLAG, name: 'Holding AB', kind: 'company', org_number: '5560000000', personnummer_masked: null, foreign_id_masked: null, birth_date: null, address: null, email: null }],
  // Resident in Norway: a foreign id, no Swedish personnummer.
  [JOHN, { party_id: JOHN, name: 'John Hansen', kind: 'person', org_number: null, personnummer_masked: null, foreign_id_masked: 'XXXXXXX4567', birth_date: '1980-01-01', address: { line1: 'Storgata 1', line2: null, postal_code: '0155', city: 'Oslo', country: 'NO' }, email: null }],
])

function register(holders: Array<[string, number]>, events: unknown[] = []) {
  return {
    as_of: '2026-05-01',
    is_avstamningsbolag: false,
    setup_completed_at: null,
    classes: [{ id: CLASS_A, code: 'A', votes_per_share: 1 }],
    events,
    replay: { ranges: [], annotations: [], totalShares: holders.reduce((n, [, s]) => n + s, 0) },
    summary: {
      total_shares: holders.reduce((n, [, s]) => n + s, 0),
      total_votes: holders.reduce((n, [, s]) => n + s, 0),
      classes: [],
      holders: holders.map(([party_id, shares]) => ({ party_id, shares, votes: shares, capital_pct: 0, votes_pct: 0, by_class: [{ share_class_id: CLASS_A, code: 'A', shares }], ranges: [] })),
    },
    parties,
    reconciliation: { status: 'match' },
  }
}

const EQUITY_OK = {
  basis: 'balance_sheet',
  fiscal_period_id: 'fp-2025',
  balance_date: '2025-12-31',
  adopted_on: '2026-05-01',
  free_equity: 500_000,
  later_transfers: 0,
  available: 500_000,
  amount: 100_000,
  exceeds: false,
}

function decidedRow(over: Record<string, unknown> = {}) {
  return {
    id: DIVIDEND,
    company_id: COMPANY,
    decided_on: '2026-05-01',
    decided_by: 'arsstamma',
    decision_id: null,
    document_id: null,
    origin: 'register',
    share_class_ids: null,
    amount_per_share: 100,
    total_amount: '100000.00',
    record_date: '2026-05-01',
    record_date_basis: 'decision_date',
    payment_date: '2026-05-15',
    source_account: null,
    prudence_confirmed: true,
    equity_check: {},
    status: 'decided',
    decision_entry_id: null,
    payout_entry_id: null,
    paid_on: null,
    note: null,
    created_at: '2026-05-01T10:00:00Z',
    updated_at: '2026-05-01T10:00:00Z',
    ...over,
  }
}

/** The dividends table: `row` for a load, `others` for the reads of the verifikat dividends already name, the claim for an update. */
function dividendsTable(row: unknown, others: unknown[] = [], claim: unknown = [{ id: DIVIDEND }]) {
  return (chain: Array<{ method: string }>) =>
    chain.some((c) => c.method === 'update')
      ? { data: claim }
      : chain.some((c) => c.method === 'or')
        ? { data: others }
        : // The register as loadDividends reads it (the payout step matches its payouts against it).
          chain.some((c) => c.method === 'order')
          ? { data: [row] }
          : { data: row }
}

let mock: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext
/** The 2898 payouts of 2026 that no dividend names and nothing undoes. */
const unlinkedIn2026 = async (supabase = ctx.supabase) => (await ledgerDividendPayouts(supabase, COMPANY, '2026-01-01', '2026-12-31')).unlinked

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(syncKu31Deadline).mockResolvedValue(true)
  mock = createTableMockSupabase({
    dividends: { data: { id: DIVIDEND } },
    dividend_distributions: { data: null },
  })
  ctx = {
    supabase: mock.supabase as never,
    companyId: COMPANY,
    userId: USER,
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
  }
  vi.mocked(loadShareRegisterData).mockResolvedValue(register([[ANNA, 600], [BO, 400]]) as never)
  vi.mocked(loadRegisterParties).mockResolvedValue(parties as never)
  vi.mocked(checkFreeEquity).mockResolvedValue(EQUITY_OK as never)
  vi.mocked(findFiscalPeriod).mockResolvedValue('fp-2026')
  vi.mocked(generateTrialBalance).mockResolvedValue({ rows: [{ account_number: '2098', closing_debit: 0, closing_credit: 400_000 }] } as never)
  vi.mocked(postingPort.draftJournalEntry).mockResolvedValue({ id: 'je-1' } as never)
  vi.mocked(postingPort.commitJournalEntry).mockResolvedValue({ id: 'je-1' } as never)
  vi.mocked(fetchEntryLines).mockResolvedValue([] as never)
})

describe('createDividend', () => {
  const input = { decided_on: '2026-05-01', decided_by: 'arsstamma' as const, amount_per_share: 100, payment_date: '2026-05-15', prudence_confirmed: true }

  it('previews the split per holder from the aktiebok on the decision day, without writing', async () => {
    const outcome = await createDividend(ctx, input, { dryRun: true })
    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (!outcome.ok || !outcome.dryRun) return
    expect(outcome.preview).toMatchObject({
      record_date: '2026-05-01',
      record_date_basis: 'decision_date',
      payment_date: '2026-05-15',
      total_amount: 100_000,
      total_shares: 1000,
      holders: [
        { party_id: ANNA, name: 'Anna Ek', identity: 'XXXXXXXX-1234', share_count: 600, amount: 60_000 },
        { party_id: BO, name: 'Bo Ek', identity: null, share_count: 400, amount: 40_000 },
      ],
    })
    // Bo has no personnummer: KU31 will need it.
    expect((outcome.preview.warnings as string[]).some((w) => w.includes('saknar personnummer'))).toBe(true)
    expect(loadShareRegisterData).toHaveBeenCalledWith(ctx, '2026-05-01')
    expect(mock.payloads('dividends', 'insert')).toEqual([])
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  })

  it('records the decision and one distribution per holder; nothing is booked yet', async () => {
    const outcome = await createDividend(ctx, input, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { dividend_id: DIVIDEND, status: 'decided', total_amount: 100_000 } })
    expect(mock.payloads('dividends', 'insert')[0]).toMatchObject({
      company_id: COMPANY,
      decided_on: '2026-05-01',
      decided_by: 'arsstamma',
      origin: 'register',
      amount_per_share: 100,
      total_amount: 100_000,
      record_date: '2026-05-01',
      payment_date: '2026-05-15',
      status: 'decided',
      created_by: USER,
    })
    expect(mock.payloads('dividend_distributions', 'insert')).toEqual([
      { company_id: COMPANY, dividend_id: DIVIDEND, party_id: ANNA, share_count: 600, amount: 60_000, by_class: [{ share_class_id: CLASS_A, code: 'A', shares: 600 }] },
      { company_id: COMPANY, dividend_id: DIVIDEND, party_id: BO, share_count: 400, amount: 40_000, by_class: [{ share_class_id: CLASS_A, code: 'A', shares: 400 }] },
    ])
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  })

  it('reads the register on the betalningsdag when that day decides', async () => {
    await createDividend(ctx, { ...input, record_date_basis: 'payment_date' }, { dryRun: true })
    expect(loadShareRegisterData).toHaveBeenCalledWith(ctx, '2026-05-15')
  })

  it('warns when the dividend exceeds the fritt eget kapital, and on an extra stämma adds the registration deadline', async () => {
    vi.mocked(checkFreeEquity).mockResolvedValue({ ...EQUITY_OK, available: 50_000, exceeds: true } as never)
    const outcome = await createDividend(ctx, { ...input, decided_by: 'extra_stamma' }, { dryRun: false })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.warnings?.map((w) => w.code)).toEqual(expect.arrayContaining(['DIVIDEND_EXCEEDS_FREE_EQUITY', 'DIVIDEND_EXTRA_STAMMA_REGISTRATION']))
    expect(upsertCapitalDeadline).toHaveBeenCalledWith(ctx, expect.objectContaining({ sourceKey: `bolaget:dividend:${DIVIDEND}:registration` }))
  })

  it('refuses a dividend stated both ways, one dated ahead, and one without holders', async () => {
    expect(await createDividend(ctx, { ...input, total_amount: 5 }, { dryRun: true })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(await createDividend(ctx, { ...input, decided_on: '2026-11-01', payment_date: '2026-11-01' }, { dryRun: true })).toMatchObject({ ok: false, code: 'BOLAGET_DATES_INVALID' })
    expect(await createDividend(ctx, { ...input, payment_date: '2026-04-01' }, { dryRun: true })).toMatchObject({ ok: false, code: 'BOLAGET_DATES_INVALID' })
    vi.mocked(loadShareRegisterData).mockResolvedValue(register([]) as never)
    expect(await createDividend(ctx, input, { dryRun: true })).toMatchObject({ ok: false, code: 'DIVIDEND_NO_HOLDERS' })
  })
})

describe('bookDividend', () => {
  beforeEach(() => {
    mock.setTable('dividends', (chain) =>
      chain.some((c) => c.method === 'update') ? { data: [{ id: DIVIDEND }] } : { data: decidedRow() },
    )
    mock.setTable('dividend_distributions', { data: [] })
    mock.setTable('rpc:claim_dividend_booking', { data: true })
  })

  it('posts D 2098 / K 2898 on the decision day through the port, freezes the split and marks it booked', async () => {
    const outcome = await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { status: 'booked', decision_entry_id: 'je-1', source_account: '2098', total_amount: 100_000 } })
    const call = vi.mocked(postingPort.draftJournalEntry).mock.calls[0]![0]
    expect(call.input).toMatchObject({ fiscal_period_id: 'fp-2026', entry_date: '2026-05-01', source_type: 'manual' })
    expect(call.input.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['2098', 100_000, 0],
      ['2898', 0, 100_000],
    ])
    expect(linesBalance(call.input.lines)).toBe(true)
    // Claimed first, with the split in the same call; the draft is named on the dividend before it is posted.
    expect(vi.mocked(postingPort.commitJournalEntry).mock.calls.map(([c]) => c.entryId)).toEqual(['je-1'])
    expect(mock.payloads('rpc:claim_dividend_booking', 'rpc')).toEqual([
      {
        p_company_id: COMPANY,
        p_dividend_id: DIVIDEND,
        p_source_account: '2098',
        p_total_amount: 100_000,
        p_prudence_confirmed: true,
        p_equity_check: expect.objectContaining({ exceeds: false }),
        p_distributions: [
          { party_id: ANNA, share_count: 600, amount: 60_000, by_class: [{ share_class_id: CLASS_A, code: 'A', shares: 600 }] },
          { party_id: BO, share_count: 400, amount: 40_000, by_class: [{ share_class_id: CLASS_A, code: 'A', shares: 400 }] },
        ],
      },
    ])
    expect(mock.payloads('dividends', 'update')).toEqual([{ decision_entry_id: 'je-1' }])
    expect(mock.calls.filter((c) => c.table === 'dividend_distributions' && (c.method === 'insert' || c.method === 'delete'))).toEqual([])
    // Open also when somebody closed it before: the KU31 filed then did not have this dividend.
    expect(vi.mocked(syncKu31Deadline).mock.calls).toEqual([[ctx, 2026, Infinity]])
  })

  it('books from 2091 when 2098 does not hold the amount', async () => {
    vi.mocked(generateTrialBalance).mockResolvedValue({ rows: [{ account_number: '2098', closing_debit: 0, closing_credit: 10 }] } as never)
    const outcome = await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: true })
    expect(outcome.ok && outcome.dryRun && outcome.preview.source_account).toBe('2091')
  })

  it('refuses a dividend above the fritt eget kapital and books nothing (ABL 17:3)', async () => {
    vi.mocked(checkFreeEquity).mockResolvedValue({ ...EQUITY_OK, available: 99_999.99, exceeds: true } as never)
    const outcome = await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: false, code: 'DIVIDEND_EXCEEDS_FREE_EQUITY', details: { available: 99_999.99 } })
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
    expect(mock.findCall('rpc:claim_dividend_booking', 'rpc')).toBeUndefined()
  })

  it('refuses to book with no balance sheet before the decision instead of booking on a warning', async () => {
    vi.mocked(checkFreeEquity).mockResolvedValue({ ...EQUITY_OK, basis: 'unavailable', free_equity: null, available: null, exceeds: false } as never)
    const outcome = await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'CAPITAL_EQUITY_UNCHECKED' })
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  })

  it('lets the engine refuse a locked period: the refusal surfaces and the claim is released', async () => {
    const locked = Object.assign(new Error('Perioden är låst'), { code: 'PERIOD_LOCKED' })
    vi.mocked(postingPort.draftJournalEntry).mockRejectedValue(locked)
    await expect(bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).rejects.toBe(locked)
    expect(mock.payloads('rpc:claim_dividend_booking', 'rpc')).toHaveLength(1)
    expect(mock.payloads('dividends', 'update')).toEqual([{ status: 'decided', decision_entry_id: null }])
    expect(postingPort.commitJournalEntry).not.toHaveBeenCalled()
  })

  it('a refused posting cancels the draft and then takes the claim back', async () => {
    const refused = new Error('refused')
    vi.mocked(postingPort.commitJournalEntry).mockRejectedValue(refused)
    mock.setTable('journal_entries', { data: { id: 'je-1', status: 'draft' } })
    await expect(bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).rejects.toBe(refused)
    expect(mock.payloads('journal_entries', 'update')).toEqual([{ status: 'cancelled' }])
    expect(mock.payloads('dividends', 'update')).toEqual([{ decision_entry_id: 'je-1' }, { status: 'decided', decision_entry_id: null }])
  })

  it('an error to a posting that went through is a booking: nothing is cancelled or taken back', async () => {
    vi.mocked(postingPort.commitJournalEntry).mockRejectedValue(new Error('fetch failed'))
    mock.setTable('journal_entries', { data: { id: 'je-1', status: 'posted' } })
    expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: true, data: { decision_entry_id: 'je-1' } })
    expect(mock.payloads('journal_entries', 'update')).toEqual([])
    expect(mock.payloads('dividends', 'update')).toEqual([{ decision_entry_id: 'je-1' }])
  })

  it('posts nothing when the claim is another call\'s by the time the draft is made', async () => {
    mock.setTable('dividends', dividendsTable(decidedRow(), [], []))
    expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: false, code: 'DIVIDEND_STATUS_INVALID' })
    expect(postingPort.commitJournalEntry).not.toHaveBeenCalled()
    expect(mock.payloads('journal_entries', 'update')).toEqual([{ status: 'cancelled' }])
  })

  it('an error to the naming takes its own claim back once, never one made since', async () => {
    let named = false
    for (const [written, releases] of [[true, 1], [false, 2]] as const) {
      named = written
      const from = mock.payloads('dividends', 'update').length
      mock.setTable('dividends', (chain) => {
        const update = chain.find((c) => c.method === 'update')
        if (!update) return { data: decidedRow() }
        if (!('status' in (update.args[0] as object))) return { data: null, error: { message: 'fetch failed' } }
        // Named: the release by the name finds the row. Not named: only the one for a claim without a name does.
        return { data: chain.some((c) => c.method === 'is') !== named ? [{ id: DIVIDEND }] : [] }
      })
      await expect(bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).rejects.toThrow('fetch failed')
      expect(mock.payloads('dividends', 'update').slice(from)).toEqual([{ decision_entry_id: 'je-1' }, ...Array(releases).fill({ status: 'decided', decision_entry_id: null })])
    }
    expect(postingPort.commitJournalEntry).not.toHaveBeenCalled()
  })

  describe('a booking that stopped before its verifikat was posted', () => {
    const claimedRow = (over: Record<string, unknown> = {}) => decidedRow({ status: 'booked', source_account: '2098', ...over })
    beforeEach(() => {
      mock.setTable('dividends', dividendsTable(claimedRow()))
      vi.mocked(fetchEntryLines).mockResolvedValue([] as never)
    })

    it('is booked again; the preview takes nothing back', async () => {
      expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: true })).toMatchObject({ ok: true, dryRun: true })
      expect(mock.payloads('dividends', 'update')).toEqual([])
      expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: true, data: { decision_entry_id: 'je-1' } })
      expect(mock.payloads('dividends', 'update')).toEqual([{ status: 'decided', decision_entry_id: null }, { decision_entry_id: 'je-1' }])
    })

    it('waits while it may still be under way, and when its time cannot be read', async () => {
      for (const updated_at of [new Date().toISOString(), undefined]) {
        mock.setTable('dividends', dividendsTable(claimedRow({ updated_at })))
        expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toEqual({ ok: false, code: 'DIVIDEND_STEP_IN_PROGRESS' })
      }
      expect(mock.payloads('dividends', 'update')).toEqual([])
    })

    it('is not booked again beside a posted verifikat that may be its own', async () => {
      const line = { journal_entry_id: 'je-left', credit_amount: '100000.00', journal_entries: { voucher_series: 'A', voucher_number: 12, entry_date: '2026-05-01', description: 'Utdelning' } }
      vi.mocked(fetchEntryLines).mockResolvedValue([line] as never)
      const outcome = await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })
      expect(outcome).toMatchObject({ ok: false, code: 'DIVIDEND_VOUCHER_UNLINKED', details: { vouchers: ['A12 (2026-05-01)'] } })
      // Corrected to another amount, it still says what it is; one of neither is something else.
      vi.mocked(fetchEntryLines).mockResolvedValue([{ ...line, credit_amount: '90000.00', journal_entries: { ...line.journal_entries, description: 'Beslutad utdelning 2026-05-01' } }] as never)
      expect(await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: false, code: 'DIVIDEND_VOUCHER_UNLINKED' })
      expect(mock.payloads('dividends', 'update')).toEqual([])
      vi.mocked(fetchEntryLines).mockResolvedValue([{ ...line, credit_amount: '90000.00' }] as never)
      expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: true })).toMatchObject({ ok: true })
    })

    it('set back to decided beside its posted verifikat, is told by its text; the same amount alone is no sign', async () => {
      mock.setTable('dividends', dividendsTable(decidedRow()))
      const line = { journal_entry_id: 'je-left', credit_amount: '100000.00', journal_entries: { voucher_series: 'A', voucher_number: 12, entry_date: '2026-05-01', description: 'Beslutad utdelning 2026-05-01' } }
      vi.mocked(fetchEntryLines).mockResolvedValue([line] as never)
      for (const dryRun of [true, false]) {
        expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun })).toMatchObject({ ok: false, code: 'DIVIDEND_VOUCHER_UNLINKED' })
        expect(await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun })).toMatchObject({ ok: false, code: 'DIVIDEND_VOUCHER_UNLINKED' })
      }
      vi.mocked(fetchEntryLines).mockResolvedValue([{ ...line, journal_entries: { ...line.journal_entries, description: 'Utdelning' } }] as never)
      expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: true })
    })

    it('stays when the verifikat it names cannot be read', async () => {
      mock.setTable('dividends', dividendsTable(claimedRow({ decision_entry_id: 'je-0' })))
      mock.setTable('journal_entries', { data: [] })
      expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: false, code: 'DIVIDEND_STATUS_INVALID' })
      expect(mock.payloads('dividends', 'update')).toEqual([])
    })

    it('is not paid', async () => {
      expect(await payDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toEqual({ ok: false, code: 'DIVIDEND_NOT_BOOKED' })
      expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
    })
  })

  it('posts nothing when another approval claimed the dividend first', async () => {
    mock.setTable('rpc:claim_dividend_booking', { data: false })
    expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: false, code: 'DIVIDEND_STATUS_INVALID' })
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  })

  it('posts nothing when the claim fails', async () => {
    mock.setTable('rpc:claim_dividend_booking', { error: { message: 'canceling statement due to lock timeout' } })
    await expect(bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).rejects.toThrow('claim_dividend_booking failed: canceling statement due to lock timeout')
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
    expect(mock.payloads('dividends', 'update')).toEqual([])
  })

  it('refuses when no open fiscal year holds the decision day', async () => {
    vi.mocked(findFiscalPeriod).mockResolvedValue(null)
    await expect(bookDividend(ctx, { dividend_id: DIVIDEND, source_account: '2091' }, { dryRun: false })).rejects.toMatchObject({ code: 'CAPITAL_NO_OPEN_PERIOD' })
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses a dividend that is not decided, and one that does not exist', async () => {
    mock.setTable('dividends', { data: decidedRow({ status: 'booked', decision_entry_id: 'je-0' }) })
    expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: true })).toMatchObject({ ok: false, code: 'DIVIDEND_STATUS_INVALID' })
    mock.setTable('dividends', { data: null })
    expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: true })).toMatchObject({ ok: false, code: 'DIVIDEND_NOT_FOUND' })
  })
})

describe('the board\'s proposal in the årsredovisning (ABL 18:1 second paragraph)', () => {
  const input = { decided_on: '2026-05-01', decided_by: 'arsstamma' as const, amount_per_share: 100, payment_date: '2026-05-15', prudence_confirmed: true }
  beforeEach(() => {
    mock.setTable('dividends', (chain) => (chain.some((c) => c.method === 'eq' && c.args[0] === 'decided_by') ? { data: [] } : { data: { id: DIVIDEND } }))
  })

  it('refuses an årsstämma dividend above the proposal of the year it rests on, and records nothing', async () => {
    mock.setTable('arsredovisning_narratives', { data: { proposed_dividend: '80000.00' } })
    const outcome = await createDividend(ctx, input, { dryRun: false })
    expect(outcome).toMatchObject({ ok: false, code: 'DIVIDEND_ABOVE_BOARD_PROPOSAL', details: { proposed_dividend: 80_000, decided_total: 100_000, fiscal_period_id: 'fp-2025' } })
    expect(mock.payloads('dividends', 'insert')).toEqual([])
  })

  it('counts the other dividends of the same årsstämma, and refuses at booking too', async () => {
    mock.setTable('arsredovisning_narratives', { data: { proposed_dividend: 150_000 } })
    mock.setTable('dividends', (chain) =>
      chain.some((c) => c.method === 'eq' && c.args[0] === 'decided_by')
        ? { data: [{ id: 'd-other', total_amount: '60000.00', status: 'booked' }, { id: 'd-gone', total_amount: '90000.00', status: 'cancelled' }, { id: DIVIDEND, total_amount: '100000.00', status: 'decided' }] }
        : chain.some((c) => c.method === 'update') ? { data: [{ id: DIVIDEND }] } : { data: decidedRow() },
    )
    mock.setTable('dividend_distributions', { data: [] })
    expect(await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: false, code: 'DIVIDEND_ABOVE_BOARD_PROPOSAL', details: { decided_total: 160_000 } })
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  })

  it('checks nothing with no proposal recorded (0 is what an empty field saves), or for an extra stämma', async () => {
    mock.setTable('arsredovisning_narratives', { data: { proposed_dividend: 0 } })
    expect((await createDividend(ctx, input, { dryRun: true })).ok).toBe(true)
    mock.setTable('arsredovisning_narratives', { data: { proposed_dividend: 1 } })
    expect((await createDividend(ctx, { ...input, decided_by: 'extra_stamma' }, { dryRun: true })).ok).toBe(true)
    mock.setTable('arsredovisning_narratives', { data: { proposed_dividend: 100_000 } })
    expect((await createDividend(ctx, input, { dryRun: true })).ok).toBe(true)
  })
})

describe('a holder resident abroad (kupongskatt is not handled)', () => {
  beforeEach(() => {
    vi.mocked(loadShareRegisterData).mockResolvedValue(register([[ANNA, 600], [JOHN, 400]]) as never)
  })

  it('records the decision with a kupongskatt warning instead of a personnummer one', async () => {
    const outcome = await createDividend(ctx, { decided_on: '2026-05-01', decided_by: 'arsstamma', amount_per_share: 100, payment_date: '2026-05-15', prudence_confirmed: true }, { dryRun: true })
    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (!outcome.ok || !outcome.dryRun) return
    const warnings = outcome.preview.warnings as string[]
    expect(warnings.some((w) => w.includes('kupongskatt') && w.includes('John Hansen'))).toBe(true)
    expect(warnings.some((w) => w.includes('saknar personnummer'))).toBe(false)
  })

  it('refuses to book the dividend, and books nothing', async () => {
    mock.setTable('dividends', dividendsTable(decidedRow()))
    mock.setTable('dividend_distributions', { data: [] })
    const outcome = await bookDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: false, code: 'DIVIDEND_FOREIGN_HOLDER', details: { party_ids: [JOHN] } })
    expect(!outcome.ok && outcome.messageSv).toContain('kupongskattelagen 5 och 14 §§')
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses to book a gross payout of a dividend booked before, and still links one already in the ledger', async () => {
    mock.setTable('dividends', dividendsTable(decidedRow({ status: 'booked', decision_entry_id: 'je-0', source_account: '2098' })))
    mock.setTable('dividend_distributions', { data: [{ dividend_id: DIVIDEND, party_id: ANNA, share_count: 600, amount: 60_000, by_class: [] }, { dividend_id: DIVIDEND, party_id: JOHN, share_count: 400, amount: 40_000, by_class: [] }] })
    vi.mocked(fetchEntryLines).mockResolvedValue([] as never)
    expect(await payDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: false, code: 'DIVIDEND_FOREIGN_HOLDER' })
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
    vi.mocked(fetchEntryLines).mockResolvedValue([{ journal_entry_id: 'je-net', account_number: '2898', debit_amount: '100000.00', journal_entries: { entry_date: '2026-05-15' } }] as never)
    expect(await payDividend(ctx, { dividend_id: DIVIDEND, journal_entry_id: 'je-net' }, { dryRun: false })).toMatchObject({ ok: true, data: { linked: true } })
  })
})

describe('payDividend', () => {
  const booked = () => decidedRow({ status: 'booked', decision_entry_id: 'je-0', source_account: '2098' })
  beforeEach(() => {
    mock.setTable('dividends', dividendsTable(booked()))
    vi.mocked(fetchEntryLines).mockResolvedValue([] as never)
  })

  it('posts D 2898 / K bank on the betalningsdag and marks it paid', async () => {
    const outcome = await payDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { status: 'paid', payout_entry_id: 'je-1', paid_on: '2026-05-15', linked: false } })
    const call = vi.mocked(postingPort.draftJournalEntry).mock.calls[0]![0]
    expect(call.input.entry_date).toBe('2026-05-15')
    expect(call.input.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['2898', 100_000, 0],
      ['1930', 0, 100_000],
    ])
    expect(mock.payloads('dividends', 'update')).toEqual([{ status: 'paid', paid_on: '2026-05-15' }, { payout_entry_id: 'je-1' }])
    expect(vi.mocked(syncKu31Deadline).mock.calls).toEqual([[ctx, 2026, 0]])
    expect(settleKu31Deadline).not.toHaveBeenCalled()
  })

  it.each([
    { how: 'booked here', input: { paid_on: '2026-01-10' } },
    { how: 'linked, and said to be paid on the betalningsdag', input: { journal_entry_id: 'je-bank', paid_on: '2025-12-20' } },
  ])('a payout the year after the betalningsdag ($how) moves the reminder to the betalningsdag\'s year, open if it was closed before the dividend was registered', async ({ input }) => {
    mock.setTable('dividends', dividendsTable(decidedRow({ status: 'booked', decision_entry_id: 'je-0', source_account: '2098', decided_on: '2025-12-15', payment_date: '2025-12-20', created_at: '2025-12-16T10:00:00Z' })))
    if (input.journal_entry_id) vi.mocked(fetchEntryLines).mockResolvedValue([{ journal_entry_id: 'je-bank', account_number: '2898', debit_amount: '100000.00', journal_entries: { entry_date: '2026-01-10' } }] as never)
    expect(await payDividend(ctx, { dividend_id: DIVIDEND, ...input }, { dryRun: false })).toMatchObject({ ok: true })
    expect(vi.mocked(syncKu31Deadline).mock.calls).toEqual([[ctx, 2025, Date.parse('2025-12-16T10:00:00Z')]])
    expect(vi.mocked(settleKu31Deadline).mock.calls).toEqual([[ctx, 2026]])
  })

  it('with no account named the payout leaves the primary bank account', async () => {
    mock.setTable('cash_accounts', { data: [{ id: 'ca', ledger_account: '1931', enabled: true, currency: 'SEK', is_primary: true, kind: 'bank' }] })
    await payDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })
    const call = vi.mocked(postingPort.draftJournalEntry).mock.calls[0]![0]
    expect(call.input.lines.map((l) => l.account_number)).toEqual(['2898', '1931'])
  })

  it('links a payout already booked from the bank instead of booking another', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue([{ journal_entry_id: 'je-bank', account_number: '2898', debit_amount: '100000.00', journal_entries: {} }] as never)
    const outcome = await payDividend(ctx, { dividend_id: DIVIDEND, journal_entry_id: 'je-bank', paid_on: '2026-05-16' }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { payout_entry_id: 'je-bank', linked: true, paid_on: '2026-05-16' } })
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses a link to a verifikat that does not debit 2898', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue([] as never)
    expect(await payDividend(ctx, { dividend_id: DIVIDEND, journal_entry_id: 'je-x' }, { dryRun: false })).toMatchObject({ ok: false, code: 'DIVIDEND_PAYOUT_ENTRY_INVALID' })
  })

  it('refuses a payout dated ahead', async () => {
    expect(await payDividend(ctx, { dividend_id: DIVIDEND, paid_on: '2026-12-01' }, { dryRun: true })).toMatchObject({ ok: false, code: 'BOLAGET_DATES_INVALID' })
  })

  describe('a payout the bank feed already booked ("Utbetald utdelning", D 2898 / K bank)', () => {
    const bankPayout = { journal_entry_id: 'je-bank', account_number: '2898', debit_amount: '100000.00', journal_entries: { id: 'je-bank', voucher_series: 'B', voucher_number: 12, entry_date: '2026-05-15', description: 'Utbetald utdelning' } }

    it('refuses to book a second payout and names the verifikat to link', async () => {
      vi.mocked(fetchEntryLines).mockResolvedValue([bankPayout] as never)
      const outcome = await payDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })
      expect(outcome).toMatchObject({ ok: false, code: 'DIVIDEND_PAYOUT_ALREADY_BOOKED', details: { candidates: [{ journal_entry_id: 'je-bank', amount: 100_000, entry_date: '2026-05-15' }] } })
      expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
      expect(mock.payloads('dividends', 'update')).toEqual([])
    })

    it('books a new payout only when the person chooses to', async () => {
      vi.mocked(fetchEntryLines).mockResolvedValue([bankPayout] as never)
      const outcome = await payDividend(ctx, { dividend_id: DIVIDEND, book_new: true }, { dryRun: false })
      expect(outcome).toMatchObject({ ok: true, data: { linked: false } })
      expect(postingPort.draftJournalEntry).toHaveBeenCalledTimes(1)
    })

    it('does not offer a payout another dividend already names, nor one of another amount', async () => {
      vi.mocked(fetchEntryLines).mockResolvedValue([bankPayout, { ...bankPayout, journal_entry_id: 'je-other', debit_amount: '40000.00' }] as never)
      mock.setTable('dividends', dividendsTable(booked(), [{ id: 'd-other', status: 'paid', decision_entry_id: 'je-d', payout_entry_id: 'je-bank' }]))
      const outcome = await payDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })
      expect(outcome).toMatchObject({ ok: true, data: { linked: false } })
    })

    it('refuses to link a payout verifikat another dividend already names (KU31 would count it twice)', async () => {
      vi.mocked(fetchEntryLines).mockResolvedValue([bankPayout] as never)
      mock.setTable('dividends', dividendsTable(booked(), [{ id: 'd-other', status: 'paid' }]))
      expect(await payDividend(ctx, { dividend_id: DIVIDEND, journal_entry_id: 'je-bank' }, { dryRun: false })).toMatchObject({ ok: false, code: 'DIVIDEND_ENTRY_TAKEN' })
      expect(mock.payloads('dividends', 'update')).toEqual([])
    })

    it('links it when a cancelled dividend named it, and answers the unique index as taken', async () => {
      vi.mocked(fetchEntryLines).mockResolvedValue([bankPayout] as never)
      mock.setTable('dividends', dividendsTable(booked(), [{ id: 'd-old', status: 'cancelled' }]))
      expect(await payDividend(ctx, { dividend_id: DIVIDEND, journal_entry_id: 'je-bank' }, { dryRun: false })).toMatchObject({ ok: true, data: { linked: true } })
      mock.setTable('dividends', (chain) =>
        chain.some((c) => c.method === 'update') ? { data: null, error: { code: '23505', message: 'duplicate key' } } : chain.some((c) => c.method === 'or') ? { data: [] } : { data: booked() },
      )
      expect(await payDividend(ctx, { dividend_id: DIVIDEND, journal_entry_id: 'je-bank' }, { dryRun: false })).toMatchObject({ ok: false, code: 'DIVIDEND_ENTRY_TAKEN' })
    })
  })
})

describe('payoutsNotCountedAsReceived', () => {
  it('with no payout open on 2898, as nearly every company, reads the year once and matches nothing', async () => {
    mock.setTable('dividends', { data: [{ id: 'd1', status: 'paid', decision_entry_id: 'je-d1', payout_entry_id: 'je-linked' }] })
    vi.mocked(fetchEntryLines).mockResolvedValue([
      { journal_entry_id: 'je-linked', account_number: '2898', debit_amount: '70000.00', journal_entries: { id: 'je-linked', voucher_series: 'A', voucher_number: 4, entry_date: '2026-05-30', description: 'Utdelning' } },
    ] as never)
    expect(await payoutsNotCountedAsReceived(ctx.supabase, COMPANY, 2026, [])).toEqual([])
    expect(fetchEntryLines).toHaveBeenCalledTimes(1)
  })
})

describe('past one page of 1 000 rows', () => {
  const ids = Array.from({ length: 1_200 }, (_, i) => String(i).padStart(4, '0'))

  it('a dividend to 1 200 holders: every holder is read, so KU31 and K10 lack none', async () => {
    const dividend_distributions = ids.map((i) => ({ id: `row-${i}`, dividend_id: DIVIDEND, party_id: `holder-${i}`, share_count: 1, amount: '10.00', by_class: [] }))
    const { supabase } = createPagedMockSupabase({ dividend_distributions }, { sortLikePostgres: true })
    const holders = (await loadDistributions(supabase as never, COMPANY, [DIVIDEND])).get(DIVIDEND) ?? []
    expect(holders.map((h) => h.party_id).sort()).toEqual(ids.map((i) => `holder-${i}`))
  })

  it('a payout named by any of 1 200 dividends is no payout without recipients', async () => {
    const dividends = ids.map((i) => ({ id: `d-${i}`, status: 'paid', decision_entry_id: null, payout_entry_id: `je-${i}` }))
    const { supabase } = createPagedMockSupabase({ dividends }, { sortLikePostgres: true })
    vi.mocked(fetchEntryLines).mockResolvedValueOnce(
      [...ids.map((i) => `je-${i}`), 'je-free'].map((id) => ({
        journal_entry_id: id, account_number: '2898', debit_amount: '10.00', journal_entries: { id, voucher_series: 'A', voucher_number: 1, entry_date: '2026-05-01', description: '' },
      })) as never,
    )
    expect((await unlinkedIn2026(supabase as never)).map((p) => p.journal_entry_id)).toEqual(['je-free'])
  })
})

describe('ledgerDividendPayouts', () => {
  it('lists the 2898 payouts of the year that no dividend names, as decision or payout', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue([
      { journal_entry_id: 'je-free', account_number: '2898', debit_amount: '50000.00', journal_entries: { id: 'je-free', voucher_series: 'A', voucher_number: 3, entry_date: '2026-04-30', description: 'Utdelning' } },
      { journal_entry_id: 'je-linked', account_number: '2898', debit_amount: '70000.00', journal_entries: { id: 'je-linked', voucher_series: 'A', voucher_number: 4, entry_date: '2026-05-30', description: 'Utdelning' } },
      { journal_entry_id: 'je-decision', account_number: '2898', debit_amount: '0', journal_entries: { id: 'je-decision', voucher_series: 'A', voucher_number: 2, entry_date: '2026-04-20', description: 'Beslut' } },
    ] as never)
    mock.setTable('dividends', { data: [{ id: 'd1', status: 'paid', decision_entry_id: 'je-d1', payout_entry_id: 'je-linked' }] })
    const payouts = await unlinkedIn2026()
    expect(payouts.map((p) => [p.journal_entry_id, p.amount])).toEqual([['je-free', 50_000]])
  })

  describe('a payout undone line for line by a later verifikat (an annulment imported by SIE: both posted, no storno links them)', () => {
    /** A 2898 line as the year's read returns it. */
    const line2898 = (id: string, debit: number, credit: number, date: string, voucher_number = 1) => ({
      journal_entry_id: id,
      account_number: '2898',
      debit_amount: String(debit),
      credit_amount: String(credit),
      journal_entries: { id, voucher_series: 'V', voucher_number, entry_date: date, description: '' },
    })
    /** Every line of a verifikat, as the read of the payouts and their undos returns it. */
    const lines = (id: string, rows: Array<[string, number, number]>) =>
      rows.map(([account_number, debit_amount, credit_amount]) => ({ journal_entry_id: id, account_number, debit_amount, credit_amount }))
    const payout = (id: string, amount: number) => lines(id, [['2898', amount, 0], ['1932', 0, amount]])
    const annulment = (id: string, amount: number) => lines(id, [['1932', amount, 0], ['2898', 0, amount]])
    /** Answers what each read asks for: the 2898 lines between two days, or every line of some verifikat. Returns the number of verifikat in each read of the second kind. */
    const ledger = (of2898: Array<ReturnType<typeof line2898>>, every: ReturnType<typeof lines>) => {
      const sliceSizes: number[] = []
      vi.mocked(fetchEntryLines).mockImplementation((async (args: { filterEntries: (q: unknown) => unknown }) => {
        const asked: Record<string, unknown> = {}
        const query: Record<string, (column: string, value: unknown) => unknown> = {}
        for (const method of ['eq', 'neq', 'not', 'gte', 'lte', 'in']) {
          query[method] = (column, value) => {
            asked[`${method} ${column}`] = value
            return query
          }
        }
        args.filterEntries(query)
        const ids = asked['in id'] as string[] | undefined
        if (!ids) return of2898.filter((l) => l.journal_entries.entry_date >= String(asked['gte entry_date']) && l.journal_entries.entry_date <= String(asked['lte entry_date']))
        sliceSizes.push(ids.length)
        return every.filter((l) => ids.includes(l.journal_entry_id))
      }) as never)
      return sliceSizes
    }

    beforeEach(() => {
      mock.setTable('dividends', { data: [] })
    })

    it('leaves out the payout the annulment undoes, and keeps the others', async () => {
      ledger([line2898('je-v77', 15_000, 0, '2026-03-02', 77), line2898('je-v110', 0, 15_000, '2026-03-02', 110), line2898('je-v80', 20_000, 0, '2026-03-05', 80)], [...payout('je-v77', 15_000), ...annulment('je-v110', 15_000)])
      const payouts = await unlinkedIn2026()
      expect(payouts.map((p) => [p.voucher, p.amount])).toEqual([['V80', 20_000]])
    })

    it('a decision of the same amount on the same day undoes nothing: it books 2098, not the bank the payout credited', async () => {
      ledger([line2898('je-pay', 15_000, 0, '2026-03-02'), line2898('je-decision', 0, 15_000, '2026-03-02')], [...payout('je-pay', 15_000), ...lines('je-decision', [['2098', 15_000, 0], ['2898', 0, 15_000]])])
      const payouts = await unlinkedIn2026()
      expect(payouts.map((p) => p.journal_entry_id)).toEqual(['je-pay'])
    })

    it('a verifikat that takes the payout back and books something else too is no annulment of it', async () => {
      ledger([line2898('je-pay', 15_000, 0, '2026-03-02'), line2898('je-more', 0, 15_000, '2026-03-02')], [...payout('je-pay', 15_000), ...annulment('je-more', 15_000), ...lines('je-more', [['6570', 50, 0], ['1930', 0, 50]])])
      const payouts = await unlinkedIn2026()
      expect(payouts.map((p) => p.journal_entry_id)).toEqual(['je-pay'])
    })

    it('a verifikat a dividend names is its decision, never an annulment, and no lines are read for it', async () => {
      mock.setTable('dividends', { data: [{ status: 'booked', decision_entry_id: 'je-named', payout_entry_id: null }] })
      const read = ledger([line2898('je-pay', 15_000, 0, '2026-03-02'), line2898('je-named', 0, 15_000, '2026-03-02')], [...payout('je-pay', 15_000), ...annulment('je-named', 15_000)])
      const payouts = await unlinkedIn2026()
      expect(payouts.map((p) => p.journal_entry_id)).toEqual(['je-pay'])
      expect(read).toEqual([])
      // Nor is the year before read, which would be every verifikat of it.
      expect(fetchEntryLines).toHaveBeenCalledTimes(1)
    })

    it('one annulment undoes one payout, the closest before it: a second payout of the same amount stays', async () => {
      ledger([line2898('je-first', 15_000, 0, '2026-03-01'), line2898('je-second', 15_000, 0, '2026-03-10'), line2898('je-annul', 0, 15_000, '2026-03-10')], [...payout('je-first', 15_000), ...payout('je-second', 15_000), ...annulment('je-annul', 15_000)])
      const payouts = await unlinkedIn2026()
      expect(payouts.map((p) => p.journal_entry_id)).toEqual(['je-first'])

      // A second annulment takes the other one.
      ledger([line2898('je-first', 15_000, 0, '2026-03-01'), line2898('je-second', 15_000, 0, '2026-03-10'), line2898('je-annul', 0, 15_000, '2026-03-10'), line2898('je-annul-2', 0, 15_000, '2026-03-11')], [...payout('je-first', 15_000), ...payout('je-second', 15_000), ...annulment('je-annul', 15_000), ...annulment('je-annul-2', 15_000)])
      expect(await unlinkedIn2026()).toEqual([])
    })

    it('of two payouts of one amount the same day, takes the last one booked before it, in whatever order the lines are read', async () => {
      // V77 is linked to a dividend and V80 is not. V79 undoes V77, V110 undoes V80.
      mock.setTable('dividends', { data: [{ decision_entry_id: 'je-d', payout_entry_id: 'je-v77', status: 'paid' }] })
      const v77 = line2898('je-v77', 15_000, 0, '2026-03-02', 77)
      const v80 = line2898('je-v80', 15_000, 0, '2026-03-02', 80)
      const both = [...payout('je-v77', 15_000), ...payout('je-v80', 15_000)]
      const left = async (undo: string, voucher: number, first: Array<ReturnType<typeof line2898>>) => {
        ledger([...first, line2898(undo, 0, 15_000, '2026-03-02', voucher)], [...both, ...annulment(undo, 15_000)])
        return (await unlinkedIn2026()).map((p) => p.voucher)
      }
      for (const read of [[v77, v80], [v80, v77]]) {
        expect(await left('je-v79', 79, read)).toEqual(['V80'])
        expect(await left('je-v110', 110, read)).toEqual([])
      }
    })

    it('a verifikat crediting 2898 before the payout undoes nothing, and no lines are read for it', async () => {
      const read = ledger([line2898('je-annul', 0, 15_000, '2026-02-28'), line2898('je-pay', 15_000, 0, '2026-03-01')], [...payout('je-pay', 15_000), ...annulment('je-annul', 15_000)])
      const payouts = await unlinkedIn2026()
      expect(payouts.map((p) => p.journal_entry_id)).toEqual(['je-pay'])
      expect(read).toEqual([])
    })

    it('one dated in January undoes the payout of December it fits, not the one of January it was booked before', async () => {
      const january = line2898('je-january', 15_000, 0, '2026-01-12', 9)
      const back = line2898('je-back', 0, 15_000, '2026-01-04', 2)
      const every = [...payout('je-december', 15_000), ...payout('je-january', 15_000), ...annulment('je-back', 15_000)]
      ledger([line2898('je-december', 15_000, 0, '2025-12-28', 80), back, january], every)
      const { unlinked, undone } = await ledgerDividendPayouts(ctx.supabase, COMPANY, '2026-01-01', '2026-12-31')
      expect(unlinked.map((p) => p.journal_entry_id)).toEqual(['je-january'])
      expect([...undone.keys()].sort()).toEqual(['je-back', 'je-december'])

      // The same when the one of January was booked the same day, after the first came back.
      ledger([line2898('je-december', 15_000, 0, '2025-12-28', 80), { ...january, journal_entries: { ...january.journal_entries, entry_date: '2026-01-04', voucher_number: 3 } }, back], every)
      expect((await unlinkedIn2026()).map((p) => p.journal_entry_id)).toEqual(['je-january'])
    })

    it('pairs by the net on 2898: a payout booked on two 2898 lines is undone, and so is an undo that reverses it row for row', async () => {
      // D 2898 16 000, K 2898 1 000, K 1932 15 000: nets 15 000 on 2898, as an SIE import keeps the rows.
      const split = (id: string, date: string) => [line2898(id, 16_000, 0, date), line2898(id, 0, 1_000, date)]
      const splitLines = (id: string) => lines(id, [['2898', 16_000, 0], ['2898', 0, 1_000], ['1932', 0, 15_000]])
      ledger([...split('je-pay', '2026-03-02'), line2898('je-annul', 0, 15_000, '2026-03-02')], [...splitLines('je-pay'), ...annulment('je-annul', 15_000)])
      expect(await unlinkedIn2026()).toEqual([])

      // The annulment reverses each row, so it debits 2898 too: it is no payout of 1 000 kr either.
      ledger([...split('je-pay', '2026-03-02'), line2898('je-annul', 1_000, 0, '2026-03-02'), line2898('je-annul', 0, 16_000, '2026-03-02')], [...splitLines('je-pay'), ...lines('je-annul', [['2898', 0, 16_000], ['2898', 1_000, 0], ['1932', 15_000, 0]])])
      expect(await unlinkedIn2026()).toEqual([])
    })

    it('reads the lines of many payouts in slices of at most 100 verifikat, and matches across the slices', async () => {
      const many = Array.from({ length: 120 }, (_, i) => `je-${String(i).padStart(3, '0')}`)
      const sliceSizes = ledger(
        [...many.map((id, i) => line2898(id, 15_000, 0, '2026-03-01', i + 1)), line2898('je-annul', 0, 15_000, '2026-03-10', 200)],
        [...many.flatMap((id) => payout(id, 15_000)), ...annulment('je-annul', 15_000)],
      )
      const payouts = await unlinkedIn2026()
      expect(sliceSizes).toEqual([100, 21])
      // The annulment takes one payout: the last of those on the closest day before it.
      expect(payouts).toHaveLength(119)
      expect(payouts.map((p) => p.journal_entry_id)).not.toContain('je-119')
    })
  })
})

describe('listPayoutsAwaitingRecipients (who received, from the aktiebok)', () => {
  const payout = (amount: string) => ({
    journal_entry_id: 'je-pay',
    account_number: '2898',
    debit_amount: amount,
    journal_entries: { id: 'je-pay', voucher_series: 'A', voucher_number: 7, entry_date: '2026-04-30', description: 'Utdelning' },
  })

  beforeEach(() => {
    mock.setTable('dividends', { data: [] })
  })

  it('splits the payout over the holders on its day, in whole öre summing to the payout', async () => {
    vi.mocked(fetchEntryLines)
      .mockResolvedValueOnce([payout('50000.01')] as never)
      .mockResolvedValueOnce([] as never) // no payout straight from eget kapital
      .mockResolvedValueOnce([{ journal_entry_id: 'je-pay', account_number: '1930' }] as never)
    const [awaiting, ...rest] = await listPayoutsAwaitingRecipients(ctx, 2026)
    expect(rest).toEqual([])
    expect(awaiting).toMatchObject({ journal_entry_id: 'je-pay', voucher: 'A7', amount: 50_000.01 })
    expect(awaiting!.suggestion).toEqual({
      as_of: '2026-04-30',
      rows: [
        { party_id: ANNA, name: 'Anna Ek', share_count: 600, amount: 30_000.01 },
        { party_id: BO, name: 'Bo Ek', share_count: 400, amount: 20_000 },
      ],
    })
    expect(vi.mocked(loadShareRegisterData).mock.calls.map((c) => c[1])).toEqual(['2026-04-30'])
  })

  it("takes today's holders when the aktiebok has none on the payout's day (set up after it)", async () => {
    vi.mocked(fetchEntryLines)
      .mockResolvedValueOnce([payout('10000.00')] as never)
      .mockResolvedValueOnce([] as never) // no payout straight from eget kapital
      .mockResolvedValueOnce([{ journal_entry_id: 'je-pay', account_number: '1930' }] as never)
    vi.mocked(loadShareRegisterData).mockResolvedValueOnce(register([]) as never)
    const [awaiting] = await listPayoutsAwaitingRecipients(ctx, 2026)
    expect(awaiting!.suggestion.as_of).toBe('2026-10-29')
    expect(awaiting!.suggestion.rows.map((r) => [r.party_id, r.amount])).toEqual([[ANNA, 6_000], [BO, 4_000]])
  })

  it('suggests no rows when the aktiebok has no holders at all', async () => {
    vi.mocked(fetchEntryLines)
      .mockResolvedValueOnce([payout('10000.00')] as never)
      .mockResolvedValueOnce([] as never) // no payout straight from eget kapital
      .mockResolvedValueOnce([{ journal_entry_id: 'je-pay', account_number: '1930' }] as never)
    vi.mocked(loadShareRegisterData).mockResolvedValue(register([]) as never)
    const [awaiting] = await listPayoutsAwaitingRecipients(ctx, 2026)
    expect(awaiting!.suggestion.rows).toEqual([])
  })
})

describe('dividendsOfOtherYears (the year a dividend could be drawn, whenever it was paid out)', () => {
  const row = (id: string, payment_date: string, status: 'decided' | 'booked' | 'paid' | 'cancelled' = 'paid') => ({ id, status, payment_date, total_amount: 100, decision_entry_id: `d-${id}`, payout_entry_id: `p-${id}` })
  const rows = [row('late', '2024-05-20'), row('own', '2025-01-01', 'booked'), row('last-day', '2025-12-31'), row('next', '2026-01-01', 'booked'), row('cancelled', '2024-05-20', 'cancelled'), row('half-saved', '2024-05-20', 'decided')]

  it('takes the payment day, not the day the money left, and neither a cancelled dividend nor one saved by half', () => {
    expect(dividendsOfOtherYears(rows, 2025)).toEqual([rows[0]])
    expect(dividendsOfOtherYears(rows, 2024)).toEqual([])
  })

  it("a later year's accounts for its decision only", () => {
    expect(dividendsOfOtherYears(rows, 2025, 2025)).toEqual([rows[0], { ...rows[3], payout_entry_id: null }])
  })
})

describe('cancelDividend', () => {
  const entries = (rows: unknown[]) => mock.setTable('journal_entries', (chain) => (chain.some((c) => c.method === 'eq' && c.args[0] === 'correction_of_id') ? { data: [] } : { data: rows }))
  const posted = (id: string, voucher_number: number, entry_date: string) => ({ id, status: 'posted', reversed_by_id: null, voucher_series: 'A', voucher_number, entry_date })

  it('withdraws a decided dividend, nothing booked', async () => {
    mock.setTable('dividends', dividendsTable(decidedRow()))
    expect(await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: true, data: { status: 'cancelled', decision_reversal_entry_id: null } })
    expect(mock.payloads('dividends', 'update')).toEqual([{ status: 'cancelled' }])
    expect(postingPort.reverseJournalEntry).not.toHaveBeenCalled()
  })

  it('reverses a booked dividend\'s decision verifikat by storno and records it as the row is cancelled', async () => {
    mock.setTable('dividends', dividendsTable(decidedRow({ status: 'booked', decision_entry_id: 'je-0', source_account: '2098' })))
    entries([posted('je-0', 7, '2026-05-01')])
    vi.mocked(postingPort.reverseJournalEntry).mockResolvedValue({ id: 'je-storno' } as never)
    const outcome = await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { status: 'cancelled', decision_reversal_entry_id: 'je-storno', payout_reversal_entry_id: null } })
    expect(vi.mocked(postingPort.reverseJournalEntry).mock.calls.map((c) => c[0].entryId)).toEqual(['je-0'])
    expect(vi.mocked(postingPort.reverseJournalEntry).mock.calls[0]![0]).toMatchObject({ role: 'reversal', entryId: 'je-0' })
    expect(mock.payloads('dividends', 'update')).toEqual([{ status: 'cancelled', decision_reversal_entry_id: 'je-storno', payout_reversal_entry_id: null }])
    expect(syncKu31Deadline).toHaveBeenCalledWith(ctx, 2026)
    // An inkomstår this empties keeps no reminder: the daily job only looks at the one to file.
    expect(vi.mocked(settleKu31Deadline).mock.calls).toEqual([[ctx, 2026]])
  })

  it('refuses a paid dividend while its payout verifikat stands: the money has left the company', async () => {
    mock.setTable('dividends', dividendsTable(decidedRow({ status: 'paid', decision_entry_id: 'je-0', payout_entry_id: 'je-1', paid_on: '2026-05-15', source_account: '2098' })))
    entries([posted('je-0', 7, '2026-05-01'), posted('je-1', 9, '2026-05-15')])
    for (const dryRun of [true, false]) {
      const outcome = await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun })
      expect(outcome).toMatchObject({ ok: false, code: 'DIVIDEND_PAID_NOT_CANCELLABLE', details: { journal_entry_id: 'je-1' } })
      expect(!outcome.ok && outcome.messageSv).toContain('A9')
    }
    expect(postingPort.reverseJournalEntry).not.toHaveBeenCalled()
    expect(mock.payloads('dividends', 'update')).toEqual([])
  })

  it('cancels a paid dividend whose mistaken payout was reversed first: the decision is reversed and the payout storno recorded', async () => {
    mock.setTable('dividends', dividendsTable(decidedRow({ status: 'paid', decision_entry_id: 'je-0', payout_entry_id: 'je-1', paid_on: '2026-05-15', source_account: '2098' })))
    entries([posted('je-0', 7, '2026-05-01'), { ...posted('je-1', 9, '2026-05-15'), status: 'reversed', reversed_by_id: 'je-s1' }])
    vi.mocked(postingPort.reverseJournalEntry).mockResolvedValue({ id: 'je-s0' } as never)
    expect(await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: true, data: { decision_reversal_entry_id: 'je-s0', payout_reversal_entry_id: 'je-s1' } })
    expect(vi.mocked(postingPort.reverseJournalEntry).mock.calls.map((c) => c[0].entryId)).toEqual(['je-0'])
  })

  it('refuses when a verifikat was corrected by a rättelse, which would keep the dividend in the books', async () => {
    mock.setTable('dividends', dividendsTable(decidedRow({ status: 'booked', decision_entry_id: 'je-0', source_account: '2098' })))
    mock.setTable('journal_entries', (chain) =>
      chain.some((c) => c.method === 'eq' && c.args[0] === 'correction_of_id')
        ? { data: [posted('je-rattelse', 8, '2026-05-02')] }
        : { data: [{ ...posted('je-0', 7, '2026-05-01'), status: 'reversed', reversed_by_id: 'je-s0' }] },
    )
    expect(await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: false, code: 'DIVIDEND_CANCEL_CORRECTED' })
    expect(mock.payloads('dividends', 'update')).toEqual([])
  })

  it('lets a locked period refuse the storno: nothing is marked', async () => {
    mock.setTable('dividends', dividendsTable(decidedRow({ status: 'booked', decision_entry_id: 'je-0', source_account: '2098' })))
    entries([posted('je-0', 7, '2026-05-01')])
    const locked = Object.assign(new Error('Perioden är låst'), { code: 'PERIOD_LOCKED' })
    vi.mocked(postingPort.reverseJournalEntry).mockRejectedValue(locked)
    await expect(cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).rejects.toBe(locked)
    expect(mock.payloads('dividends', 'update')).toEqual([])
  })

  it('refuses a booking in progress (no verifikat posted yet) and a cancelled dividend', async () => {
    mock.setTable('dividends', dividendsTable(decidedRow({ status: 'booked', decision_entry_id: null, updated_at: new Date().toISOString() })))
    expect(await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: true })).toMatchObject({ ok: false, code: 'DIVIDEND_STEP_IN_PROGRESS' })
    mock.setTable('dividends', dividendsTable(decidedRow({ status: 'cancelled' })))
    expect(await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: true })).toMatchObject({ ok: false, code: 'DIVIDEND_STATUS_INVALID' })
    mock.setTable('dividends', dividendsTable(null))
    expect(await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: true })).toMatchObject({ ok: false, code: 'DIVIDEND_NOT_FOUND' })
  })

  it('withdraws a ledger record ("who received") without touching its verifikat', async () => {
    mock.setTable('dividends', dividendsTable(decidedRow({ origin: 'ledger', status: 'paid', payout_entry_id: 'je-bank', paid_on: '2026-04-30' })))
    const outcome = await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { status: 'cancelled' } })
    expect(outcome.ok && !outcome.dryRun && outcome.warnings?.map((w) => w.code)).toEqual(['DIVIDEND_LEDGER_RECORD_WITHDRAWN'])
    expect(postingPort.reverseJournalEntry).not.toHaveBeenCalled()
    expect(mock.payloads('dividends', 'update')).toEqual([{ status: 'cancelled' }])
  })

  describe("the reminder after a ledger record is withdrawn: the payout waits for its recipients in its own year again", () => {
    const paidOutOn = (entry_date: string) =>
      vi.mocked(fetchEntryLines).mockResolvedValue([{ journal_entry_id: 'je-bank', account_number: '2898', debit_amount: '100000.00', journal_entries: { entry_date } }] as never)
    const recordedFor = (payment_date: string) =>
      mock.setTable('dividends', dividendsTable(decidedRow({ origin: 'ledger', status: 'paid', payout_entry_id: 'je-bank', payment_date, paid_on: payment_date })))

    it("recorded for an earlier year: the payout's year gets its reminder back, the earlier one loses its own when empty", async () => {
      recordedFor('2024-05-20')
      paidOutOn('2026-03-10')
      expect(await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: true })
      expect(vi.mocked(syncKu31Deadline).mock.calls).toEqual([[ctx, 2026, Infinity]])
      expect(vi.mocked(settleKu31Deadline).mock.calls).toEqual([[ctx, 2024]])
    })

    it("recorded for an earlier year, which keeps its own when the payout's year could not get one", async () => {
      recordedFor('2024-05-20')
      paidOutOn('2026-03-10')
      vi.mocked(syncKu31Deadline).mockResolvedValue(false)
      expect(await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: true })
      expect(settleKu31Deadline).not.toHaveBeenCalled()
    })

    it('recorded for the year it was paid out: that year only, and one somebody closed stays closed', async () => {
      recordedFor('2026-04-30')
      paidOutOn('2026-04-30')
      expect(await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: true })
      expect(vi.mocked(syncKu31Deadline).mock.calls).toEqual([[ctx, 2026, 0]])
      expect(vi.mocked(settleKu31Deadline).mock.calls).toEqual([[ctx, 2026]])
    })

    it('recorded for a payout since reversed: nothing waits for recipients, so no reminder is raised', async () => {
      recordedFor('2024-05-20')
      vi.mocked(fetchEntryLines).mockResolvedValue([] as never)
      expect(await cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).toMatchObject({ ok: true })
      expect(syncKu31Deadline).not.toHaveBeenCalled()
      expect(vi.mocked(settleKu31Deadline).mock.calls).toEqual([[ctx, 2024]])
    })

    it('withdraws nothing when the payout cannot be read', async () => {
      recordedFor('2024-05-20')
      vi.mocked(fetchEntryLines).mockRejectedValue(new Error('timeout'))
      await expect(cancelDividend(ctx, { dividend_id: DIVIDEND }, { dryRun: false })).rejects.toThrow('timeout')
      expect(mock.payloads('dividends', 'update')).toEqual([])
    })
  })
})

describe('recordLedgerDividend (who received)', () => {
  const input = {
    decided_on: '2026-04-20',
    decided_by: 'arsstamma' as const,
    paid_on: '2026-04-30',
    payout_entry_id: 'je-2898',
    recipients: [
      { party_id: ANNA, amount: 30_000 },
      { name: 'Bo Ek', amount: 20_000 },
    ],
  }

  /** The payout verifikat's 2898 line, posted on `entryDate`. */
  const payoutOn = (debit_amount: number, entryDate = '2026-04-30') => [{ journal_entry_id: 'je-2898', account_number: '2898', debit_amount, journal_entries: { entry_date: entryDate } }]

  beforeEach(() => {
    // Empty for the register's load and the verifikat taken; an id for the insert.
    mock.setTable('dividends', (chain) => (chain.some((c) => c.method === 'or' || c.method === 'order') ? { data: [] } : { data: { id: DIVIDEND } }))
  })

  it('records recipients against the 2898 payout already booked, and books nothing', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue(payoutOn(50_000) as never)
    const { ensureRegisterParty } = await import('@/lib/bolaget/people')
    vi.mocked(ensureRegisterParty).mockImplementation(async (_ctx, ref) => (ref.party_id ?? BO) as string)
    const outcome = await recordLedgerDividend(ctx, input, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { status: 'paid', total_amount: 50_000, payment_date: '2026-04-30' } })
    expect(mock.payloads('dividends', 'insert')[0]).toMatchObject({ origin: 'ledger', total_amount: 50_000, payment_date: '2026-04-30', payout_entry_id: 'je-2898' })
    expect(mock.payloads('dividends', 'update')[0]).toEqual({ status: 'paid', paid_on: '2026-04-30' })
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
    expect(vi.mocked(syncKu31Deadline).mock.calls).toEqual([[ctx, 2026, 0]])
    expect(settleKu31Deadline).not.toHaveBeenCalled()
  })

  it('refuses recipients that do not add up to the payout', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue(payoutOn(60_000) as never)
    expect(await recordLedgerDividend(ctx, input, { dryRun: true })).toMatchObject({ ok: false, code: 'DIVIDEND_RECIPIENTS_MISMATCH' })
  })

  it('refuses the same payout verifikat recorded a second time', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue(payoutOn(50_000) as never)
    mock.setTable('dividends', (chain) => (chain.some((c) => c.method === 'or') ? { data: [{ id: 'd-first', status: 'paid' }] } : { data: { id: DIVIDEND } }))
    expect(await recordLedgerDividend(ctx, input, { dryRun: false })).toMatchObject({ ok: false, code: 'DIVIDEND_ENTRY_TAKEN' })
    expect(mock.payloads('dividends', 'insert')).toEqual([])
  })

  it('answers a payout taken between the check and the insert (the unique index) as taken', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue(payoutOn(50_000) as never)
    const { ensureRegisterParty } = await import('@/lib/bolaget/people')
    vi.mocked(ensureRegisterParty).mockImplementation(async (_ctx, ref) => (ref.party_id ?? BO) as string)
    mock.setTable('dividends', (chain) =>
      chain.some((c) => c.method === 'or') ? { data: [] } : chain.some((c) => c.method === 'insert') ? { data: null, error: { code: '23505', message: 'duplicate key' } } : { data: { id: DIVIDEND } },
    )
    expect(await recordLedgerDividend(ctx, input, { dryRun: false })).toMatchObject({ ok: false, code: 'DIVIDEND_ENTRY_TAKEN' })
    expect(mock.payloads('dividend_distributions', 'insert')).toEqual([])
  })

  it('takes a payment day years before the payout: a dividend decided at the 2024 stämma and paid out in 2026 goes on KU31 for 2024', async () => {
    // Skatteverket, KU31: "Skyldighet att redovisa utdelning på KU31 följer normalt det år som utdelningen ska beskattas hos mottagaren"
    // and "För kupongbolag är utdelningen disponibel på bolagsstämmodagen om inget annat har beslutats" (IL 42 kap. 12 §).
    vi.mocked(fetchEntryLines).mockResolvedValue(payoutOn(50_000, '2026-03-10') as never)
    vi.mocked(ensureRegisterParty).mockImplementation(async (_ctx, ref) => (ref.party_id ?? BO) as string)
    const outcome = await recordLedgerDividend(ctx, { ...input, decided_on: '2024-05-20', paid_on: '2024-05-20' }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { payment_date: '2024-05-20' } })
    expect(mock.payloads('dividends', 'insert')[0]).toMatchObject({ decided_on: '2024-05-20', payment_date: '2024-05-20', payout_entry_id: 'je-2898' })
    // The register gets it now, so a KU31 ticked off before is one without it.
    expect(vi.mocked(syncKu31Deadline).mock.calls).toEqual([[ctx, 2024, Infinity]])
    // The 2026 reminder the payout raised while it waited for its recipients is removed if 2026 has nothing left.
    expect(vi.mocked(settleKu31Deadline).mock.calls).toEqual([[ctx, 2026]])
    expect(completeCapitalDeadlines).not.toHaveBeenCalled()
  })

  it("keeps the payout year's reminder when the dividend's own could not be written", async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue(payoutOn(50_000, '2026-03-10') as never)
    vi.mocked(ensureRegisterParty).mockImplementation(async (_ctx, ref) => (ref.party_id ?? BO) as string)
    vi.mocked(syncKu31Deadline).mockResolvedValue(false)
    const late = { ...input, decided_on: '2024-05-20', paid_on: '2024-05-20' }
    expect(await recordLedgerDividend(ctx, late, { dryRun: false })).toMatchObject({ ok: true })
    expect(settleKu31Deadline).not.toHaveBeenCalled()
  })

  it('keeps the reminder of the dividend\'s year as done when a KU31 has it already', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue(payoutOn(50_000, '2026-03-10') as never)
    vi.mocked(ensureRegisterParty).mockImplementation(async (_ctx, ref) => (ref.party_id ?? BO) as string)
    const filed = { ...input, decided_on: '2024-05-20', paid_on: '2024-05-20', ku31_already_filed: true }
    expect(await recordLedgerDividend(ctx, filed, { dryRun: true })).toMatchObject({ ok: true, dryRun: true })
    expect(completeCapitalDeadlines).not.toHaveBeenCalled()
    expect(await recordLedgerDividend(ctx, filed, { dryRun: false })).toMatchObject({ ok: true })
    expect(vi.mocked(completeCapitalDeadlines).mock.calls).toEqual([[ctx, 'bolaget:ku31:2024', 'submitted']])
    // Raised first: a completed reminder is never raised again.
    expect(vi.mocked(syncKu31Deadline).mock.calls).toEqual([[ctx, 2024, 0]])
    expect(vi.mocked(syncKu31Deadline).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(completeCapitalDeadlines).mock.invocationCallOrder[0]!)
    expect(vi.mocked(settleKu31Deadline).mock.calls).toEqual([[ctx, 2026]])
  })

  it('records nothing when the register cannot be read for the other dividends of that year', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue(payoutOn(50_000, '2026-03-10') as never)
    mock.setTable('dividends', (chain) => (chain.some((c) => c.method === 'order') ? { data: null, error: { message: 'timeout' } } : { data: [] }))
    await expect(recordLedgerDividend(ctx, { ...input, decided_on: '2024-05-20', paid_on: '2024-05-20', ku31_already_filed: true }, { dryRun: false })).rejects.toThrow(/timeout/)
    expect(mock.payloads('dividends', 'insert')).toEqual([])
    expect(ensureRegisterParty).not.toHaveBeenCalled()
  })

  it.each([
    { answer: false, payoutDay: '2026-03-10', since: Infinity, said: 'it is on none, paid out a later year' },
    { answer: null, payoutDay: '2026-03-10', since: Infinity, said: 'nobody was asked, paid out a later year' },
    { answer: undefined, payoutDay: '2026-03-10', since: Infinity, said: 'nothing, paid out a later year' },
    { answer: false, payoutDay: '2024-06-01', since: Infinity, said: 'it is on none, paid out the same year' },
    { answer: null, payoutDay: '2024-06-01', since: 0, said: 'nobody was asked, paid out the same year' },
    { answer: true, payoutDay: '2024-06-01', since: 0, said: 'it is on one, paid out the same year' },
  ])('opens a closed reminder of its year unless KU31 has it or had its payout to ask about ($said)', async ({ answer, payoutDay, since }) => {
    vi.mocked(fetchEntryLines).mockResolvedValue(payoutOn(50_000, payoutDay) as never)
    vi.mocked(ensureRegisterParty).mockImplementation(async (_ctx, ref) => (ref.party_id ?? BO) as string)
    expect(await recordLedgerDividend(ctx, { ...input, decided_on: '2024-05-20', paid_on: '2024-05-20', ku31_already_filed: answer }, { dryRun: false })).toMatchObject({ ok: true })
    expect(vi.mocked(syncKu31Deadline).mock.calls).toEqual([[ctx, 2024, since]])
    expect(completeCapitalDeadlines).toHaveBeenCalledTimes(answer ? 1 : 0)
  })

  it('refuses a payment day in a year after the payout verifikat, which would move the dividend to a later KU31', async () => {
    vi.mocked(fetchEntryLines).mockResolvedValue(payoutOn(50_000, '2025-12-20') as never)
    const outcome = await recordLedgerDividend(ctx, { ...input, decided_on: '2025-12-01', paid_on: '2026-01-10' }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'BOLAGET_DATES_INVALID', details: { paid_on: '2026-01-10', payout_entry_date: '2025-12-20' } })
    expect(mock.payloads('dividends', 'insert')).toEqual([])
  })
})

describe('recordLedgerPayout (who received, by the payout verifikat)', () => {
  const payoutLine = {
    journal_entry_id: 'je-pay',
    account_number: '2898',
    debit_amount: '50000.00',
    journal_entries: { id: 'je-pay', voucher_series: 'A', voucher_number: 7, entry_date: '2026-04-30', description: 'Utdelning' },
  }
  /** The payout's 2898 lines for every read, and its bank credit for the "only eget kapital credited" check (the read without debit_amount). */
  function ledgerWithPayout(lines: unknown[] = [payoutLine]) {
    vi.mocked(fetchEntryLines).mockImplementation((async (args: { lineColumns?: string }) =>
      !String(args.lineColumns).includes('debit_amount') ? [{ journal_entry_id: 'je-pay', account_number: '1930' }] : lines) as never)
  }
  /** The dividends table: `register` for the register's load, `linked` for the reads of verifikat dividends name, an id for the insert. */
  function dividends(register: unknown[] = [], linked: unknown[] = []) {
    mock.setTable('dividends', (chain) =>
      chain.some((c) => c.method === 'insert') ? { data: { id: DIVIDEND } } : chain.some((c) => c.method === 'or') ? { data: linked } : { data: register },
    )
  }

  it("previews the payout's day and the aktiebok's split, with names, and writes nothing", async () => {
    ledgerWithPayout()
    dividends()
    const outcome = await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'extra_stamma' }, { dryRun: true })
    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: {
        voucher: 'A7',
        decided_by: 'extra_stamma',
        decided_on: '2026-04-30',
        paid_on: '2026-04-30',
        total_amount: 50_000,
        recipients: [
          { party_id: ANNA, name: 'Anna Ek', share_count: 600, amount: 30_000 },
          { party_id: BO, name: 'Bo Ek', share_count: 400, amount: 20_000 },
        ],
      },
    })
    expect(mock.payloads('dividends', 'insert')).toEqual([])
  })

  it('records the recipients given against the payout, and books nothing; the payment day is the decision day when none is given', async () => {
    ledgerWithPayout()
    dividends()
    vi.mocked(ensureRegisterParty).mockImplementation(async (_ctx, ref) => ref.party_id as string)
    const outcome = await recordLedgerPayout(
      ctx,
      { payout_entry_id: 'je-pay', decided_by: 'extra_stamma', decided_on: '2026-04-20', recipients: [{ party_id: ANNA, amount: 50_000 }] },
      { dryRun: false },
    )
    // Skatteverket, KU31: "För kupongbolag är utdelningen disponibel på bolagsstämmodagen om inget annat har beslutats".
    expect(outcome).toMatchObject({ ok: true, data: { status: 'paid', total_amount: 50_000, payment_date: '2026-04-20' } })
    expect(mock.payloads('dividends', 'insert')[0]).toMatchObject({
      origin: 'ledger',
      decided_on: '2026-04-20',
      decided_by: 'extra_stamma',
      payout_entry_id: 'je-pay',
      payment_date: '2026-04-20',
    })
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  })

  it('refuses a recipient the company does not have, and a personnummer, before staging', async () => {
    ledgerWithPayout()
    dividends()
    const unknown = '00000000-0000-4000-8000-0000000b0099'
    expect(
      await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'arsstamma', recipients: [{ party_id: unknown, amount: 50_000 }] }, { dryRun: true }),
    ).toMatchObject({ ok: false, code: 'BOLAGET_PARTY_NOT_FOUND' })

    const { checkPartyRef, PartyRefError } = await import('@/lib/bolaget/people')
    vi.mocked(checkPartyRef).mockImplementationOnce(() => {
      throw new PartyRefError('BOLAGET_PERSONNUMMER_IN_APP_ONLY', 'Ett personnummer registreras bara i Accounted.')
    })
    expect(
      await recordLedgerPayout(
        ctx,
        { payout_entry_id: 'je-pay', decided_by: 'arsstamma', recipients: [{ name: 'Bo Ek', org_number: '198001011234', amount: 50_000 }] },
        { dryRun: true },
      ),
    ).toMatchObject({ ok: false, code: 'BOLAGET_PERSONNUMMER_IN_APP_ONLY' })
  })

  it('refuses a verifikat that is no posted payout on 2898', async () => {
    ledgerWithPayout([])
    dividends()
    expect(await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'arsstamma' }, { dryRun: true })).toEqual({
      ok: false,
      code: 'DIVIDEND_PAYOUT_ENTRY_INVALID',
    })
  })

  it('refuses a payout a dividend already names', async () => {
    ledgerWithPayout()
    dividends([], [{ id: 'd-first', status: 'paid', decision_entry_id: null, payout_entry_id: 'je-pay' }])
    expect(await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'arsstamma' }, { dryRun: true })).toEqual({
      ok: false,
      code: 'DIVIDEND_ENTRY_TAKEN',
    })
  })

  describe('the payment day is the day the dividend could be disposed of, never in a year after the payout (the KU31 year follows payment_date)', () => {
    const december = { ...payoutLine, journal_entries: { ...payoutLine.journal_entries, entry_date: '2025-12-20' } }

    it('refuses a payment day in the next year, which would move the payout to that year\'s KU31', async () => {
      ledgerWithPayout([december])
      dividends()
      const outcome = await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'arsstamma', decided_on: '2025-12-01', paid_on: '2026-01-10' }, { dryRun: true })
      expect(outcome).toMatchObject({ ok: false, code: 'BOLAGET_DATES_INVALID', details: { paid_on: '2026-01-10', payout_entry_date: '2025-12-20' } })
      expect((outcome as { messageSv?: string }).messageSv).toContain('KU31')
    })

    it('refuses a payment day before the decision, and takes one between the decision and the payout', async () => {
      ledgerWithPayout([december])
      dividends()
      expect(
        await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'arsstamma', decided_on: '2025-12-01', paid_on: '2025-11-30' }, { dryRun: true }),
      ).toMatchObject({ ok: false, code: 'BOLAGET_DATES_INVALID' })
      expect(
        await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'arsstamma', decided_on: '2025-12-01', paid_on: '2025-12-19' }, { dryRun: true }),
      ).toMatchObject({ ok: true, dryRun: true, preview: { decided_on: '2025-12-01', paid_on: '2025-12-19' } })
    })

    it('takes the stämma day of a dividend decided in December and paid out in January: KU31 reports it in the year it could be disposed of', async () => {
      // Skatteverket, KU31: "För kupongbolag är utdelningen disponibel på bolagsstämmodagen om inget annat har beslutats",
      // and the KU31 follows the year the recipient is taxed (IL 42 kap. 12 §: when the dividend kan disponeras).
      const january = { ...payoutLine, journal_entries: { ...payoutLine.journal_entries, entry_date: '2026-01-08' } }
      ledgerWithPayout([january])
      dividends()
      expect(
        await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'extra_stamma', decided_on: '2025-12-18', paid_on: '2025-12-18' }, { dryRun: true }),
      ).toMatchObject({ ok: true, dryRun: true, preview: { decided_on: '2025-12-18', paid_on: '2025-12-18' } })
    })

    it('takes a payment day later in the same year, and the payout\'s day when none is given', async () => {
      ledgerWithPayout([december])
      dividends()
      expect(
        await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'arsstamma', decided_on: '2025-12-01', paid_on: '2025-12-31' }, { dryRun: true }),
      ).toMatchObject({ ok: true, dryRun: true, preview: { decided_on: '2025-12-01', paid_on: '2025-12-31' } })
      expect(await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'arsstamma' }, { dryRun: true })).toMatchObject({
        ok: true,
        preview: { paid_on: '2025-12-20' },
      })
    })
  })

  describe('a recipient listed twice is refused in the dry run, before any party is registered', () => {
    const twice = async (recipients: Array<Record<string, unknown>>, dryRun = true) =>
      recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'arsstamma', recipients: recipients as never }, { dryRun })

    it('the same party twice', async () => {
      ledgerWithPayout()
      dividends()
      expect(await twice([{ party_id: ANNA, amount: 25_000 }, { party_id: ANNA, amount: 25_000 }])).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
        details: { recipient: 'Anna Ek' },
      })
    })

    it('the same new name twice, also at the approval: nothing is registered first', async () => {
      ledgerWithPayout()
      dividends()
      const list = [{ name: 'Cecilia Berg', amount: 25_000 }, { name: ' cecilia berg ', amount: 25_000 }]
      expect(await twice(list)).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
      expect(await twice(list, false)).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
      expect(ensureRegisterParty).not.toHaveBeenCalled()
      expect(mock.payloads('dividends', 'insert')).toEqual([])
    })

    it('a name the aktiebok already means next to that party', async () => {
      ledgerWithPayout()
      dividends()
      vi.mocked(loadRegisterPeople).mockResolvedValueOnce([{ id: ANNA, display_name: 'Anna Ek' }])
      expect(await twice([{ party_id: ANNA, amount: 25_000 }, { name: 'anna ek', amount: 25_000 }])).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    })

    it('the same organisationsnummer twice', async () => {
      ledgerWithPayout()
      dividends()
      expect(
        await twice([
          { name: 'Ett AB', kind: 'company', org_number: '556016-0680', amount: 25_000 },
          { name: 'Ett Aktiebolag', kind: 'company', org_number: '5560160680', amount: 25_000 },
        ]),
      ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    })

    it('stages two different people', async () => {
      ledgerWithPayout()
      dividends()
      expect(await twice([{ name: 'Cecilia Berg', amount: 25_000 }, { name: 'David Berg', amount: 25_000 }])).toMatchObject({ ok: true, dryRun: true })
    })
  })

  it('checks the amounts it records, each to the öre: a split that adds up only before rounding is refused in the dry run, not at the approval', async () => {
    ledgerWithPayout()
    dividends()
    // 50 000 kr in thirds, as an agent's own arithmetic gives it: 16 666,67 kr each once recorded, 50 000,01 kr together.
    const third = 50_000 / 3
    const recipients = [
      { party_id: ANNA, amount: third },
      { party_id: BO, amount: third },
      { name: 'Cecilia Berg', amount: third },
    ]
    const outcome = await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'arsstamma', recipients }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'DIVIDEND_RECIPIENTS_MISMATCH', details: { recipients_total: 50_000.01, payout: 50_000 } })
  })

  it('refuses a recipient whose amount rounds to 0 kr in the dry run, before anything is written', async () => {
    ledgerWithPayout()
    dividends()
    // 50 000 kr and 0,004 kr: 50 000,00 kr together once recorded, so only the öre check of each amount stops the second row.
    const recipients = [
      { party_id: ANNA, amount: 50_000 },
      { party_id: BO, amount: 0.004 },
    ]
    const outcome = await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'arsstamma', recipients }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect((outcome as { messageSv?: string }).messageSv).toContain('över noll')
    expect(mock.payloads('dividends', 'insert')).toEqual([])
  })

  it('sends a payout an unpaid dividend in the register pays to that dividend: never reported twice', async () => {
    ledgerWithPayout()
    dividends([decidedRow({ status: 'booked', decided_on: '2026-04-01', total_amount: '50000.00', decision_entry_id: 'je-d' })])
    const outcome = await recordLedgerPayout(ctx, { payout_entry_id: 'je-pay', decided_by: 'arsstamma' }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'DIVIDEND_ENTRY_TAKEN', details: { register_dividend_unpaid: true } })
    expect(mock.payloads('dividends', 'insert')).toEqual([])
  })

  it('sends the second transfer of a register dividend paid with a transfer to each holder to that dividend: never reported twice', async () => {
    const transfer = (id: string, amount: number) => ({
      journal_entry_id: id,
      account_number: '2898',
      debit_amount: String(amount),
      journal_entries: { id, voucher_series: 'A', voucher_number: id === 'je-anna' ? 7 : 8, entry_date: '2026-04-30', description: 'Utdelning' },
    })
    const lines = [transfer('je-anna', 30_000), transfer('je-bo', 20_000)]
    // The ledger as the reads filter it: one verifikat by its id, else the year's.
    vi.mocked(fetchEntryLines).mockImplementation((async (args: { lineColumns?: string; filterEntries: (q: unknown) => unknown }) => {
      let id: string | null = null
      const query: Record<string, (column: string, value: unknown) => unknown> = {}
      for (const method of ['eq', 'neq', 'not', 'gte', 'lte', 'in']) {
        query[method] = (column, value) => {
          if (method === 'eq' && column === 'id') id = String(value)
          return query
        }
      }
      args.filterEntries(query)
      const found = id ? lines.filter((l) => l.journal_entry_id === id) : lines
      return !String(args.lineColumns).includes('debit_amount') ? found.map((l) => ({ journal_entry_id: l.journal_entry_id, account_number: '1930' })) : found
    }) as never)
    // Paid, marked against Anna's transfer: the verifikat reads see it name je-anna only.
    const paid = decidedRow({ status: 'paid', decided_on: '2026-04-01', total_amount: '50000.00', decision_entry_id: 'je-d', payout_entry_id: 'je-anna', paid_on: '2026-04-30' })
    mock.setTable('dividends', (chain) => {
      const or = chain.find((c) => c.method === 'or')
      if (!or) return { data: [paid] }
      const named = /payout_entry_id\.eq\.([\w-]+)/.exec(String(or.args[0]))?.[1]
      return { data: named && named !== 'je-anna' ? [] : [paid] }
    })
    const outcome = await recordLedgerPayout(ctx, { payout_entry_id: 'je-bo', decided_by: 'arsstamma' }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'DIVIDEND_ENTRY_TAKEN', details: { register_dividend_unpaid: true } })
  })
})

describe('a dividend paid straight from eget kapital (D 2091 or 2098 / K an asset, no 2898)', () => {
  const entry = (id: string, date: string) => ({ id, voucher_series: 'B', voucher_number: Number(id.replace(/\D/g, '')) || 1, entry_date: date, description: 'Utdelning' })
  const line = (id: string, date: string, account: string, debit: number, credit: number) => ({
    journal_entry_id: id,
    account_number: account,
    debit_amount: String(debit),
    credit_amount: String(credit),
    journal_entries: entry(id, date),
  })
  // Paid in two verifikat, both straight from 2091: from the bank, and a rättelse moving a payout first booked as a placement.
  const bank = [line('je-31', '2026-05-20', '2091', 600_000, 0), line('je-31', '2026-05-20', '1930', 0, 600_000)]
  const fromPlacement = [line('je-32', '2026-05-21', '2091', 150_000, 0), line('je-32', '2026-05-21', '1880', 0, 150_000)]
  // Not payouts: the result moved within eget kapital, a decision to 2898, and a correction against a liability.
  const disposition = [line('je-60', '2026-05-01', '2098', 50_000, 0), line('je-60', '2026-05-01', '2091', 0, 50_000)]
  const decision = [line('je-61', '2026-05-02', '2098', 10_000, 0), line('je-61', '2026-05-02', '2898', 0, 10_000)]
  const correction = [line('je-62', '2026-05-03', '2091', 5_000, 0), line('je-62', '2026-05-03', '2440', 0, 5_000)]
  const all = [...bank, ...fromPlacement, ...disposition, ...decision, ...correction]

  /** The entry-line reads in the order they come: the year's 2898 lines, its 2091 and 2098 debits, every line of those verifikat. */
  function ledgerReads(...answers: unknown[][]) {
    const queue = [...answers]
    vi.mocked(fetchEntryLines).mockImplementation((async () => queue.shift() ?? []) as never)
  }
  const equityDebits = all.filter((l) => ['2091', '2098'].includes(l.account_number) && Number(l.debit_amount) > 0)

  it('offers each payout verifikat on its own, with the account it came from, and nothing that only moves eget kapital or credits a liability', async () => {
    mock.setTable('dividends', { data: [] })
    ledgerReads([], equityDebits, all)
    const payouts = await listPayoutsAwaitingRecipients(ctx, 2026)
    expect(payouts.map((p) => [p.journal_entry_id, p.voucher, p.entry_date, p.amount, p.account])).toEqual([
      ['je-31', 'B31', '2026-05-20', 600_000, '2091'],
      ['je-32', 'B32', '2026-05-21', 150_000, '2091'],
    ])
    expect(payouts[0]!.suggestion.rows.map((r) => [r.party_id, r.amount])).toEqual([[ANNA, 360_000], [BO, 240_000]])
  })

  it('reads the 2091 and 2098 debits of posted verifikat only, and never a storno, an opening balance, a year-end entry or a system entry', async () => {
    mock.setTable('dividends', { data: [] })
    ledgerReads([], equityDebits, all)
    await listPayoutsAwaitingRecipients(ctx, 2026)
    const calls = vi.mocked(fetchEntryLines).mock.calls.map((c) => c[0] as { lineColumns: string; filterEntries: (q: unknown) => unknown; filterLines?: (q: unknown) => unknown })
    const recorder = () => {
      const seen: Array<[string, unknown[]]> = []
      const q: Record<string, unknown> = {}
      for (const m of ['eq', 'gte', 'lte', 'in', 'not', 'neq', 'gt']) q[m] = (...args: unknown[]) => (seen.push([m, args]), q)
      return { q, seen }
    }
    const debitRead = recorder()
    calls[1]!.filterLines!(debitRead.q)
    expect(debitRead.seen).toEqual([['in', ['account_number', ['2098', '2091']]], ['gt', ['debit_amount', 0]]])
    const linesRead = recorder()
    calls[2]!.filterEntries(linesRead.q)
    expect(linesRead.seen).toContainEqual(['eq', ['status', 'posted']])
    expect(linesRead.seen).toContainEqual(['not', ['source_type', 'in', '(storno,opening_balance,year_end,system)']])
  })

  it('never takes a payout from eget kapital to be a dividend in the register: it is listed whatever the register holds', async () => {
    mock.setTable('dividends', { data: [decidedRow({ decided_on: '2026-05-01', total_amount: '600000.00' })] })
    ledgerReads([], equityDebits, all)
    expect((await listPayoutsAwaitingRecipients(ctx, 2026)).map((p) => p.journal_entry_id)).toEqual(['je-31', 'je-32'])

    mock.setTable('dividends', { data: [decidedRow({ decided_on: '2026-05-01', total_amount: '600000.00', status: 'booked', decision_entry_id: 'je-dec' })] })
    ledgerReads([], equityDebits, all)
    expect((await listPayoutsAwaitingRecipients(ctx, 2026)).map((p) => p.journal_entry_id)).toEqual(['je-31', 'je-32'])
  })

  it('records who received it against the verifikat, books nothing, and needs the amounts to add up to its 2091 debit', async () => {
    mock.setTable('dividends', (chain) => (chain.some((c) => c.method === 'or') ? { data: [] } : { data: { id: DIVIDEND } }))
    vi.mocked(ensureRegisterParty).mockImplementation(async (_ctx, ref) => ref.party_id as string)
    const input = { decided_on: '2026-05-20', decided_by: 'arsstamma' as const, paid_on: '2026-05-20', payout_entry_id: 'je-32', recipients: [{ party_id: ANNA, amount: 150_000 }] }

    ledgerReads([], fromPlacement)
    expect(await recordLedgerDividend(ctx, input, { dryRun: false })).toMatchObject({ ok: true, data: { status: 'paid', total_amount: 150_000 } })
    expect(mock.payloads('dividends', 'insert')[0]).toMatchObject({ origin: 'ledger', total_amount: 150_000, payout_entry_id: 'je-32' })
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()

    ledgerReads([], fromPlacement)
    expect(await recordLedgerDividend(ctx, { ...input, recipients: [{ party_id: ANNA, amount: 140_000 }] }, { dryRun: true })).toMatchObject({
      ok: false,
      code: 'DIVIDEND_RECIPIENTS_MISMATCH',
      details: { recipients_total: 140_000, payout: 150_000 },
    })
  })

  it('warns in the preview when the register already has a dividend paid that year: it may be the same money booked again', async () => {
    const paid = decidedRow({ status: 'paid', payment_date: '2026-05-20', paid_on: '2026-05-20', payout_entry_id: 'je-old' })
    mock.setTable('dividends', (chain) => (chain.some((c) => c.method === 'or') ? { data: [] } : chain.some((c) => c.method === 'order') ? { data: [paid] } : { data: { id: DIVIDEND } }))
    const input = { decided_on: '2026-05-21', decided_by: 'arsstamma' as const, paid_on: '2026-05-21', payout_entry_id: 'je-32', recipients: [{ party_id: ANNA, amount: 150_000 }] }
    ledgerReads([], fromPlacement)
    expect(await recordLedgerDividend(ctx, input, { dryRun: true })).toMatchObject({
      ok: true,
      dryRun: true,
      preview: {
        warnings: [
          'Utdelningsregistret har redan en utdelning med betalningsdag 2026. Är det här samma pengar bokförda en gång till, till exempel efter en rättelse, ska de inte anges igen: då kommer de med två gånger i KU31.',
        ],
      },
    })

    mock.setTable('dividends', (chain) => (chain.some((c) => c.method === 'or') ? { data: [] } : chain.some((c) => c.method === 'order') ? { data: [{ ...paid, payment_date: '2025-05-20' }] } : { data: { id: DIVIDEND } }))
    ledgerReads([], fromPlacement)
    expect(await recordLedgerDividend(ctx, input, { dryRun: true })).toMatchObject({ ok: true, preview: { warnings: [] } })
  })

  it('refuses a verifikat that credits a liability or only moves eget kapital: no money left the company', async () => {
    mock.setTable('dividends', (chain) => (chain.some((c) => c.method === 'or') ? { data: [] } : { data: { id: DIVIDEND } }))
    const input = { decided_on: '2026-05-01', decided_by: 'arsstamma' as const, paid_on: '2026-05-03', recipients: [{ party_id: ANNA, amount: 5_000 }] }
    ledgerReads([], correction)
    expect(await recordLedgerDividend(ctx, { ...input, payout_entry_id: 'je-62' }, { dryRun: true })).toEqual({ ok: false, code: 'DIVIDEND_PAYOUT_ENTRY_INVALID' })
    ledgerReads([], disposition)
    expect(await recordLedgerDividend(ctx, { ...input, payout_entry_id: 'je-60' }, { dryRun: true })).toEqual({ ok: false, code: 'DIVIDEND_PAYOUT_ENTRY_INVALID' })
  })

  it('takes one by its verifikat through the machine door, starting from the aktiebok split', async () => {
    mock.setTable('dividends', (chain) => (chain.some((c) => c.method === 'insert') ? { data: { id: DIVIDEND } } : { data: [] }))
    // The verifikat read for its payout, the step's list (2898 lines, 2091 and 2098 debits, the lines of those verifikat), then the record's own read of the verifikat.
    ledgerReads([], fromPlacement, [], equityDebits, all, [], fromPlacement)
    const outcome = await recordLedgerPayout(ctx, { payout_entry_id: 'je-32', decided_by: 'arsstamma' }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: true, dryRun: true, preview: { voucher: 'B32', total_amount: 150_000, paid_on: '2026-05-21' } })
  })
})
