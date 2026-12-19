/**
 * A dividend in the register paid with a transfer to each holder: two
 * payouts of 10 000 kr against 2898 pay a decision of 20 000 kr. KU31 already
 * counts them as that dividend's (payoutsAwaitingRecipients). K10 and the
 * payout step read the same ledger, through the real dividend services; only
 * the database and the aktiebok are faked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn() }))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
  getCompanyRole: vi.fn().mockResolvedValue({ ok: true, role: 'owner' }),
}))
vi.mock('@/lib/bolaget/gate', () => ({ bolagetGate: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/bolaget/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bolaget/session')>()),
  companyForPdf: vi.fn().mockResolvedValue({ name: 'Exempel AB', org_number: '5560000000' }),
}))
vi.mock('@/lib/bolaget/owner-tax/pdf', () => ({ renderK10UnderlagPdf: vi.fn().mockResolvedValue(Buffer.from('%PDF-k10')) }))
vi.mock('@/lib/operations/access', () => ({ requireCompanyAdmin: vi.fn().mockResolvedValue(null), COMPANY_ADMIN_ROLES: ['owner', 'admin'] }))
vi.mock('@/lib/bookkeeping/entry-lines', () => ({ fetchEntryLines: vi.fn() }))
vi.mock('@/lib/posting/port', () => ({ postingPort: { postJournalEntry: vi.fn(), reverseJournalEntry: vi.fn() } }))
vi.mock('@/lib/bookkeeping/engine', () => ({ findFiscalPeriod: vi.fn() }))
vi.mock('@/lib/reports/trial-balance', () => ({ generateTrialBalance: vi.fn() }))
vi.mock('@/lib/bolaget/share-register', () => ({ loadShareRegisterData: vi.fn() }))
vi.mock('@/lib/bolaget/capital/free-equity', () => ({ checkFreeEquity: vi.fn() }))
vi.mock('@/lib/bolaget/capital/deadlines', () => ({ syncKu31Deadline: vi.fn(), upsertCapitalDeadline: vi.fn(), completeCapitalDeadlines: vi.fn() }))
vi.mock('@/lib/bolaget/capital/contributions', () => ({ loadContributions: vi.fn().mockResolvedValue([]) }))
vi.mock('@/lib/bolaget/capital/repayment-reporting', () => ({ loadRegisteredRepayments: vi.fn().mockResolvedValue([]), registeredRepaymentSv: vi.fn() }))
vi.mock('@/lib/bolaget/capital/ku31', () => ({ loadKu31Settings: vi.fn().mockResolvedValue({ famansforetag: true }), companyIdentity: vi.fn() }))
vi.mock('@/lib/bolaget/people', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bolaget/people')>()),
  loadRegisterParties: vi.fn(),
  loadRegisterPeople: vi.fn(async () => []),
  ensureRegisterParty: vi.fn(),
  loadFullPersonnummer: vi.fn().mockResolvedValue(new Map()),
}))
vi.mock('@/lib/bolaget/owner-tax/payroll', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bolaget/owner-tax/payroll')>()),
  loadPayrollCashPay: vi.fn(),
}))
vi.mock('@/lib/bolaget/owner-tax/ledger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bolaget/owner-tax/ledger')>()),
  accountRangeMovement: vi.fn().mockResolvedValue(0),
  accountRangeBalance: vi.fn().mockResolvedValue(0),
}))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => '2026-12-18',
}))

const { requireAuth } = await import('@/lib/auth/require-auth')
const { getActiveCompanyId } = await import('@/lib/company/context')
const { fetchEntryLines } = await import('@/lib/bookkeeping/entry-lines')
const { loadShareRegisterData } = await import('@/lib/bolaget/share-register')
const { loadRegisterParties } = await import('@/lib/bolaget/people')
const { loadPayrollCashPay } = await import('@/lib/bolaget/owner-tax/payroll')
const { loadK10Year, k10PdfBlockedReason } = await import('@/lib/bolaget/owner-tax/k10')
const { generateK10SruFile } = await import('@/lib/bolaget/owner-tax/k10-sru')
const { payoutsAwaitingRecipients, payoutsNotCountedAsReceived, dividendPayoutCandidates, payDividend, loadDividend, loadDividends } = await import('@/lib/bolaget/capital/dividends')
const { GET: getK10Pdf } = await import('../k10/[year]/owners/[partyId]/pdf/route')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const DIV = '00000000-0000-4000-8000-0000000d0001'
const ANNA = '00000000-0000-4000-8000-0000000b0001'
const BO = '00000000-0000-4000-8000-0000000b0002'
const PARTIES = new Map([
  [ANNA, { party_id: ANNA, name: 'Anna Ek', kind: 'person', org_number: null, personnummer_masked: 'XXXXXXXX-1234', foreign_id_masked: null, birth_date: null, address: null, email: null }],
  [BO, { party_id: BO, name: 'Bo Ek', kind: 'person', org_number: null, personnummer_masked: 'XXXXXXXX-2345', foreign_id_masked: null, birth_date: null, address: null, email: null }],
])

type Line = { journal_entry_id: string; account_number: string; debit_amount: number; credit_amount: number }
type Entry = { id: string; company_id: string; status: string; source_type: string; entry_date: string; voucher_series: string; voucher_number: number; description: string; lines: Line[] }
let ledger: Entry[] = []

function entry(id: string, n: number, date: string, desc: string, rows: Array<[string, number, number]>): Entry {
  return {
    id, company_id: COMPANY, status: 'posted', source_type: 'manual', entry_date: date, voucher_series: 'A', voucher_number: n, description: desc,
    lines: rows.map(([a, d, c]) => ({ journal_entry_id: id, account_number: a, debit_amount: d, credit_amount: c })),
  }
}

/** Records the filters a query builder callback applies, to run them over the fake ledger. */
function recorder() {
  const calls: Array<{ m: string; a: unknown[] }> = []
  const proxy: unknown = new Proxy({}, { get: (_t, m) => (...a: unknown[]) => (calls.push({ m: String(m), a }), proxy) })
  return { proxy, calls }
}

function matches(row: Record<string, unknown>, calls: Array<{ m: string; a: unknown[] }>): boolean {
  return calls.every(({ m, a }) => {
    const v = row[a[0] as string]
    if (m === 'eq') return v === a[1]
    if (m === 'neq') return v !== a[1]
    if (m === 'gte') return String(v) >= String(a[1])
    if (m === 'lte') return String(v) <= String(a[1])
    if (m === 'gt') return Number(v) > Number(a[1])
    if (m === 'in') return (a[1] as unknown[]).includes(v)
    if (m === 'not' && a[1] === 'in') return !String(a[2]).replace(/[()]/g, '').split(',').includes(String(v))
    throw new Error(`unhandled filter ${m}`)
  })
}

function fakeFetchEntryLines(opts: { filterEntries: (q: unknown) => unknown; filterLines?: (q: unknown) => unknown }) {
  const entries = recorder()
  opts.filterEntries(entries.proxy)
  const lines = recorder()
  opts.filterLines?.(lines.proxy)
  const out: unknown[] = []
  for (const e of ledger.filter((x) => matches(x as never, entries.calls))) {
    for (const line of e.lines.filter((x) => matches(x as never, lines.calls))) {
      out.push({ ...line, journal_entries: { id: e.id, voucher_series: e.voucher_series, voucher_number: e.voucher_number, entry_date: e.entry_date, description: e.description } })
    }
  }
  return Promise.resolve(out)
}

let dividend: Record<string, unknown>
/** Other dividends in the register beside the one under test. */
let others: Array<Record<string, unknown>> = []
/** The register as loadDividends reads it: the latest decision first. */
const register = () => [dividend, ...others].sort((a, b) => String(b.decided_on).localeCompare(String(a.decided_on)))

function dividendsTable(chain: Array<{ method: string; args: unknown[] }>) {
  if (chain.some((c) => c.method === 'update')) return { data: [{ id: DIV }] }
  if (chain.some((c) => c.method === 'maybeSingle')) {
    const id = chain.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1]
    return { data: register().find((d) => d.id === id) ?? dividend }
  }
  const or = chain.find((c) => c.method === 'or')?.args[0] as string | undefined
  if (or && or.includes('.eq.')) {
    const id = or.split(',')[0]!.split('.eq.')[1]
    return { data: register().filter((d) => d.decision_entry_id === id || d.payout_entry_id === id) }
  }
  return { data: register() }
}

let ctx: { supabase: never; companyId: string; userId: string; log: never }

beforeEach(() => {
  vi.clearAllMocks()
  others = []
  dividend = {
    id: DIV, company_id: COMPANY, decided_on: '2026-05-01', decided_by: 'arsstamma', decision_id: null, document_id: null, origin: 'register',
    share_class_ids: null, amount_per_share: 20, total_amount: '20000.00', record_date: '2026-05-01', record_date_basis: 'decision_date',
    payment_date: '2026-05-15', source_account: '2098', prudence_confirmed: true, equity_check: {}, status: 'booked',
    decision_entry_id: 'je-dec', payout_entry_id: null, paid_on: null, note: null, created_at: '2026-05-01T10:00:00Z',
  }
  const mock = createTableMockSupabase({
    dividends: dividendsTable as never,
    dividend_distributions: { data: [
      { dividend_id: DIV, party_id: ANNA, share_count: 600, amount: 12_000, by_class: [] },
      { dividend_id: DIV, party_id: BO, share_count: 400, amount: 8_000, by_class: [] },
    ] },
    k10_owner_inputs: { data: [{ party_id: ANNA, saved_dividend_space: 0, qualified: true }, { party_id: BO, saved_dividend_space: 0, qualified: true }] },
  })
  ctx = { supabase: mock.supabase as never, companyId: COMPANY, userId: USER, log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never }
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: USER }, supabase: mock.supabase, error: null } as never)
  vi.mocked(getActiveCompanyId).mockResolvedValue(COMPANY)
  vi.mocked(fetchEntryLines).mockImplementation(fakeFetchEntryLines as never)
  vi.mocked(loadRegisterParties).mockImplementation(async (_c, ids) => new Map((ids as string[]).filter((id) => PARTIES.has(id)).map((id) => [id, PARTIES.get(id)!])) as never)
  vi.mocked(loadPayrollCashPay).mockResolvedValue({ year: 2025, total: 0, runs: 0, payments: [], opening_balances: [], opening_balance_amount: 0, board_fees: [], employees: [] } as never)
  vi.mocked(loadShareRegisterData).mockResolvedValue({
    as_of: '2025-12-31', events: [], classes: [], parties: PARTIES,
    summary: { total_shares: 1000, total_votes: 1000, classes: [], holders: [
      { party_id: ANNA, shares: 600, votes: 600, capital_pct: 60, votes_pct: 60, by_class: [], ranges: [] },
      { party_id: BO, shares: 400, votes: 400, capital_pct: 40, votes_pct: 40, by_class: [], ranges: [] },
    ] },
  } as never)
})

const pdf = () => getK10Pdf(createMockRequest('/x', { method: 'GET' }), { params: Promise.resolve({ year: '2026', partyId: ANNA }) } as never)
const DECISION = () => entry('je-dec', 1, '2026-05-01', 'Utdelningsbeslut', [['2098', 20_000, 0], ['2898', 0, 20_000]])
const PAYOUT = (id: string, n: number, date: string, amount: number) => entry(id, n, date, 'Utbetald utdelning', [['2898', amount, 0], ['1930', 0, amount]])
/** What the payout step offers to link for a dividend, read as the route reads it. */
const candidatesOf = async (id: string) =>
  (await dividendPayoutCandidates(ctx.supabase, COMPANY, (await loadDividend(ctx.supabase, COMPANY, id))!)).map((p) => p.journal_entry_id)
const DIV2 = '00000000-0000-4000-8000-0000000d0002'
/** A second dividend of 10 000 kr in the register, decided 2026-06-01. */
const SECOND = (status: string) => ({
  ...dividend, id: DIV2, decided_on: '2026-06-01', record_date: '2026-06-01', payment_date: '2026-06-10', total_amount: '10000.00', amount_per_share: 10,
  status, decision_entry_id: status === 'decided' ? null : 'je-dec2', payout_entry_id: null, created_at: '2026-06-01T10:00:00Z',
})

describe('a 20 000 kr dividend paid with two 2898 payouts of 10 000 kr', () => {
  beforeEach(() => {
    ledger = [DECISION(), PAYOUT('je-p1', 2, '2026-05-20', 10_000), PAYOUT('je-p2', 3, '2026-06-20', 10_000)]
  })

  it('K10 waits on the same payouts KU31 does: none, so the PDF and the SRU file are produced', async () => {
    expect(await payoutsAwaitingRecipients(ctx.supabase, COMPANY, 2026, await loadDividends(ctx.supabase, COMPANY))).toEqual([])
    const view = await loadK10Year(ctx as never, 2026)
    expect(view.owners.map((o) => [o.name, o.dividend_received])).toEqual([['Anna Ek', 12_000], ['Bo Ek', 8_000]])
    expect(view.unlinked_dividend_payouts).toEqual([])
    expect(k10PdfBlockedReason(view)).toBeNull()
    expect((await pdf()).status).toBe(200)
    // Past the dividend check: what stops it now is the owner's personnummer, which this test has none of.
    expect(await generateK10SruFile(ctx as never, 2026, ANNA)).toMatchObject({ ok: false, code: 'K10_SRU_NOT_READY' })
  })

  it('the payout step offers the two transfers and books no new payout of the whole dividend', async () => {
    expect(await candidatesOf(DIV)).toEqual(['je-p1', 'je-p2'])
    expect(await payDividend(ctx as never, { dividend_id: DIV, bank_account: '1930' } as never, { dryRun: true })).toMatchObject({
      ok: false,
      code: 'DIVIDEND_PAYOUT_ALREADY_BOOKED',
    })
  })

  it('once one transfer is linked, the other still pays the rest and K10 stays unblocked', async () => {
    expect(await payDividend(ctx as never, { dividend_id: DIV, journal_entry_id: 'je-p1' } as never, { dryRun: true })).toMatchObject({ ok: true })
    Object.assign(dividend, { status: 'paid', paid_on: '2026-05-20', payout_entry_id: 'je-p1' })
    expect((await loadK10Year(ctx as never, 2026)).unlinked_dividend_payouts).toEqual([])
    expect((await pdf()).status).toBe(200)
  })

  it('a payout no dividend in the register pays still blocks K10', async () => {
    ledger.push(PAYOUT('je-p3', 4, '2026-09-01', 7_000))
    const view = await loadK10Year(ctx as never, 2026)
    expect(view.unlinked_dividend_payouts.map((p) => p.journal_entry_id)).toEqual(['je-p3'])
    const res = await pdf()
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('K10_DIVIDENDS_UNLINKED')
  })

  it('a dividend only decided in the register, which K10 counts as 0 kr, leaves its payouts holding the PDF back', async () => {
    Object.assign(dividend, { status: 'decided', decision_entry_id: null })
    const view = await loadK10Year(ctx as never, 2026)
    expect(view.owners.map((o) => o.dividend_received)).toEqual([0, 0])
    expect(view.unlinked_dividend_payouts.map((p) => p.journal_entry_id)).toEqual(['je-p1', 'je-p2'])
    // KU31's recipient list does not hold them, so the reason names booking the decision too.
    expect(k10PdfBlockedReason(view)).toContain('bokför utdelningsbeslutet under Kapital om betalningen hör till en utdelning som bara är beslutad')
    expect((await pdf()).status).toBe(409)
  })

  it('the register is read in one order on every read, also for two dividends decided the same day', async () => {
    const mock = createTableMockSupabase({ dividends: { data: [] } })
    await loadDividends(mock.supabase as never, COMPANY)
    expect(mock.findCalls('dividends', 'order')).toEqual([['decided_on', { ascending: false }], ['id']])
  })

  it('a decision undone by hand on 2898 is never offered as the payout', async () => {
    ledger = [
      DECISION(),
      entry('je-undo', 2, '2026-05-10', 'Rättelse av beslut', [['2898', 10_000, 0], ['2098', 0, 10_000]]),
      PAYOUT('je-p1', 3, '2026-05-20', 10_000),
    ]
    expect(await candidatesOf(DIV)).toEqual([])
  })
})

describe('two dividends in the register paid from the same bank account', () => {
  it('the payout step offers each dividend only the transfers the matching gives it', async () => {
    others = [SECOND('booked')]
    ledger = [DECISION(), PAYOUT('je-p1', 2, '2026-05-20', 10_000), PAYOUT('je-p2', 3, '2026-06-10', 10_000), PAYOUT('je-p3', 4, '2026-06-20', 10_000)]
    expect(await candidatesOf(DIV2)).toEqual(['je-p2'])
    expect(await candidatesOf(DIV)).toEqual(['je-p1', 'je-p3'])
  })

  it('a transfer paying a dividend only decided is not counted toward a booked one: K10 waits as KU31 does', async () => {
    others = [SECOND('decided')]
    ledger = [DECISION(), PAYOUT('je-a', 2, '2026-05-20', 10_000), PAYOUT('je-c', 3, '2026-06-10', 10_000)]
    // KU31 still lacks the recipients of the half paid on the booked dividend.
    expect((await payoutsAwaitingRecipients(ctx.supabase, COMPANY, 2026, await loadDividends(ctx.supabase, COMPANY))).map((p) => p.journal_entry_id)).toEqual(['je-a'])
    const view = await loadK10Year(ctx as never, 2026)
    expect(view.unlinked_dividend_payouts.map((p) => p.journal_entry_id)).toEqual(['je-a', 'je-c'])
    expect((await pdf()).status).toBe(409)
  })
})

describe('a dividend of an earlier year paid with two transfers', () => {
  it('a payout of the whole amount in a later year, which the matching gives that dividend, still blocks that year\'s K10', async () => {
    Object.assign(dividend, { decided_on: '2025-05-01', record_date: '2025-05-01', payment_date: '2025-05-15', created_at: '2025-05-01T10:00:00Z' })
    ledger = [
      entry('je-dec', 1, '2025-05-01', 'Utdelningsbeslut', [['2098', 20_000, 0], ['2898', 0, 20_000]]),
      PAYOUT('je-p1', 2, '2025-05-20', 10_000),
      PAYOUT('je-p2', 3, '2025-06-20', 10_000),
      // A dividend booked by hand outside the register, and its payout.
      entry('je-hand', 4, '2026-05-01', 'Utdelning', [['2098', 20_000, 0], ['2898', 0, 20_000]]),
      PAYOUT('je-whole', 5, '2026-05-20', 20_000),
    ]
    const all = await loadDividends(ctx.supabase, COMPANY)
    expect(await payoutsNotCountedAsReceived(ctx.supabase, COMPANY, 2025, all)).toEqual([])
    const view = await loadK10Year(ctx as never, 2026)
    expect(view.owners.map((o) => o.dividend_received)).toEqual([0, 0])
    expect(view.unlinked_dividend_payouts.map((p) => p.journal_entry_id)).toEqual(['je-whole'])
    expect((await pdf()).status).toBe(409)
  })
})

describe('one 2898 payout of the whole 20 000 kr', () => {
  beforeEach(() => {
    ledger = [DECISION(), PAYOUT('je-whole', 2, '2026-05-20', 20_000)]
  })

  it('the payout step offers it, and K10 is produced before and after it is linked', async () => {
    expect(await candidatesOf(DIV)).toEqual(['je-whole'])
    expect((await pdf()).status).toBe(200)
    Object.assign(dividend, { status: 'paid', paid_on: '2026-05-20', payout_entry_id: 'je-whole' })
    expect((await pdf()).status).toBe(200)
  })

  it('offers the payout the matching gives it; a second one of the same amount waits for its recipients', async () => {
    ledger.push(PAYOUT('je-whole-2', 3, '2026-07-01', 20_000))
    expect(await candidatesOf(DIV)).toEqual(['je-whole'])
    expect((await payoutsAwaitingRecipients(ctx.supabase, COMPANY, 2026, await loadDividends(ctx.supabase, COMPANY))).map((p) => p.journal_entry_id)).toEqual(['je-whole-2'])
  })
})
