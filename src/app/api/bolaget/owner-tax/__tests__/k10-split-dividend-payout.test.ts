/**
 * Which 2898 payouts the K10 underlag waits for, and which ones the payout
 * step offers, over whole books: the real dividend, matching and K10 services
 * and the real K10 PDF route read the rows below. Only the people, the
 * aktiebok and the payroll are faked; Anna and Bo hold half the shares each.
 *
 * A K10 that lacks a dividend is a wrong tax return, worse than one wait too
 * many. So a payout is waited for unless a dividend in the register accounts
 * for it and no other dividend could be behind it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createRowsMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn() }))
vi.mock('@/lib/bolaget/gate', () => ({ bolagetGate: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/bolaget/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bolaget/session')>()),
  companyForPdf: vi.fn().mockResolvedValue({ name: 'Exempel AB', org_number: '5560000000' }),
}))
vi.mock('@/lib/bolaget/owner-tax/pdf', () => ({ renderK10UnderlagPdf: vi.fn().mockResolvedValue(Buffer.from('%PDF-k10')) }))
vi.mock('@/lib/operations/access', () => ({ requireCompanyAdmin: vi.fn().mockResolvedValue(null), COMPANY_ADMIN_ROLES: ['owner', 'admin'] }))
vi.mock('@/lib/bolaget/share-register', () => ({ loadShareRegisterData: vi.fn() }))
vi.mock('@/lib/bolaget/capital/contributions', () => ({ loadContributions: vi.fn().mockResolvedValue([]) }))
vi.mock('@/lib/bolaget/capital/repayment-reporting', () => ({ loadRegisteredRepayments: vi.fn().mockResolvedValue([]), registeredRepaymentSv: vi.fn() }))
vi.mock('@/lib/bolaget/capital/ku31', () => ({
  loadKu31Settings: vi.fn().mockResolvedValue({ famansforetag: true }),
  companyIdentity: vi.fn().mockResolvedValue({ name: 'Exempel AB', org_number: '5560000000' }),
}))
vi.mock('@/lib/bolaget/people', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bolaget/people')>()),
  loadRegisterParties: vi.fn(),
  loadFullPersonnummer: vi.fn(async (_companyId: string, ids: string[]) => new Map(ids.map((id) => [id, '19840601-2388']))),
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
  todayIsoStockholm: () => '2027-02-10',
}))

const { requireAuth } = await import('@/lib/auth/require-auth')
const { getActiveCompanyId } = await import('@/lib/company/context')
const { loadShareRegisterData } = await import('@/lib/bolaget/share-register')
const { loadRegisterParties } = await import('@/lib/bolaget/people')
const { loadPayrollCashPay } = await import('@/lib/bolaget/owner-tax/payroll')
const { loadK10Year, k10PdfBlockedReason } = await import('@/lib/bolaget/owner-tax/k10')
const { generateK10SruFile } = await import('@/lib/bolaget/owner-tax/k10-sru')
const { payoutsAwaitingRecipients, dividendPayoutCandidates, payDividend, loadDividends } = await import('@/lib/bolaget/capital/dividends')
const { GET: getK10Pdf } = await import('../k10/[year]/owners/[partyId]/pdf/route')

const YEAR = 2026
const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const ANNA = '00000000-0000-4000-8000-0000000b0001'
const BO = '00000000-0000-4000-8000-0000000b0002'
const PARTIES = new Map([[ANNA, 'Anna Ek'], [BO, 'Bo Ek']].map(([party_id, name]) => [
  party_id!,
  { party_id: party_id!, name: name!, kind: 'person', org_number: null, personnummer_masked: 'XXXXXXXX-2388', foreign_id_masked: null, birth_date: null, address: null, email: null },
]))

type Line = [account: string, debit: number, credit: number]
interface Verifikat { id: string; day: string; lines: Line[]; status?: string; source_type?: string }
const verifikat = (id: string, day: string, lines: Line[], over: Partial<Verifikat> = {}): Verifikat => ({ id, day, lines, ...over })
/** A dividend decided: D 2098 / K 2898. */
const decided = (id: string, day: string, amount: number) => verifikat(id, day, [['2098', amount, 0], ['2898', 0, amount]])
/** A dividend paid out, as the bank feed books it: D 2898 / K 1930. */
const paid = (id: string, day: string, amount: number) => verifikat(id, day, [['2898', amount, 0], ['1930', 0, amount]])

/** A dividend in the register; `payable` is its betalningsdag, the decision day unless given. */
interface Registered { id: string; day: string; total: number; status: 'decided' | 'booked' | 'paid' | 'cancelled'; payable?: string; decision?: string; payout?: string; origin?: 'ledger' }
interface Books { ledger: Verifikat[]; register: Registered[] }

/** Another company's books, in the same tables: none of it is ever read. */
const OTHER_COMPANY = '00000000-0000-4000-8000-00000000c002'
const ELSEWHERE = [decided('their decision', '2026-03-02', 700_000), paid('their payout', '2026-03-03', 300_000)]

function open({ ledger, register }: Books) {
  const entries = [...ledger.map((v) => ({ ...v, company_id: COMPANY })), ...ELSEWHERE.map((v) => ({ ...v, company_id: OTHER_COMPANY }))]
  const { supabase } = createRowsMockSupabase({
    dividends: register.map((d) => ({
      id: d.id, company_id: COMPANY, decided_on: d.day, decided_by: 'arsstamma', decision_id: null, document_id: null, origin: d.origin ?? 'register',
      share_class_ids: null, amount_per_share: null, total_amount: d.total, record_date: d.day, record_date_basis: 'decision_date', payment_date: d.payable ?? d.day,
      source_account: '2098', prudence_confirmed: true, equity_check: {}, status: d.status, decision_entry_id: d.decision ?? null, payout_entry_id: d.payout ?? null,
      paid_on: d.status === 'paid' ? (d.payable ?? d.day) : null, note: null, created_at: `${d.day}T10:00:00Z`,
    })),
    dividend_distributions: register.flatMap((d) => [ANNA, BO].map((party_id) => ({ company_id: COMPANY, dividend_id: d.id, party_id, share_count: 500, amount: d.total / 2, by_class: [] }))),
    journal_entries: entries.map((v, i) => ({ id: v.id, company_id: v.company_id, entry_date: v.day, status: v.status ?? 'posted', source_type: v.source_type ?? 'manual', voucher_series: 'A', voucher_number: i + 1, description: v.id })),
    journal_entry_lines: entries.flatMap((v) => v.lines.map(([account_number, debit_amount, credit_amount], i) => ({ id: `${v.id}-${i}`, journal_entry_id: v.id, account_number, debit_amount, credit_amount }))),
    k10_owner_inputs: [ANNA, BO].map((party_id) => ({ company_id: COMPANY, income_year: YEAR, party_id, saved_dividend_space: 0, qualified: true })),
  })
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: USER }, supabase, error: null } as never)
  const ctx = { supabase: supabase as never, companyId: COMPANY, userId: USER, log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never }
  const dividends = () => loadDividends(ctx.supabase, COMPANY)
  return {
    dividends,
    k10: () => loadK10Year(ctx as never, YEAR),
    pdf: () => getK10Pdf(createMockRequest('/x', { method: 'GET' }), { params: Promise.resolve({ year: String(YEAR), partyId: ANNA }) } as never),
    sru: () => generateK10SruFile(ctx as never, YEAR, ANNA),
    /** The payouts KU31 still lacks the recipients of. */
    ku31: async () => (await payoutsAwaitingRecipients(ctx.supabase, COMPANY, YEAR, await dividends())).map((p) => p.journal_entry_id),
    /** The payouts the payout step offers to link to a dividend. */
    offers: async (id: string) => (await dividendPayoutCandidates(ctx.supabase, COMPANY, (await dividends()).find((d) => d.id === id)!)).map((p) => p.journal_entry_id),
    /** A new payout of a dividend, as the step previews it. */
    payNew: (id: string) => payDividend(ctx as never, { dividend_id: id, bank_account: '1930' } as never, { dryRun: true }),
    /** A dividend marked paid with a payout already in the ledger, as the step previews it. */
    link: (id: string, journal_entry_id: string) => payDividend(ctx as never, { dividend_id: id, journal_entry_id } as never, { dryRun: true }),
  }
}

beforeEach(() => {
  vi.mocked(getActiveCompanyId).mockResolvedValue(COMPANY)
  vi.mocked(loadRegisterParties).mockImplementation(async (_c, ids) => new Map((ids as string[]).filter((id) => PARTIES.has(id)).map((id) => [id, PARTIES.get(id)!])) as never)
  vi.mocked(loadPayrollCashPay).mockResolvedValue({ year: YEAR - 1, total: 0, runs: 0, payments: [], opening_balances: [], opening_balance_amount: 0, board_fees: [], employees: [] } as never)
  vi.mocked(loadShareRegisterData).mockResolvedValue({
    as_of: `${YEAR - 1}-12-31`, events: [], classes: [], parties: PARTIES,
    summary: { total_shares: 1000, total_votes: 1000, classes: [], holders: [ANNA, BO].map((party_id) => ({ party_id, shares: 500, votes: 500, capital_pct: 50, votes_pct: 50, by_class: [], ranges: [] })) },
  } as never)
})

/** K10 over the books: the payouts it waits for, with the PDF and the SRU file held back by them, and what each owner has received. */
async function expectK10(books: ReturnType<typeof open>, waits: string[], each: number) {
  const view = await books.k10()
  expect(view.unlinked_dividend_payouts.map((p) => p.journal_entry_id)).toEqual(waits)
  expect(view.owners.map((o) => o.dividend_received)).toEqual([each, each])
  expect((await books.pdf()).status).toBe(waits.length === 0 ? 200 : 409)
  expect(await books.sru()).toMatchObject(waits.length === 0 ? { ok: true } : { ok: false, code: 'K10_DIVIDENDS_UNLINKED' })
}

const DECISION = decided('decision', '2026-05-01', 20_000)
const TRANSFERS = [paid('anna', '2026-05-20', 10_000), paid('bo', '2026-06-20', 10_000)]
const DIVIDEND: Registered = { id: 'd', day: '2026-05-01', total: 20_000, status: 'booked', decision: 'decision' }

describe('a dividend in the register paid with a transfer to each holder', () => {
  it('holds nothing back, and the payout step offers the transfers instead of paying it again', async () => {
    const books = open({ ledger: [DECISION, ...TRANSFERS], register: [DIVIDEND] })
    await expectK10(books, [], 10_000)
    expect(await books.ku31()).toEqual([])
    expect(await books.offers('d')).toEqual(['anna', 'bo'])
    expect(await books.payNew('d')).toMatchObject({ ok: false, code: 'DIVIDEND_PAYOUT_ALREADY_BOOKED', messageSv: expect.stringContaining('räcker det med ett') })
    expect(await books.link('d', 'anna')).toMatchObject({ ok: true })
  })

  it('marked paid with one of them, the other still pays the rest', async () => {
    await expectK10(open({ ledger: [DECISION, ...TRANSFERS], register: [{ ...DIVIDEND, status: 'paid', payout: 'anna' }] }), [], 10_000)
  })

  it('marked paid with a transfer reversed since, the other is waited for until the transfer is booked again', async () => {
    const reversed = [{ ...paid('anna', '2026-05-20', 10_000), status: 'reversed' }, verifikat('storno', '2026-05-25', [['1930', 10_000, 0], ['2898', 0, 10_000]], { source_type: 'storno' }), paid('bo', '2026-06-20', 10_000)]
    const register: Registered[] = [{ ...DIVIDEND, status: 'paid', payout: 'anna' }]
    await expectK10(open({ ledger: [DECISION, ...reversed], register }), ['bo'], 10_000)
    await expectK10(open({ ledger: [DECISION, ...reversed, paid('anna again', '2026-07-01', 10_000)], register }), [], 10_000)
  })

  it('a payout beside them that no dividend accounts for is waited for, alone', async () => {
    const books = open({ ledger: [DECISION, ...TRANSFERS, paid('other', '2026-09-01', 7_000)], register: [DIVIDEND] })
    await expectK10(books, ['other'], 10_000)
    expect(await books.ku31()).toEqual(['other'])
  })

  it('only decided in the register, it is 0 kr in K10, so its transfers are waited for', async () => {
    await expectK10(open({ ledger: TRANSFERS, register: [{ ...DIVIDEND, status: 'decided', decision: undefined }] }), ['anna', 'bo'], 0)
  })

  it('to more holders than a set is searched for: all of them together pay it, or all of them wait', async () => {
    const transfers = Array.from({ length: 16 }, (_, i) => paid(`h${String(i + 1).padStart(2, '0')}`, '2026-05-20', 1_250))
    const ids = transfers.map((v) => v.id)
    const books = open({ ledger: [DECISION, ...transfers], register: [DIVIDEND] })
    await expectK10(books, [], 10_000)
    expect(await books.ku31()).toEqual([])
    expect(await books.offers('d')).toEqual(ids)
    await expectK10(open({ ledger: [DECISION, ...transfers, paid('h17', '2026-05-21', 1_250)], register: [DIVIDEND] }), [...ids, 'h17'], 10_000)
  })

  it.each<{ beside: string; ledger: Verifikat[]; register: Registered[] }>([
    { beside: 'one of 2024 left unpaid on 2898', ledger: [decided('left', '2024-05-01', 500_000)], register: [] },
    { beside: 'one decided and paid by hand last year, the same day', ledger: [paid('1 paid', '2025-06-01', 30_000), decided('2 decided', '2025-06-01', 30_000)], register: [] },
    {
      beside: 'one of December entered from the ledger',
      ledger: [decided('december', '2025-12-15', 40_000), paid('january', '2026-01-10', 40_000)],
      register: [{ id: 'l', day: '2025-12-15', total: 40_000, status: 'paid', payout: 'january', origin: 'ledger' }],
    },
    {
      beside: 'one of December for as much, booked and unpaid: it is in its own year whichever of the two they pay',
      ledger: [decided('december', '2025-12-15', 20_000)],
      register: [{ id: 'b', day: '2025-12-15', total: 20_000, status: 'booked', decision: 'december' }],
    },
    { beside: 'one of last year only decided', ledger: [], register: [{ id: 'stale', day: '2025-03-01', total: 8_000, status: 'decided' }] },
    {
      beside: 'a decision booked wrong and reversed',
      ledger: [{ ...decided('wrong', '2026-03-01', 9_000), status: 'reversed' }, verifikat('undone', '2026-03-02', [['2898', 9_000, 0], ['2098', 0, 9_000]], { source_type: 'storno' })],
      register: [],
    },
    {
      beside: 'a payout booked wrong and reversed',
      ledger: [{ ...paid('wrong', '2026-05-10', 10_000), status: 'reversed' }, verifikat('undone', '2026-05-11', [['1930', 10_000, 0], ['2898', 0, 10_000]], { source_type: 'storno' })],
      register: [],
    },
  ])('holds nothing back beside $beside', async ({ ledger, register }) => {
    await expectK10(open({ ledger: [...ledger, DECISION, ...TRANSFERS], register: [DIVIDEND, ...register] }), [], 10_000)
  })
})

it('a dividend of December paid with one transfer before New Year and one after holds nothing back', async () => {
  const ledger = [decided('decision', '2026-12-10', 20_000), paid('anna', '2026-12-20', 10_000), paid('bo', '2027-01-10', 10_000)]
  await expectK10(open({ ledger, register: [{ ...DIVIDEND, day: '2026-12-10' }] }), [], 10_000)
})

describe('a dividend of December paid with a transfer to each holder in January', () => {
  const ledger = [decided('decision', '2025-12-15', 20_000), paid('anna', '2026-01-10', 10_000), paid('bo', '2026-01-12', 10_000)]
  const december: Registered = { ...DIVIDEND, day: '2025-12-15' }

  it('is waited for until it is marked paid with one of them, as the reason says', async () => {
    const books = open({ ledger, register: [december] })
    await expectK10(books, ['anna', 'bo'], 0)
    expect(k10PdfBlockedReason(await books.k10())).toContain('koppla verifikatet under Markera utbetald')
    expect(await books.offers('d')).toEqual(['anna', 'bo'])
    // It is income of the year it could be drawn, so this year's K10 has none of it.
    await expectK10(open({ ledger, register: [{ ...december, status: 'paid', payout: 'anna' }] }), [], 0)
  })

  it('marked paid, it accounts for no more than its own amount', async () => {
    await expectK10(open({ ledger: [...ledger, paid('third', '2026-02-01', 10_000)], register: [{ ...december, status: 'paid', payout: 'anna' }] }), ['third'], 0)
  })

  it('a dividend payable next year accounts for nothing paid already this year', async () => {
    const register: Registered[] = [{ ...DIVIDEND, day: '2026-12-10', payable: '2027-01-10', status: 'paid', payout: 'anna' }]
    await expectK10(open({ ledger: [decided('decision', '2026-12-10', 20_000), paid('anna', '2026-12-18', 10_000), paid('bo', '2026-12-18', 10_000)], register }), ['bo'], 0)
  })
})

describe('a payout that fits a dividend in the register while another dividend may be behind it: K10 waits', () => {
  /** Of last year, marked paid with half of it: the other half is open. */
  const last: Registered = { id: 'last', day: '2025-05-20', total: 200_000, status: 'paid', decision: 'decision-25', payout: 'paid-25' }
  const lastYear = [decided('decision-25', '2025-05-20', 200_000), paid('paid-25', '2025-06-01', 100_000)]
  /** Of this year, booked and not paid. */
  const unpaid: Registered = { id: 'd', day: '2026-03-01', total: 100_000, status: 'booked', decision: 'decision' }
  const unpaidDecision = decided('decision', '2026-03-01', 100_000)

  it.each<{ another: string; ledger: Verifikat[]; register: Registered[]; waits: string[]; each: number }>([
    { another: 'only in the ledger, for the open half of last year\'s', ledger: [...lastYear, decided('hand', '2026-05-20', 100_000), paid('paid', '2026-06-01', 100_000)], register: [last], waits: ['paid'], each: 0 },
    { another: 'only in the ledger, paid with two transfers that fit it together', ledger: [...lastYear, decided('hand', '2026-05-20', 100_000), paid('a', '2026-06-01', 50_000), paid('b', '2026-06-01', 50_000)], register: [last], waits: ['a', 'b'], each: 0 },
    {
      another: 'only in the ledger, for one of last year whose payout was reversed',
      ledger: [
        decided('decision-25', '2025-05-20', 100_000), { ...paid('paid-25', '2025-06-01', 100_000), status: 'reversed' },
        verifikat('storno', '2025-06-02', [['1930', 100_000, 0], ['2898', 0, 100_000]], { source_type: 'storno' }),
        decided('hand', '2026-05-20', 100_000), paid('paid', '2026-06-01', 100_000),
      ],
      register: [{ ...last, total: 100_000 }], waits: ['paid'], each: 0,
    },
    { another: 'only in the ledger, decided after an unpaid one of the register', ledger: [unpaidDecision, decided('hand', '2026-10-01', 100_000), paid('paid', '2026-10-10', 100_000)], register: [unpaid], waits: ['paid'], each: 50_000 },
    { another: 'only in the ledger, decided before it', ledger: [decided('hand', '2026-02-01', 100_000), unpaidDecision, paid('paid', '2026-03-05', 100_000)], register: [unpaid], waits: ['paid'], each: 50_000 },
    { another: 'only in the ledger, decided in December and payable this year', ledger: [decided('hand', '2025-12-20', 100_000), unpaidDecision, paid('paid', '2026-03-05', 100_000)], register: [unpaid], waits: ['paid'], each: 50_000 },
    {
      another: 'only in the ledger, after a payout last year of a dividend older than the books are read',
      ledger: [paid('old', '2025-03-01', 100_000), unpaidDecision, decided('hand', '2026-10-01', 100_000), paid('paid', '2026-10-10', 100_000)],
      register: [unpaid], waits: ['paid'], each: 50_000,
    },
    {
      another: 'only in the ledger, unpaid when an old dividend entered in the register was paid',
      ledger: [decided('2024', '2024-06-01', 100_000), unpaidDecision, decided('hand', '2026-10-01', 100_000), paid('paid 2024', '2026-10-05', 100_000), paid('paid', '2026-10-10', 100_000)],
      register: [unpaid, { id: 'l', day: '2024-06-01', total: 100_000, status: 'paid', payout: 'paid 2024', origin: 'ledger' }], waits: ['paid'], each: 50_000,
    },
    {
      another: 'only in the ledger, decided and paid in one verifikat',
      ledger: [unpaidDecision, verifikat('both', '2026-10-01', [['2098', 100_000, 0], ['2898', 0, 100_000], ['2898', 100_000, 0], ['1930', 0, 100_000]])],
      register: [unpaid], waits: ['both'], each: 50_000,
    },
    {
      another: 'of this year in the register, only decided',
      ledger: [unpaidDecision, paid('a', '2026-03-10', 50_000), paid('b', '2026-03-11', 50_000)],
      register: [unpaid, { id: 'two', day: '2026-02-01', total: 100_000, status: 'decided' }], waits: ['a', 'b'], each: 50_000,
    },
    {
      another: 'of this year entered from the ledger and saved by half, so still only decided',
      ledger: [unpaidDecision, paid('a', '2026-03-10', 50_000), paid('b', '2026-03-11', 50_000), decided('half', '2026-02-01', 5_000), paid('half paid', '2026-02-05', 5_000)],
      register: [unpaid, { id: 'h', day: '2026-02-01', total: 5_000, status: 'decided', payout: 'half paid', origin: 'ledger' }], waits: ['a', 'b'], each: 50_000,
    },
  ])('$another', async ({ ledger, register, waits, each }) => {
    await expectK10(open({ ledger, register }), waits, each)
  })

  it('a dividend left in the company (D 2898 / K 2093) is waited for too', async () => {
    const ledger = [decided('hand', '2026-05-20', 150_000), verifikat('left', '2026-05-21', [['2898', 150_000, 0], ['2093', 0, 150_000]])]
    expect((await open({ ledger, register: [] }).k10()).unlinked_dividend_payouts.map((p) => p.journal_entry_id)).toEqual(['left'])
  })
})

describe('what the payout step offers', () => {
  const one: Registered = { id: 'one', day: '2026-03-01', total: 50_000, status: 'booked', decision: 'decision-1' }
  const two: Registered = { id: 'two', day: '2026-06-01', total: 50_000, status: 'booked', decision: 'decision-2' }
  const first = decided('decision-1', '2026-03-01', 50_000)

  it.each<{ offered: string; ledger: Verifikat[]; register: Registered[]; offers: Record<string, string[]> }>([
    { offered: 'a payout of the whole amount', ledger: [first, paid('p', '2026-03-20', 50_000)], register: [one], offers: { one: ['p'] } },
    { offered: 'each of two of the whole amount: the person picks', ledger: [first, paid('p', '2026-03-20', 50_000), paid('q', '2026-07-01', 50_000)], register: [one], offers: { one: ['p', 'q'] } },
    { offered: 'a payout that fits two dividends, to both', ledger: [first, decided('decision-2', '2026-06-01', 50_000), paid('p', '2026-06-10', 50_000)], register: [one, two], offers: { one: ['p'], two: ['p'] } },
    { offered: 'a payout that also fits a later dividend only decided', ledger: [first, paid('p', '2026-06-10', 50_000)], register: [one, { ...two, status: 'decided', decision: undefined }], offers: { one: ['p'] } },
    {
      offered: 'a payout of the whole amount that a later dividend takes together with another',
      ledger: [first, decided('decision-2', '2026-06-01', 100_000), paid('p', '2026-06-10', 50_000), paid('q', '2026-07-01', 50_000)],
      register: [one, { ...two, total: 100_000 }], offers: { one: ['p', 'q'], two: ['p', 'q'] },
    },
    {
      offered: 'of three transfers, the two that add up to it',
      ledger: [first, decided('decision-2', '2026-06-01', 10_000), paid('p', '2026-03-20', 25_000), paid('q', '2026-06-10', 10_000), paid('r', '2026-06-20', 25_000)],
      register: [one, { ...two, total: 10_000 }], offers: { one: ['p', 'r'], two: ['q'] },
    },
  ])('$offered', async ({ ledger, register, offers }) => {
    const books = open({ ledger, register })
    for (const [id, expected] of Object.entries(offers)) {
      expect(await books.offers(id)).toEqual(expected)
      expect(await books.payNew(id)).toMatchObject({ ok: false, code: 'DIVIDEND_PAYOUT_ALREADY_BOOKED' })
    }
  })

  it('never half a decision taken back by hand as a transfer of it', async () => {
    const ledger = [DECISION, verifikat('back', '2026-05-10', [['2898', 10_000, 0], ['2098', 0, 10_000]]), paid('bo', '2026-05-20', 10_000)]
    expect(await open({ ledger, register: [DIVIDEND] }).offers('d')).toEqual([])
  })
})

it('two dividends decided the same day are read in one order, whatever order they were saved in: the matching walks it', async () => {
  const [a, b]: Registered[] = [{ ...DIVIDEND, id: 'a' }, { ...DIVIDEND, id: 'b' }]
  for (const register of [[a!, b!], [b!, a!]]) {
    expect((await open({ ledger: [], register }).dividends()).map((d) => d.id)).toEqual(['a', 'b'])
  }
})
