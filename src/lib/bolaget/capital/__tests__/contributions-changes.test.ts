/**
 * Aktieägartillskott and changes of aktiekapital with the engine boundary
 * mocked: what each verifikat hands the posting port, that it balances, and
 * that a locked period's refusal reaches the caller with nothing marked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

vi.mock('@/lib/posting/port', () => ({ postingPort: { draftJournalEntry: vi.fn(), commitJournalEntry: vi.fn() } }))
vi.mock('@/lib/bookkeeping/engine', () => ({ findFiscalPeriod: vi.fn() }))
vi.mock('@/lib/bolaget/people', () => ({
  loadRegisterParties: vi.fn().mockResolvedValue(new Map()),
  ensureRegisterParty: vi.fn(),
  checkPartyRef: vi.fn(),
  findRegisterPersonByName: vi.fn(),
}))
vi.mock('@/lib/bolaget/share-register', () => ({ registerShareEvent: vi.fn() }))
vi.mock('@/lib/bookkeeping/account-balance', () => ({ accountBalanceThrough: vi.fn() }))
vi.mock('../free-equity', () => ({ checkFreeEquity: vi.fn() }))
vi.mock('../deadlines', () => ({ upsertCapitalDeadline: vi.fn(), completeCapitalDeadlines: vi.fn() }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => '2026-10-29',
}))

const { postingPort } = await import('@/lib/posting/port')
const { findFiscalPeriod } = await import('@/lib/bookkeeping/engine')
const { ensureRegisterParty } = await import('@/lib/bolaget/people')
const { registerShareEvent } = await import('@/lib/bolaget/share-register')
const { checkFreeEquity } = await import('../free-equity')
const { upsertCapitalDeadline, completeCapitalDeadlines } = await import('../deadlines')
const { accountBalanceThrough } = await import('@/lib/bookkeeping/account-balance')
const { createShareholderContribution, removeLedgerContribution } = await import('../contributions')
const { createCapitalChange, bookCapitalChange } = await import('../capital-changes')
const { linesBalance } = await import('../postings')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const ANNA = '00000000-0000-4000-8000-0000000b0001'
const ORIGINAL = '00000000-0000-4000-8000-0000000c0c01'
const CHANGE = '00000000-0000-4000-8000-0000000cc001'

let mock: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

function lines(call = 0) {
  return vi.mocked(postingPort.draftJournalEntry).mock.calls[call]![0].input.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])
}

beforeEach(() => {
  vi.clearAllMocks()
  mock = createTableMockSupabase({
    shareholder_contributions: (chain) => ({ data: chain.some((c) => c.method === 'update') ? [{ id: 'sc-1' }] : [] }),
    capital_changes: { data: { id: CHANGE } },
    company_settings: { data: { aktiekapital: 25_000, antal_aktier: 1_000 } },
  })
  ctx = { supabase: mock.supabase as never, companyId: COMPANY, userId: USER, log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never }
  vi.mocked(findFiscalPeriod).mockResolvedValue('fp-2026')
  vi.mocked(postingPort.draftJournalEntry).mockResolvedValue({ id: 'je-1' } as never)
  vi.mocked(postingPort.commitJournalEntry).mockResolvedValue({ id: 'je-1' } as never)
  vi.mocked(ensureRegisterParty).mockResolvedValue(ANNA)
  vi.mocked(checkFreeEquity).mockResolvedValue({ exceeds: false, available: 1_000_000 } as never)
  vi.mocked(registerShareEvent).mockResolvedValue({ ok: true, dryRun: true, preview: {} })
})

describe('createShareholderContribution', () => {
  it('books a villkorat tillskott D bank / K 2093 on the utfästelse and records it', async () => {
    const outcome = await createShareholderContribution(ctx, { holder: { party_id: ANNA }, promised_on: '2026-03-01', amount: 50_000, conditional: true }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { kind: 'contribution', party_id: ANNA, amount: 50_000, journal_entry_id: 'je-1' } })
    expect(lines()).toEqual([
      ['1930', 50_000, 0],
      ['2093', 0, 50_000],
    ])
    expect(linesBalance(vi.mocked(postingPort.draftJournalEntry).mock.calls[0]![0].input.lines)).toBe(true)
    expect(vi.mocked(postingPort.draftJournalEntry).mock.calls[0]![0].input).toMatchObject({ entry_date: '2026-03-01', source_type: 'manual' })
    expect(mock.payloads('shareholder_contributions', 'insert')[0]).toMatchObject({ party_id: ANNA, kind: 'contribution', conditional: true, counter_account: '1930', status: 'registered' })
    // Named while it is a draft, then posted.
    expect(mock.payloads('shareholder_contributions', 'update')).toEqual([{ journal_entry_id: 'je-1', status: 'booked' }])
    expect(postingPort.commitJournalEntry).toHaveBeenCalledWith(expect.objectContaining({ entryId: 'je-1' }))
  })

  it('books a promised, unpaid tillskott against 1685 with a note', async () => {
    const outcome = await createShareholderContribution(ctx, { holder: { name: 'Anna Ek' }, promised_on: '2026-03-01', amount: 10_000, counter_account: '1685' }, { dryRun: false })
    expect(outcome.ok && !outcome.dryRun && outcome.warnings?.map((w) => w.code)).toEqual(['CONTRIBUTION_PROMISED'])
    expect(lines()[0]).toEqual(['1685', 10_000, 0])
  })

  it('with no account named a contribution lands on the primary bank account', async () => {
    mock.setTable('cash_accounts', { data: [{ id: 'ca', ledger_account: '1931', enabled: true, currency: 'SEK', is_primary: true, kind: 'bank' }] })
    await createShareholderContribution(ctx, { holder: { party_id: ANNA }, promised_on: '2026-03-01', amount: 50_000, conditional: true }, { dryRun: false })
    expect(lines()[0]).toEqual(['1931', 50_000, 0])
  })

  describe('repayment of a villkorat tillskott (a value transfer: ABL 17:1, 17:3)', () => {
    const tillskott = { id: ORIGINAL, party_id: ANNA, kind: 'contribution', amount: 200_000, conditional: true, status: 'booked', repays_contribution_id: null, promised_on: '2025-03-01' }
    beforeEach(() => {
      mock.setTable('shareholder_contributions', (chain) => ({ data: chain.some((c) => c.method === 'update') ? [{ id: 'sc-2' }] : [tillskott] }))
      vi.mocked(checkFreeEquity).mockResolvedValue({ basis: 'balance_sheet', adopted_on: '2026-05-01', exceeds: false, available: 1_000_000 } as never)
    })

    it('books D 2093 / K bank on the stämma decision, checked on the decision day', async () => {
      const outcome = await createShareholderContribution(ctx, { kind: 'repayment', repays_contribution_id: ORIGINAL, promised_on: '2026-10-01', amount: 20_000, decided_by: 'arsstamma', decided_on: '2026-05-01' }, { dryRun: false })
      expect(outcome).toMatchObject({ ok: true, data: { kind: 'repayment', amount: 20_000 } })
      expect(vi.mocked(checkFreeEquity).mock.calls[0]!.slice(2)).toEqual(['2026-05-01', 20_000])
      expect(lines()).toEqual([
        ['2093', 20_000, 0],
        ['1930', 0, 20_000],
      ])
      expect(mock.payloads('shareholder_contributions', 'insert')[0]).toMatchObject({ kind: 'repayment', decided_on: '2026-05-01', decided_by: 'arsstamma' })
    })

    it('refuses a repayment with no stämma decision and books nothing', async () => {
      expect(await createShareholderContribution(ctx, { kind: 'repayment', repays_contribution_id: ORIGINAL, promised_on: '2026-06-01', amount: 50_000 }, { dryRun: false }))
        .toMatchObject({ ok: false, code: 'CONTRIBUTION_REPAYMENT_DECISION_MISSING' })
      expect(await createShareholderContribution(ctx, { kind: 'repayment', repays_contribution_id: ORIGINAL, promised_on: '2026-06-01', amount: 50_000, decided_by: 'styrelse', decided_on: '2026-05-01' }, { dryRun: false }))
        .toMatchObject({ ok: false, code: 'CONTRIBUTION_REPAYMENT_DECISION_MISSING' })
      expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
      expect(checkFreeEquity).not.toHaveBeenCalled()
    })

    it('refuses a repayment above the fritt eget kapital left on the decision day, as a dividend is refused', async () => {
      vi.mocked(checkFreeEquity).mockResolvedValue({ basis: 'balance_sheet', adopted_on: '2026-05-01', amount: 150_000, available: 20_000, exceeds: true } as never)
      const outcome = await createShareholderContribution(ctx, { kind: 'repayment', repays_contribution_id: ORIGINAL, promised_on: '2026-06-01', amount: 150_000, decided_by: 'arsstamma', decided_on: '2026-05-01' }, { dryRun: false })
      expect(outcome).toMatchObject({ ok: false, code: 'CONTRIBUTION_REPAYMENT_EXCEEDS_FREE_EQUITY', details: { available: 20_000 } })
      expect(vi.mocked(checkFreeEquity).mock.calls[0]![2]).toBe('2026-05-01')
      expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
    })

    it('refuses with no balance sheet to check against, and a payment before the decision', async () => {
      vi.mocked(checkFreeEquity).mockResolvedValue({ basis: 'unavailable', exceeds: false, available: null } as never)
      expect(await createShareholderContribution(ctx, { kind: 'repayment', repays_contribution_id: ORIGINAL, promised_on: '2026-06-01', amount: 1, decided_by: 'extra_stamma', decided_on: '2026-05-01' }, { dryRun: true }))
        .toMatchObject({ ok: false, code: 'CAPITAL_EQUITY_UNCHECKED' })
      expect(await createShareholderContribution(ctx, { kind: 'repayment', repays_contribution_id: ORIGINAL, promised_on: '2026-04-01', amount: 1, decided_by: 'extra_stamma', decided_on: '2026-05-01' }, { dryRun: true }))
        .toMatchObject({ ok: false, code: 'BOLAGET_DATES_INVALID' })
    })
  })

  it('does not count a repayment whose verifikat was never posted', async () => {
    mock.setTable('shareholder_contributions', (chain) => ({
      data: chain.some((c) => c.method === 'update')
        ? [{ id: 'r2' }]
        : [
            { id: ORIGINAL, party_id: ANNA, kind: 'contribution', amount: 50_000, conditional: true, status: 'booked', repays_contribution_id: null, journal_entry_id: 'je-o' },
            { id: 'r1', party_id: ANNA, kind: 'repayment', amount: 40_000, conditional: true, status: 'booked', repays_contribution_id: ORIGINAL, journal_entry_id: 'je-d' },
          ],
    }))
    mock.setTable('journal_entries', { data: [{ id: 'je-o', status: 'posted' }, { id: 'je-d', status: 'draft' }] })
    vi.mocked(checkFreeEquity).mockResolvedValue({ basis: 'balance_sheet', adopted_on: '2026-05-01', exceeds: false, available: 1_000_000 } as never)
    expect(await createShareholderContribution(ctx, { kind: 'repayment', repays_contribution_id: ORIGINAL, promised_on: '2026-10-01', amount: 50_000, decided_by: 'arsstamma', decided_on: '2026-05-01' }, { dryRun: true })).toMatchObject({ ok: true, dryRun: true })
  })

  it('refuses to repay more than is left, or an ovillkorat tillskott', async () => {
    mock.setTable('shareholder_contributions', {
      data: [
        { id: ORIGINAL, party_id: ANNA, kind: 'contribution', amount: 50_000, conditional: true, status: 'booked', repays_contribution_id: null },
        { id: 'r1', party_id: ANNA, kind: 'repayment', amount: 40_000, conditional: true, status: 'booked', repays_contribution_id: ORIGINAL },
      ],
    })
    expect(await createShareholderContribution(ctx, { kind: 'repayment', repays_contribution_id: ORIGINAL, promised_on: '2026-10-01', amount: 20_000, decided_by: 'arsstamma', decided_on: '2026-05-01' }, { dryRun: true }))
      .toMatchObject({ ok: false, code: 'CONTRIBUTION_REPAYMENT_EXCEEDS', details: { left: 10_000 } })
    mock.setTable('shareholder_contributions', { data: [{ id: ORIGINAL, party_id: ANNA, kind: 'contribution', amount: 50_000, conditional: false, status: 'booked', repays_contribution_id: null }] })
    expect(await createShareholderContribution(ctx, { kind: 'repayment', repays_contribution_id: ORIGINAL, promised_on: '2026-10-01', amount: 1, decided_by: 'arsstamma', decided_on: '2026-05-01' }, { dryRun: true })).toMatchObject({ ok: false, code: 'CONTRIBUTION_NOT_CONDITIONAL' })
  })

  it('lets a locked period refuse the posting; what was recorded is withdrawn', async () => {
    const locked = Object.assign(new Error('Perioden är låst'), { code: 'PERIOD_LOCKED' })
    vi.mocked(postingPort.draftJournalEntry).mockRejectedValueOnce(locked)
    await expect(createShareholderContribution(ctx, { holder: { party_id: ANNA }, promised_on: '2026-03-01', amount: 1 }, { dryRun: false })).rejects.toBe(locked)
    expect(postingPort.commitJournalEntry).not.toHaveBeenCalled()
    expect(mock.payloads('shareholder_contributions', 'update')).toEqual([{ status: 'cancelled' }])
  })
})

describe('a tillskott that is in the ledger already (already_booked)', () => {
  const row = (over: Record<string, unknown>) => ({ id: ORIGINAL, party_id: ANNA, kind: 'contribution', amount: 200_000, conditional: true, status: 'booked', origin: 'ledger', journal_entry_id: null, counter_account: null, repays_contribution_id: null, promised_on: '2024-03-01', ...over })
  const holding = (...rows: Array<Record<string, unknown>>) => mock.setTable('shareholder_contributions', (chain) => ({ data: chain.some((c) => c.method === 'update') ? [{ id: 'x' }] : rows }))
  const entered = { holder: { party_id: ANNA }, promised_on: '2024-03-01', amount: 200_000, conditional: true, already_booked: true }
  const repayment = { kind: 'repayment' as const, repays_contribution_id: ORIGINAL, promised_on: '2026-10-01', amount: 40_000, decided_by: 'arsstamma' as const, decided_on: '2026-09-30' }
  beforeEach(() => {
    vi.mocked(accountBalanceThrough).mockResolvedValue(-200_000)
  })

  it('enters the register as booked with nothing posted and no account named', async () => {
    const outcome = await createShareholderContribution(ctx, entered, { dryRun: false })
    expect(outcome).toEqual({ ok: true, created: true, data: { shareholder_contribution_id: expect.any(String), kind: 'contribution', party_id: ANNA, amount: 200_000, journal_entry_id: null } })
    expect(mock.payloads('shareholder_contributions', 'insert')).toEqual([expect.objectContaining({ party_id: ANNA, amount: 200_000, conditional: true, origin: 'ledger', status: 'booked', counter_account: null })])
    expect(mock.payloads('shareholder_contributions', 'update')).toEqual([])
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  })

  it('previews no verifikat', async () => {
    expect(await createShareholderContribution(ctx, entered, { dryRun: true })).toMatchObject({ ok: true, dryRun: true, preview: { already_booked: true, lines: [], warnings: [] } })
    expect(mock.payloads('shareholder_contributions', 'insert')).toEqual([])
  })

  it('warns when the register would hold more than 2093 has, never when that cannot be read', async () => {
    vi.mocked(accountBalanceThrough).mockResolvedValue(-160_000)
    const outcome = await createShareholderContribution(ctx, entered, { dryRun: false })
    expect(outcome.ok && !outcome.dryRun && outcome.warnings?.map((w) => w.code)).toEqual(['CONTRIBUTION_ABOVE_LEDGER'])
    expect(vi.mocked(accountBalanceThrough).mock.calls[0]!.slice(1)).toEqual([COMPANY, '2093', '2026-10-29'])
    vi.mocked(accountBalanceThrough).mockResolvedValue(null)
    expect(await createShareholderContribution(ctx, entered, { dryRun: true })).toMatchObject({ preview: { warnings: [] } })
  })

  it('a repayment made before the move lowers what is left, with no equity check and nothing posted', async () => {
    holding(row({}))
    vi.mocked(accountBalanceThrough).mockResolvedValue(-160_000)
    const outcome = await createShareholderContribution(ctx, { ...repayment, already_booked: true }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { kind: 'repayment', amount: 40_000, journal_entry_id: null } })
    expect(outcome.ok && 'warnings' in outcome).toBe(false)
    expect(mock.payloads('shareholder_contributions', 'insert')[0]).toMatchObject({ kind: 'repayment', origin: 'ledger', status: 'booked', repays_contribution_id: ORIGINAL, decided_on: '2026-09-30', decided_by: 'arsstamma' })
    expect(checkFreeEquity).not.toHaveBeenCalled()
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()

    holding(row({}), row({ id: 'r1', kind: 'repayment', amount: 40_000, repays_contribution_id: ORIGINAL, promised_on: '2026-10-01' }))
    expect(await createShareholderContribution(ctx, { ...repayment, promised_on: '2026-10-20', amount: 160_001 }, { dryRun: true })).toMatchObject({ ok: false, code: 'CONTRIBUTION_REPAYMENT_EXCEEDS', details: { left: 160_000 } })
  })

  it('a repayment made before the move still names its stämma decision', async () => {
    holding(row({}))
    expect(await createShareholderContribution(ctx, { ...repayment, already_booked: true, decided_on: null }, { dryRun: true })).toMatchObject({ ok: false, code: 'CONTRIBUTION_REPAYMENT_DECISION_MISSING' })
  })

  it('is repaid like any villkorat tillskott: checked and booked', async () => {
    holding(row({}))
    vi.mocked(checkFreeEquity).mockResolvedValue({ basis: 'balance_sheet', adopted_on: '2026-09-30', exceeds: false, available: 1_000_000 } as never)
    expect(await createShareholderContribution(ctx, repayment, { dryRun: false })).toMatchObject({ ok: true, data: { journal_entry_id: 'je-1' } })
    expect(vi.mocked(checkFreeEquity).mock.calls[0]!.slice(2)).toEqual(['2026-09-30', 40_000])
    expect(lines()).toEqual([
      ['2093', 40_000, 0],
      ['1930', 0, 40_000],
    ])
  })

  it.each([true, false])('is never booked or entered a second time unseen (already_booked %s)', async (already_booked) => {
    holding(row({}))
    const preview = await createShareholderContribution(ctx, { ...entered, already_booked }, { dryRun: true })
    expect(preview).toMatchObject({ ok: true, preview: { same_booked_contribution_ids: [ORIGINAL], warnings: [expect.stringContaining('finns redan i registret'), ...(already_booked ? [expect.stringContaining('2093')] : [])] } })
    expect(await createShareholderContribution(ctx, { ...entered, already_booked }, { dryRun: false })).toMatchObject({ ok: false, code: 'CONTRIBUTION_ALREADY_BOOKED', details: { shareholder_contribution_ids: [ORIGINAL] }, messageSv: expect.stringContaining('finns redan i registret') })
    expect(mock.payloads('shareholder_contributions', 'insert')).toEqual([])
    expect(await createShareholderContribution(ctx, { ...entered, already_booked, besides_contribution_ids: [ORIGINAL] }, { dryRun: false })).toMatchObject({ ok: true })
  })

  it('booked from the register and reversed since is in it already, and is not entered beside itself', async () => {
    holding(row({ origin: 'register', journal_entry_id: 'je-o', counter_account: '1930' }))
    mock.setTable('journal_entries', { data: [{ id: 'je-o', status: 'reversed', reversed_by_id: 'je-s', voucher_series: 'A', voucher_number: 7, entry_date: '2024-03-01' }] })
    expect(await createShareholderContribution(ctx, entered, { dryRun: false })).toMatchObject({ ok: false, code: 'CONTRIBUTION_ALREADY_BOOKED', details: { shareholder_contribution_ids: [ORIGINAL] }, messageSv: expect.stringContaining('finns redan i registret') })
  })

  it('warns before a repayment when 2093 holds less than the register: one made earlier may be missing', async () => {
    holding(row({}))
    vi.mocked(accountBalanceThrough).mockResolvedValue(-160_000)
    const outcome = await createShareholderContribution(ctx, { ...repayment, amount: 200_000 }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: true, preview: { warnings: expect.arrayContaining([expect.stringContaining('lägg först in den återbetalningen')]) } })
  })

  it('is taken out of the register again, unless a repayment points at it or the register booked it', async () => {
    holding(row({}))
    expect(await removeLedgerContribution(ctx, ORIGINAL)).toEqual({ ok: true, data: { shareholder_contribution_id: ORIGINAL, status: 'cancelled' } })
    expect(mock.payloads('shareholder_contributions', 'update')).toEqual([{ status: 'cancelled' }])

    holding(row({}), row({ id: 'r1', kind: 'repayment', repays_contribution_id: ORIGINAL }))
    expect(await removeLedgerContribution(ctx, ORIGINAL)).toEqual({ ok: false, code: 'CONTRIBUTION_HAS_REPAYMENTS' })
    holding(row({ origin: 'register', journal_entry_id: 'je-o' }))
    expect(await removeLedgerContribution(ctx, ORIGINAL)).toEqual({ ok: false, code: 'CONTRIBUTION_FROZEN' })
    holding()
    expect(await removeLedgerContribution(ctx, ORIGINAL)).toEqual({ ok: false, code: 'CONTRIBUTION_NOT_FOUND' })
    expect(mock.payloads('shareholder_contributions', 'update')).toHaveLength(1)
  })
})

describe('createCapitalChange', () => {
  it('nyemission: överkurs above the kvotvärde, the allotment into the aktiebok, the 6-month deadline', async () => {
    vi.mocked(registerShareEvent).mockImplementation(async (_c, _input, { dryRun }) =>
      dryRun ? { ok: true, dryRun: true, preview: {} } : { ok: true, data: { share_register_event_id: 'ev-1', event_number: 2, kind: 'nyemission', event_date: '2026-09-01', range_start: 1001, range_end: 1100, share_class_id: 'A', from_party_id: null, to_party_id: ANNA } },
    )
    const outcome = await createCapitalChange(
      ctx,
      { kind: 'nyemission', decided_on: '2026-09-01', decided_by: 'extra_stamma', share_count: 100, price_per_share: 1_000, allotments: [{ party_id: ANNA, share_count: 100 }] },
      { dryRun: false },
    )
    expect(outcome).toMatchObject({ ok: true, data: { capital_change_id: CHANGE, share_capital_amount: 2_500, premium_amount: 97_500, share_register_event_ids: ['ev-1'] } })
    expect(vi.mocked(registerShareEvent).mock.calls.at(-1)![1]).toMatchObject({ kind: 'nyemission', event_date: '2026-09-01', to_party_id: ANNA, share_count: 100, price_total: 100_000 })
    expect(mock.payloads('capital_changes', 'insert')[0]).toMatchObject({ kind: 'nyemission', share_capital_amount: 2_500, premium_amount: 97_500, status: 'decided' })
    expect(upsertCapitalDeadline).toHaveBeenCalledWith(ctx, expect.objectContaining({ sourceKey: `bolaget:capital:${CHANGE}:registration`, dueOn: '2027-03-01' }))
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  })

  it('nyemission: the överkurs goes to the fri överkursfond unless the decision puts part of it in the bunden', async () => {
    const base = { kind: 'nyemission' as const, decided_on: '2026-09-01', decided_by: 'extra_stamma' as const, share_count: 100, price_per_share: 1_000 }
    expect(await createCapitalChange(ctx, base, { dryRun: true })).toMatchObject({ ok: true, preview: { premium_amount: 97_500, premium_bound_amount: 0 } })
    await createCapitalChange(ctx, { ...base, premium_bound_amount: 40_000 }, { dryRun: false })
    expect(mock.payloads('capital_changes', 'insert')[0]).toMatchObject({ premium_amount: 97_500, premium_bound_amount: 40_000 })
    expect(await createCapitalChange(ctx, { ...base, premium_bound_amount: 97_500.01 }, { dryRun: true })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(await createCapitalChange(ctx, { kind: 'fondemission', decided_on: '2026-09-01', decided_by: 'arsstamma', share_count: 0, share_capital_amount: 100, premium_bound_amount: 1 }, { dryRun: true }))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
  })

  describe('a nyemission the board decided (ABL 13:31-32, 13:35)', () => {
    const board = { kind: 'nyemission' as const, decided_on: '2026-09-01', decided_by: 'styrelse' as const, share_count: 100, price_per_share: 1_000, allotments: [{ party_id: ANNA, share_count: 100 }] }

    it('enters nothing in the aktiebok before the stämma approved it', async () => {
      expect(await createCapitalChange(ctx, board, { dryRun: false })).toMatchObject({ ok: false, code: 'CAPITAL_BOARD_APPROVAL_MISSING' })
      expect(registerShareEvent).not.toHaveBeenCalled()
      expect(mock.payloads('capital_changes', 'insert')).toEqual([])
    })

    it('records it without the allotment, with a warning, until the approval', async () => {
      const { allotments: _none, ...withoutAllotment } = board
      const outcome = await createCapitalChange(ctx, withoutAllotment, { dryRun: false })
      expect(outcome.ok && !outcome.dryRun && outcome.warnings?.map((w) => w.code)).toContain('CAPITAL_BOARD_DECISION')
      expect(mock.payloads('capital_changes', 'insert')[0]).toMatchObject({ decided_by: 'styrelse', stamma_approved_on: null, allotments: [] })
    })

    it('enters the allotment once approved, dated the approval when it came after the decision, never before it', async () => {
      vi.mocked(registerShareEvent).mockImplementation(async (_c, _input, { dryRun }) =>
        dryRun ? { ok: true, dryRun: true, preview: {} } : { ok: true, data: { share_register_event_id: 'ev-1', event_number: 2, kind: 'nyemission', event_date: '2026-09-20', range_start: 1001, range_end: 1100, share_class_id: 'A', from_party_id: null, to_party_id: ANNA } },
      )
      await createCapitalChange(ctx, { ...board, stamma_approved_on: '2026-09-20' }, { dryRun: false })
      expect(vi.mocked(registerShareEvent).mock.calls.at(-1)![1]).toMatchObject({ kind: 'nyemission', event_date: '2026-09-20' })
      expect(mock.payloads('capital_changes', 'insert')[0]).toMatchObject({ stamma_approved_on: '2026-09-20' })
      expect(await createCapitalChange(ctx, { ...board, stamma_approved_on: '2026-09-20', allotted_on: '2026-09-05' }, { dryRun: true }))
        .toMatchObject({ ok: false, code: 'CAPITAL_BOARD_APPROVAL_MISSING' })
    })

    it('under an authorisation given before the decision, enters the allotment on the decision day', async () => {
      await createCapitalChange(ctx, { ...board, stamma_approved_on: '2026-05-01' }, { dryRun: true })
      expect(vi.mocked(registerShareEvent).mock.calls.at(-1)![1]).toMatchObject({ event_date: '2026-09-01' })
    })
  })

  it('refuses an allotment that does not add up, and a price below the kvotvärde', async () => {
    expect(await createCapitalChange(ctx, { kind: 'nyemission', decided_on: '2026-09-01', decided_by: 'extra_stamma', share_count: 100, price_per_share: 1_000, allotments: [{ party_id: ANNA, share_count: 99 }] }, { dryRun: true }))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(await createCapitalChange(ctx, { kind: 'nyemission', decided_on: '2026-09-01', decided_by: 'extra_stamma', share_count: 100, price_per_share: 10 }, { dryRun: true }))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
  })

  it('minskning: the 4-month filing deadline and the notice to the holders', async () => {
    await createCapitalChange(ctx, { kind: 'minskning', decided_on: '2026-06-30', decided_by: 'extra_stamma', share_count: 100, purpose: 'aterbetalning' }, { dryRun: false })
    expect(mock.payloads('capital_changes', 'insert')[0]).toMatchObject({ kind: 'minskning', share_capital_amount: 2_500, purpose: 'aterbetalning', target_account: '2890' })
    const keys = vi.mocked(upsertCapitalDeadline).mock.calls.map(([, d]) => [d.sourceKey.split(':').pop(), d.dueOn])
    expect(keys).toEqual([
      ['registration', '2026-10-30'],
      ['notice', '2026-07-07'],
    ])
  })

  it("minskning för återbetalning: warns that KU31 or KU32 and the K10 lines are not made for it, quoting Skatteverket's rule", async () => {
    // Without indragning (only the kvotvärde is lowered): utdelning, KU31.
    const kvot = await createCapitalChange(ctx, { kind: 'minskning', decided_on: '2026-06-30', decided_by: 'extra_stamma', share_count: 0, share_capital_amount: 5_000, purpose: 'aterbetalning' }, { dryRun: false })
    const w = kvot.ok && !kvot.dryRun ? kvot.warnings?.find((x) => x.code === 'CAPITAL_REPAYMENT_NOT_REPORTED') : undefined
    expect(w?.message_sv).toContain('Skatteverket: "Utdelning inkluderar även utbetalning till aktieägarna vid minskning av aktiekapitalet')
    expect(w?.message_sv).toContain('Den hör alltså till KU31 och till ägarnas K10, men Accounted tar ännu inte med den där')
    expect(w?.message_en).toContain('KU31')
    // With indragning: inlösen, KU32; the preview says it before anything is saved.
    const drawn = await createCapitalChange(ctx, { kind: 'minskning', decided_on: '2026-06-30', decided_by: 'extra_stamma', share_count: 100, purpose: 'aterbetalning' }, { dryRun: true })
    const previewWarnings = drawn.ok && drawn.dryRun ? (drawn.preview.warnings as string[]) : []
    expect(previewWarnings.some((t) => t.includes('"Till avyttring räknas även inlösen av delägarrätter och fordringsrätter."') && t.includes('KU32'))).toBe(true)
    // A minskning that covers a loss pays nobody: no such warning.
    const loss = await createCapitalChange(ctx, { kind: 'minskning', decided_on: '2026-06-30', decided_by: 'extra_stamma', share_count: 0, share_capital_amount: 5_000, purpose: 'forlusttackning' }, { dryRun: false })
    expect(loss.ok && !loss.dryRun ? (loss.warnings ?? []).map((x) => x.code) : ['refused']).not.toContain('CAPITAL_REPAYMENT_NOT_REPORTED')
  })
})

describe('bookCapitalChange', () => {
  const nyemission = (over: Record<string, unknown> = {}) => ({
    id: CHANGE,
    kind: 'nyemission',
    decided_on: '2026-09-01',
    decided_by: 'extra_stamma',
    share_count: 100,
    share_capital_amount: '2500.00',
    premium_amount: '97500.00',
    price_per_share: 1000,
    source_account: null,
    purpose: null,
    target_account: null,
    allotments: [],
    registered_on: null,
    payment_entry_id: null,
    registration_entry_id: null,
    status: 'decided',
    ...over,
  })

  it('with no account named the payment lands on the primary bank account', async () => {
    mock.setTable('cash_accounts', { data: [{ id: 'ca', ledger_account: '1931', enabled: true, currency: 'SEK', is_primary: true, kind: 'bank' }] })
    mock.setTable('capital_changes', (chain) => (chain.some((c) => c.method === 'update') ? { data: [{ id: CHANGE }] } : { data: nyemission() }))
    await bookCapitalChange(ctx, { capital_change_id: CHANGE, step: 'payment', date: '2026-09-10' }, { dryRun: false })
    expect(lines()[0]?.[0]).toBe('1931')
  })

  it('books the payment D bank / K 2082 + 2097, then the registration D 2082 / K 2081', async () => {
    mock.setTable('capital_changes', (chain) => (chain.some((c) => c.method === 'update') ? { data: [{ id: CHANGE }] } : { data: nyemission() }))
    expect(await bookCapitalChange(ctx, { capital_change_id: CHANGE, step: 'payment', date: '2026-09-10' }, { dryRun: false })).toMatchObject({ ok: true, data: { step: 'payment', journal_entry_id: 'je-1' } })
    expect(lines(0)).toEqual([
      ['1930', 100_000, 0],
      ['2082', 0, 2_500],
      ['2097', 0, 97_500],
    ])
    mock.setTable('capital_changes', (chain) => (chain.some((c) => c.method === 'update') ? { data: [{ id: CHANGE }] } : { data: nyemission({ payment_entry_id: 'je-1' }) }))
    expect(await bookCapitalChange(ctx, { capital_change_id: CHANGE, step: 'registration', date: '2026-10-01' }, { dryRun: false })).toMatchObject({ ok: true, data: { step: 'registration', status: 'registered' } })
    expect(lines(1)).toEqual([
      ['2082', 2_500, 0],
      ['2081', 0, 2_500],
    ])
    // Each step claimed, then its draft named with the claim cleared, before it is posted.
    expect(mock.payloads('capital_changes', 'update')).toEqual([
      { booking_claim: 'payment' },
      { payment_entry_id: 'je-1', booking_claim: null },
      { booking_claim: 'registration' },
      { registration_entry_id: 'je-1', registered_on: '2026-10-01', status: 'registered', booking_claim: null },
    ])
    expect(completeCapitalDeadlines).toHaveBeenCalledWith(ctx, `bolaget:capital:${CHANGE}:registration`)
  })

  it('books the bunden part of the överkurs on 2087 and the rest on 2097', async () => {
    mock.setTable('capital_changes', (chain) => (chain.some((c) => c.method === 'update') ? { data: [{ id: CHANGE }] } : { data: nyemission({ premium_bound_amount: '40000.00' }) }))
    await bookCapitalChange(ctx, { capital_change_id: CHANGE, step: 'payment', date: '2026-09-10', bank_account: '1930' }, { dryRun: false })
    expect(lines(0)).toEqual([
      ['1930', 100_000, 0],
      ['2082', 0, 2_500],
      ['2087', 0, 40_000],
      ['2097', 0, 57_500],
    ])
  })

  it('refuses a registration before the payment (ABL 13:28)', async () => {
    mock.setTable('capital_changes', { data: nyemission() })
    expect(await bookCapitalChange(ctx, { capital_change_id: CHANGE, step: 'registration', date: '2026-10-01' }, { dryRun: false })).toMatchObject({ ok: false, code: 'CAPITAL_CHANGE_NOT_PAID' })
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
  })

  it('books a fondemission from the fund and a minskning out of 2081', async () => {
    mock.setTable('capital_changes', (chain) => (chain.some((c) => c.method === 'update') ? { data: [{ id: CHANGE }] } : { data: nyemission({ kind: 'fondemission', premium_amount: 0, source_account: '2097' }) }))
    await bookCapitalChange(ctx, { capital_change_id: CHANGE, step: 'registration', date: '2026-10-01' }, { dryRun: false })
    expect(lines(0)).toEqual([
      ['2097', 2_500, 0],
      ['2081', 0, 2_500],
    ])
    mock.setTable('capital_changes', (chain) => (chain.some((c) => c.method === 'update') ? { data: [{ id: CHANGE }] } : { data: nyemission({ kind: 'minskning', premium_amount: 0, purpose: 'forlusttackning', target_account: '2091' }) }))
    await bookCapitalChange(ctx, { capital_change_id: CHANGE, step: 'registration', date: '2026-10-01' }, { dryRun: false })
    expect(lines(1)).toEqual([
      ['2081', 2_500, 0],
      ['2091', 0, 2_500],
    ])
  })

  it('the registration of a minskning för återbetalning warns that KU31 or KU32 and K10 are not made for it', async () => {
    const repayment = nyemission({ kind: 'minskning', share_count: 0, premium_amount: 0, purpose: 'aterbetalning', target_account: '2890' })
    mock.setTable('capital_changes', (chain) => (chain.some((c) => c.method === 'update') ? { data: [{ id: CHANGE }] } : { data: repayment }))
    const preview = await bookCapitalChange(ctx, { capital_change_id: CHANGE, step: 'registration', date: '2026-10-01' }, { dryRun: true })
    expect(preview.ok && preview.dryRun ? preview.preview.warnings : null).toEqual([expect.stringContaining('KU31')])
    const booked = await bookCapitalChange(ctx, { capital_change_id: CHANGE, step: 'registration', date: '2026-10-01' }, { dryRun: false })
    expect(booked).toMatchObject({ ok: true, data: { status: 'registered' }, warnings: [{ code: 'CAPITAL_REPAYMENT_NOT_REPORTED' }] })
    expect(lines(0)).toEqual([
      ['2081', 2_500, 0],
      ['2890', 0, 2_500],
    ])
  })

  it('lets a locked period refuse the registration; the change stays decided', async () => {
    mock.setTable('capital_changes', (chain) => (chain.some((c) => c.method === 'update') ? { data: [{ id: CHANGE }] } : { data: nyemission({ payment_entry_id: 'je-0' }) }))
    const locked = Object.assign(new Error('Perioden är låst'), { code: 'PERIOD_LOCKED' })
    vi.mocked(postingPort.draftJournalEntry).mockRejectedValueOnce(locked)
    await expect(bookCapitalChange(ctx, { capital_change_id: CHANGE, step: 'registration', date: '2026-10-01' }, { dryRun: false })).rejects.toBe(locked)
    // Claimed, then released; no verifikat id and no registration written.
    expect(mock.payloads('capital_changes', 'update')).toEqual([{ booking_claim: 'registration' }, { registration_entry_id: null, registered_on: null, status: 'decided', booking_claim: null }])
  })

  it('posts nothing when another approval claimed the step first (two concurrent approvals)', async () => {
    mock.setTable('capital_changes', (chain) => (chain.some((c) => c.method === 'update') ? { data: [] } : { data: nyemission() }))
    expect(await bookCapitalChange(ctx, { capital_change_id: CHANGE, step: 'payment', date: '2026-09-10', bank_account: '1930' }, { dryRun: false }))
      .toMatchObject({ ok: false, code: 'CAPITAL_CHANGE_STATUS_INVALID' })
    expect(postingPort.draftJournalEntry).not.toHaveBeenCalled()
    const claim = mock.findCalls('capital_changes', 'is').map((args) => args[0])
    expect(claim).toEqual(['booking_claim', 'payment_entry_id'])
  })
})
