/**
 * Which dividends and 2898 payouts the K10 underlag waits for or warns about,
 * and which payouts the payout step offers, over whole books: the real dividend, matching and K10 services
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
const { payoutsAwaitingRecipients, dividendPayoutCandidates, payDividend, bookDividend, cancelDividend, loadDividends, recordLedgerPayout } = await import('@/lib/bolaget/capital/dividends')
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
/** The same payout taken back line for line. */
const back = (id: string, day: string, amount: number) => verifikat(id, day, [['1930', amount, 0], ['2898', 0, amount]])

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
    /** The same when the person says it is not among the payouts already booked. */
    payAnyway: (id: string) => payDividend(ctx as never, { dividend_id: id, bank_account: '1930', book_new: true } as never, { dryRun: true }),
    book: (id: string) => bookDividend(ctx as never, { dividend_id: id } as never, { dryRun: true }),
    cancel: (id: string) => cancelDividend(ctx as never, { dividend_id: id }, { dryRun: true }),
    /** A dividend marked paid with a payout already in the ledger, as the step previews it. */
    link: (id: string, journal_entry_id: string) => payDividend(ctx as never, { dividend_id: id, journal_entry_id } as never, { dryRun: true }),
    /** Who received a payout only in the ledger (Anna, all of it), as the step previews it. */
    received: (payout_entry_id: string) => {
      const amount = ledger.find((v) => v.id === payout_entry_id)!.lines.reduce((sum, [account, debit]) => sum + (account === '2898' ? debit : 0), 0)
      return recordLedgerPayout(ctx as never, { payout_entry_id, decided_by: 'arsstamma', recipients: [{ party_id: ANNA, name: 'Anna Ek', share_count: 500, amount }] }, { dryRun: true })
    },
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
      beside: 'one of 2024 booked in January, entered from the ledger as a payout to each holder: one of them names the whole decision',
      ledger: [decided('booked late', '2025-01-05', 40_000), paid('a 2025', '2025-01-10', 20_000), paid('b 2025', '2025-01-10', 20_000)],
      register: [
        { id: 'la', day: '2024-12-20', total: 20_000, status: 'paid', decision: 'booked late', payout: 'a 2025', origin: 'ledger' },
        { id: 'lb', day: '2024-12-20', total: 20_000, status: 'paid', payout: 'b 2025', origin: 'ledger' },
      ],
    },
    {
      beside: 'one of December for as much, booked and unpaid: it is in its own year whichever of the two they pay',
      ledger: [decided('december', '2025-12-15', 20_000)],
      register: [{ id: 'b', day: '2025-12-15', total: 20_000, status: 'booked', decision: 'december' }],
    },
    {
      beside: 'the debt the books begin with, unpaid',
      ledger: [verifikat('ib', '2026-01-01', [['2091', 8_000, 0], ['2898', 0, 8_000]], { source_type: 'opening_balance' })],
      register: [],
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
    {
      beside: 'a payout of the whole dividend annulled line for line, as a SIE import brings it in',
      ledger: [paid('V77', '2026-05-10', 20_000), back('V110', '2026-05-12', 20_000)],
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

describe('recipients entered for a 2898 payout that may pay a dividend in the register: KU31 and K10 would count it twice', () => {
  /** What the preview of entering them warns about. */
  const warns = async (books: ReturnType<typeof open>, id: string) => {
    const outcome = await books.received(id)
    expect(outcome).toMatchObject({ ok: true, dryRun: true })
    return (outcome as unknown as { preview: { warnings: string[] } }).preview.warnings
  }
  const decision = decided('decision', '2026-12-10', 20_000)
  const december: Registered = { ...DIVIDEND, day: '2026-12-10' }
  const anna = paid('anna', '2026-12-20', 10_000)

  it('one transfer in December and one in January: the preview names the dividend and the voucher to link to it', async () => {
    const ledger = [decision, anna, paid('bo', '2027-01-10', 10_000)]
    const books = open({ ledger, register: [december] })
    expect(await books.ku31()).toEqual(['anna'])
    expect(await warns(books, 'anna')).toEqual([
      'Under Kapital finns redan en utdelning som utbetalningen kan höra till: 20 000 kr beslutad 2026-12-10. Gör den det, ange inte mottagarna här: då kommer pengarna med två gånger i KU31 och K10. Koppla i stället verifikat A2 (2026-12-20) till den utdelningen under Markera utbetald.',
    ])
    expect(await books.offers('d')).toContain('anna')
    const linked = open({ ledger, register: [{ ...december, status: 'paid', payout: 'anna' }] })
    expect(await linked.ku31()).toEqual([])
    await expectK10(linked, [], 10_000)
  })

  it.each<{ when: string; ledger: Verifikat[]; register?: Registered[]; payout?: string; names?: string[]; link?: string }>([
    { when: 'two in December and one in January: the one in January is the one to link', ledger: [decision, paid('anna', '2026-12-20', 8_000), paid('bo', '2026-12-20', 7_000), paid('cia', '2027-01-10', 5_000)], link: 'cia' },
    { when: 'one in December and two in January: the one in December is', ledger: [decision, paid('anna', '2026-12-20', 8_000), paid('bo', '2027-01-10', 7_000), paid('cia', '2027-01-10', 5_000)], link: 'anna' },
    { when: 'two on each side of New Year: no link would settle it, so none is named', ledger: [decision, paid('anna', '2026-12-20', 8_000), paid('bo', '2026-12-20', 7_000), paid('cia', '2027-01-10', 2_000), paid('dan', '2027-01-10', 3_000)] },
    { when: 'the rest is not paid yet', ledger: [decision, anna] },
    { when: 'a later payout of the whole amount fits the dividend too', ledger: [decision, anna, paid('whole', '2027-01-15', 20_000)] },
    { when: 'the dividend is only decided', ledger: [decision, anna, paid('bo', '2027-01-10', 10_000)], register: [{ ...december, status: 'decided', decision: undefined }] },
    { when: 'the dividend is marked paid with another of its transfers', ledger: [decision, paid('own', '2026-12-20', 8_000), anna, paid('cia', '2027-01-10', 2_000)], register: [{ ...december, status: 'paid', payout: 'own' }] },
    { when: 'the dividend was decided the same day', ledger: [decision, paid('anna', '2026-12-10', 10_000)] },
    { when: 'the payout is the dividend rounded to a krona', ledger: [decision, paid('anna', '2026-12-20', 20_000.5)] },
    {
      when: 'one transfer pays two dividends', ledger: [decision, decided('second', '2026-12-12', 10_000), paid('anna', '2026-12-20', 30_000)],
      register: [december, { ...december, id: 'e', day: '2026-12-12', total: 10_000, decision: 'second' }], names: ['20 000 kr beslutad 2026-12-10', '10 000 kr beslutad 2026-12-12'],
    },
    {
      when: 'two open dividends have room for it: which one is for the person to say, so no voucher is named',
      ledger: [decided('first', '2026-12-08', 30_000), decision, anna, paid('bo', '2027-01-10', 10_000)],
      register: [{ ...december, id: 'e', day: '2026-12-08', total: 30_000, decision: 'first' }, december], names: ['20 000 kr beslutad 2026-12-10', '30 000 kr beslutad 2026-12-08'],
    },
    {
      when: 'only one of two open dividends has room for it', ledger: [decision, decided('second', '2026-12-12', 3_000), anna, paid('bo', '2027-01-10', 10_000)],
      register: [december, { ...december, id: 'e', day: '2026-12-12', total: 3_000, decision: 'second' }], link: 'anna',
    },
    {
      when: 'an unrelated payout of just what a link leaves unpaid would take the place of its transfers, so none is named',
      ledger: [decision, paid('anna', '2026-12-20', 8_000), paid('bo', '2026-12-20', 7_000), paid('other', '2026-12-22', 15_000), paid('cia', '2027-01-10', 5_000)],
    },
    {
      when: 'it is paid across three years and one link settles only two of them, so none is named',
      ledger: [decided('decision', '2025-12-10', 20_000), paid('first', '2025-12-20', 6_000), paid('anna', '2026-12-20', 9_000), paid('cia', '2027-01-10', 5_000)],
      register: [{ ...december, day: '2025-12-10' }], names: ['20 000 kr beslutad 2025-12-10'],
    },
    { when: 'two in December, and the one in January came back: that one is not there to link', ledger: [decision, paid('anna', '2026-12-20', 8_000), paid('bo', '2026-12-20', 7_000), paid('cia', '2027-01-10', 5_000), back('cia back', '2027-01-12', 5_000)] },
    {
      when: 'an unrelated payout of just what a link leaves unpaid came back after New Year: it would take their place in K10 of the year, so none is named',
      ledger: [decision, paid('anna', '2026-12-20', 8_000), paid('bo', '2026-12-20', 7_000), paid('cia', '2027-01-10', 5_000), paid('other', '2027-01-11', 15_000), back('other back', '2027-01-15', 15_000)],
    },
    { when: 'one in December, and the one in January came back', ledger: [decision, anna, paid('bo', '2027-01-10', 10_000), back('bo back', '2027-01-12', 10_000)], link: 'anna' },
    {
      when: 'one that came back in December was made again in two parts, one of them in January', payout: 'again',
      ledger: [decision, anna, paid('bo', '2026-12-20', 10_000), back('bo back', '2026-12-22', 10_000), paid('again', '2026-12-28', 6_000), paid('rest', '2027-01-10', 4_000)], link: 'rest',
    },
    {
      when: 'the payout it is marked paid with came back and was made again', payout: 'again',
      ledger: [decision, paid('own', '2026-12-12', 20_000), back('own back', '2026-12-14', 20_000), paid('again', '2026-12-20', 20_000)], register: [{ ...december, status: 'paid', payout: 'own' }],
    },
    {
      when: 'the transfer it is marked paid with came back, the rest is not paid, and the payout is larger than that rest', payout: 'again',
      ledger: [decision, paid('own', '2026-12-12', 12_000), back('own back', '2026-12-14', 12_000), paid('again', '2026-12-20', 15_000)], register: [{ ...december, status: 'paid', payout: 'own' }],
    },
    {
      when: 'the payout came back after New Year and the dividend is marked paid with the one made instead', payout: 'bo',
      ledger: [decision, anna, paid('bo', '2026-12-20', 10_000), back('bo back', '2027-01-08', 10_000), paid('again', '2027-01-10', 10_000)], register: [{ ...december, status: 'paid', payout: 'again' }],
    },
    {
      when: 'a link would have KU31 ask about a payout of the year it was decided, which came back, so none is named',
      ledger: [decided('decision', '2025-12-10', 20_000), paid('whole', '2025-12-20', 20_000), back('whole back', '2026-01-08', 20_000), anna, paid('bo', '2027-01-10', 10_000)],
      register: [{ ...december, day: '2025-12-10' }], names: ['20 000 kr beslutad 2025-12-10'],
    },
  ])('warns when $when', async ({ ledger, register = [december], payout = 'anna', names = ['20 000 kr beslutad 2026-12-10'], link }) => {
    const books = open({ ledger, register })
    expect(await books.ku31()).toContain(payout)
    const [warning, ...more] = await warns(books, payout)
    expect(more).toEqual([])
    expect(warning!.match(/[\d ]+ kr beslutad [\d-]+/g)!.map((m) => m.trim()).sort()).toEqual([...names].sort())
    expect(/Koppla i stället verifikat (\S+ \(\S+\)) till /.exec(warning!)?.[1]).toBe(link && `A${ledger.findIndex((v) => v.id === link) + 1} (${ledger.find((v) => v.id === link)!.day})`)
    if (!link) return
    // The way out it names is offered by the payout step, and settles it.
    expect(await books.offers('d')).toContain(link)
    expect(await books.link('d', link)).toMatchObject({ ok: true })
    const linked = open({ ledger, register: register.map((d) => (d.id === 'd' ? { ...d, status: 'paid', payout: link } : d)) })
    expect(await linked.ku31()).toEqual([])
    expect((await linked.k10()).unlinked_dividend_payouts).toEqual([])
  })

  it.each<{ when: string; ledger?: Verifikat[]; register: Registered[]; undo?: boolean }>([
    { when: 'the register has no dividend', register: [] },
    { when: 'it is cancelled', register: [{ ...december, status: 'cancelled' }] },
    { when: 'it was recorded from the ledger, with a payout of its own', ledger: [paid('own', '2026-12-11', 5_000)], register: [{ ...december, status: 'paid', payout: 'own', origin: 'ledger' }] },
    { when: 'it is paid in several vouchers and the first was recorded from the ledger', ledger: [decided('by hand', '2026-12-10', 15_000), paid('own', '2026-12-11', 5_000)], register: [{ ...december, total: 5_000, status: 'paid', payout: 'own', origin: 'ledger' }] },
    { when: 'it was decided after the payout', ledger: [paid('later', '2026-12-22', 1_000)], register: [{ ...december, day: '2026-12-21' }] },
    { when: 'the payout is a krona more than it', register: [{ ...december, total: 9_999 }] },
    { when: 'its own payout leaves less than the payout', ledger: [paid('own', '2026-12-11', 12_000)], register: [{ ...december, status: 'paid', payout: 'own' }] },
    { when: 'it is marked paid and another transfer pays the rest', ledger: [paid('own', '2026-12-11', 5_000), paid('rest', '2026-12-12', 15_000)], register: [{ ...december, status: 'paid', payout: 'own' }] },
    { when: 'it is not marked paid but a payout of the year pays all of it', ledger: [paid('all', '2026-12-11', 20_000)], register: [december] },
    { when: 'it came back within the year and is named for a dividend only in the ledger', ledger: [decided('by hand', '2026-12-11', 10_000), paid('all', '2026-12-12', 20_000)], register: [december], undo: true },
    { when: 'less than the payout came back of it', ledger: [paid('a', '2026-12-11', 14_000), paid('b', '2026-12-11', 6_000), back('b back', '2026-12-12', 6_000)], register: [december] },
  ])('says nothing when $when', async ({ ledger = [], register, undo = false }) => {
    const books = open({ ledger: [...ledger, paid('payout', '2026-12-20', 10_000), ...(undo ? [back('undo', '2026-12-21', 10_000)] : [])], register })
    expect(await books.ku31()).toContain('payout')
    expect(await warns(books, 'payout')).toEqual([])
  })
})

describe('another dividend of the year that K10 has at 0 kr, beside one recorded and paid', () => {
  const BOOKS = [decided('decision', '2026-03-01', 100_000), paid('paid', '2026-03-10', 100_000)]
  const FIRST: Registered = { id: 'd', day: '2026-03-01', total: 100_000, status: 'paid', decision: 'decision', payout: 'paid' }
  const half: Registered = { id: 'h', day: '2026-09-01', total: 60_000, status: 'decided', decision: 'half', payout: 'half paid', origin: 'ledger' }
  const halfLedger = [decided('half', '2026-09-01', 60_000), paid('half paid', '2026-09-05', 60_000)]

  /** The PDF and the SRU file refused with the code, and the reason they give. */
  async function refused(books: ReturnType<typeof open>, code: string) {
    const pdf = await books.pdf()
    expect(pdf.status).toBe(409)
    const { error } = await pdf.json()
    expect(error.code).toBe(code)
    expect(await books.sru()).toMatchObject({ ok: false, code, messageSv: error.message })
    return error.message as string
  }

  it.each<{ another: string; ledger: Verifikat[]; register: Registered }>([
    { another: 'only decided', ledger: [], register: { id: 'two', day: '2026-09-01', total: 60_000, status: 'decided' } },
    { another: 'decided last year and payable this year', ledger: [], register: { id: 'two', day: '2025-12-01', payable: '2026-01-15', total: 60_000, status: 'decided' } },
    { another: 'recorded from the ledger and saved by half', ledger: halfLedger, register: half },
  ])('$another: K10 waits for it', async ({ ledger, register }) => {
    const reason = await refused(open({ ledger: [...BOOKS, ...ledger], register: [FIRST, register] }), 'K10_DIVIDEND_UNBOOKED')
    expect(reason).toContain('en utdelning med betalningsdag 2026 står som beslutad under Kapital och räknas som 0 kr. Bokför eller avbryt den där.')
    // The way on for the one saved by half, which is booked already.
    expect(reason).toContain('avbryt den och ange mottagarna på nytt')
  })

  it.each<{ another: string; register: Registered }>([
    { another: 'only decided and payable next year', register: { id: 'two', day: '2026-12-01', payable: '2027-01-15', total: 60_000, status: 'decided' } },
    { another: 'cancelled', register: { id: 'two', day: '2026-09-01', total: 60_000, status: 'cancelled' } },
  ])('$another: K10 does not wait', async ({ register }) => {
    await expectK10(open({ ledger: BOOKS, register: [FIRST, register] }), [], 50_000)
  })

  it('one saved by half is never booked again: it is cancelled, and its payout then waits for who received it', async () => {
    const books = open({ ledger: [...BOOKS, ...halfLedger], register: [FIRST, half] })
    expect(await books.book('h')).toMatchObject({ ok: false, code: 'DIVIDEND_STATUS_INVALID', messageSv: expect.stringContaining('Bokför den inte igen: avbryt den') })
    expect(await books.cancel('h')).toMatchObject({ ok: true })
    const cancelled = open({ ledger: [...BOOKS, ...halfLedger], register: [FIRST, { ...half, status: 'cancelled' }] })
    await expectK10(cancelled, ['half paid'], 50_000)
    expect(await cancelled.ku31()).toEqual(['half paid'])
  })

  it('paid straight from eget kapital: K10 is made, and every owner is told by its verifikat, until it is recorded', async () => {
    const equity = verifikat('equity', '2026-09-01', [['2091', 60_000, 0], ['1930', 0, 60_000]])
    const lastYear = verifikat('equity-25', '2025-09-01', [['2091', 30_000, 0], ['1930', 0, 30_000]])
    const books = open({ ledger: [...BOOKS, lastYear, equity], register: [FIRST] })
    await expectK10(books, [], 50_000)
    const told = (await books.k10()).owners.map((o) => o.warnings.filter((w) => w.code === 'K10_EQUITY_PAYOUT').map((w) => w.message_sv))
    expect(told).toEqual([[expect.stringContaining('A4 2026-09-01 (60 000 kr från 2091)')], [expect.stringContaining('så kommer den med i K10-underlaget')]])
    expect(told.flat().join()).not.toContain('2025-09-01')
    const recorded = open({ ledger: [...BOOKS, equity], register: [FIRST, { id: 'e', day: '2026-09-01', total: 60_000, status: 'paid', payout: 'equity', origin: 'ledger' }] })
    await expectK10(recorded, [], 80_000)
    expect((await recorded.k10()).owners.flatMap((o) => o.warnings.map((w) => w.code))).toEqual([])
  })

  it('decided by hand and unpaid when the year ended: K10 is made, and every owner is told by its verifikat, until it is paid and recorded', async () => {
    const hand = decided('by hand', '2026-12-10', 60_000)
    const books = open({ ledger: [...BOOKS, hand], register: [FIRST] })
    await expectK10(books, [], 50_000)
    const told = (await books.k10()).owners.map((o) => o.warnings.map((w) => [w.code, w.message_sv]))
    const warning = ['K10_UNPAID_DIVIDEND', expect.stringContaining('60 000 kr av utdelningen som bokfördes som beslutad i verifikat A3 (2026-12-10) var inte utbetalt när 2026 tog slut')]
    expect(told).toEqual([[warning], [warning]])
    const recorded = open({ ledger: [...BOOKS, hand, paid('january', '2027-01-10', 60_000)], register: [FIRST, { id: 'h', day: '2026-12-10', total: 60_000, status: 'paid', payout: 'january', origin: 'ledger' }] })
    await expectK10(recorded, [], 80_000)
    expect((await recorded.k10()).owners.flatMap((o) => o.warnings.map((w) => w.code))).toEqual([])
  })
})

describe('a dividend of December paid with a transfer to each holder in January', () => {
  const ledger = [decided('decision', '2025-12-15', 20_000), paid('anna', '2026-01-10', 10_000), paid('bo', '2026-01-12', 10_000)]
  const december: Registered = { ...DIVIDEND, day: '2025-12-15' }

  it('is waited for until it is marked paid with one of them, as the reason says', async () => {
    const books = open({ ledger, register: [december] })
    await expectK10(books, ['anna', 'bo'], 0)
    expect(k10PdfBlockedReason(await books.k10())).toMatchObject({ messageSv: expect.stringContaining('koppla verifikatet under Markera utbetald') })
    expect(await books.offers('d')).toEqual(['anna', 'bo'])
    // It is income of the year it could be drawn, so this year's K10 has none of it.
    await expectK10(open({ ledger, register: [{ ...december, status: 'paid', payout: 'anna' }] }), [], 0)
  })

  it('the opening balance of New Year repeats the debt, it decides no dividend', async () => {
    const opening = verifikat('ib', '2026-01-01', [['2091', 20_000, 0], ['2898', 0, 20_000]], { source_type: 'opening_balance' })
    await expectK10(open({ ledger: [ledger[0]!, opening, ...ledger.slice(1)], register: [{ ...december, status: 'paid', payout: 'anna' }] }), [], 0)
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

  it('one written into the register\'s own decision verifikat afterwards: the register accounts for its own amount of it', async () => {
    const both = verifikat('decision', '2026-05-01', [...DECISION.lines, ['2098', 8_000, 0], ['2898', 0, 8_000]])
    await expectK10(open({ ledger: [both, ...TRANSFERS], register: [DIVIDEND] }), ['anna', 'bo'], 10_000)
  })

  it('a dividend left in the company (D 2898 / K 2093) is waited for too', async () => {
    const ledger = [decided('hand', '2026-05-20', 150_000), verifikat('left', '2026-05-21', [['2898', 150_000, 0], ['2093', 0, 150_000]])]
    expect((await open({ ledger, register: [] }).k10()).unlinked_dividend_payouts.map((p) => p.journal_entry_id)).toEqual(['left'])
  })
})

describe('a payout annulled line for line, as a SIE import brings it in: two posted verifikat and no storno', () => {
  const hand = decided('by hand', '2026-05-01', 20_000)
  const annulled = [paid('V77', '2026-05-10', 20_000), back('V110', '2026-05-12', 20_000)]
  /** 9 000 of the 20 000 drawn so far, in two parts. A third was annulled. */
  const DRAWN = [hand, paid('part 1', '2026-05-05', 5_000), paid('V77', '2026-05-10', 4_000), back('V110', '2026-05-12', 4_000), paid('part 2', '2026-06-10', 4_000)]
  /** Books that begin in 2026 with a dividend decided before, unpaid. */
  const BEGINNING = verifikat('ib', '2026-01-01', [['2091', 20_000, 0], ['2898', 0, 20_000]], { source_type: 'opening_balance' })

  it.each<{ books: string; ledger: Verifikat[]; register: Registered[]; ku31: string[]; k10: string[]; each: number }>([
    { books: 'paid again: only the new payout is waited for', ledger: [hand, ...annulled, paid('right', '2026-05-20', 20_000)], register: [], ku31: ['right'], k10: ['right'], each: 0 },
    {
      books: 'paid again and its recipients entered',
      ledger: [hand, ...annulled, paid('right', '2026-05-20', 20_000)],
      register: [{ id: 'l', day: '2026-05-01', total: 20_000, status: 'paid', payout: 'right', origin: 'ledger' }], ku31: [], k10: [], each: 10_000,
    },
    { books: 'not paid again: the dividend is still owed, and nothing else says so', ledger: [hand, ...annulled], register: [], ku31: ['V77'], k10: ['V77'], each: 0 },
    {
      books: 'money one of two holders put back: the dividend is still theirs',
      ledger: [hand, paid('a', '2026-05-10', 10_000), paid('b', '2026-05-11', 10_000), back('put back', '2026-09-01', 10_000)],
      register: [], ku31: ['a', 'b'], k10: ['a', 'b'], each: 0,
    },
    {
      books: 'a linked payout annulled after one by hand of the same amount',
      ledger: [decided('by hand', '2026-02-01', 20_000), decided('decision', '2026-03-01', 20_000), paid('V77', '2026-03-10', 20_000), paid('V80', '2026-03-12', 20_000), back('V110', '2026-03-15', 20_000)],
      register: [{ ...DIVIDEND, day: '2026-03-01', status: 'paid', payout: 'V77' }], ku31: ['V80'], k10: ['V80'], each: 10_000,
    },
    {
      books: 'a linked payout annulled after one by hand of as much, which is a part of a larger one',
      ledger: [decided('by hand', '2026-02-01', 60_000), decided('decision', '2026-03-01', 20_000), paid('V77', '2026-03-10', 20_000), paid('V80', '2026-03-12', 20_000), back('V110', '2026-03-15', 20_000)],
      register: [{ ...DIVIDEND, day: '2026-03-01', status: 'paid', payout: 'V77' }], ku31: ['V80'], k10: ['V80'], each: 10_000,
    },
    {
      books: 'the same, with the payout of the register\'s not linked yet',
      ledger: [decided('by hand', '2026-02-01', 60_000), decided('decision', '2026-03-01', 20_000), paid('V77', '2026-03-10', 20_000), paid('V80', '2026-03-12', 20_000), back('V110', '2026-03-15', 20_000)],
      register: [{ ...DIVIDEND, day: '2026-03-01' }], ku31: ['V80'], k10: ['V77', 'V80'], each: 10_000,
    },
    {
      books: 'a linked payout annulled beside one drawn every month: the draw of that month waits',
      ledger: [
        decided('by hand', '2026-02-01', 60_000), paid('february', '2026-02-25', 10_000), paid('march', '2026-03-25', 10_000), decided('decision', '2026-04-01', 10_000),
        paid('V77', '2026-04-20', 10_000), paid('april', '2026-04-25', 10_000), back('V110', '2026-04-27', 10_000),
      ],
      register: [
        { ...DIVIDEND, day: '2026-04-01', total: 10_000, status: 'paid', payout: 'V77' },
        ...['february', 'march'].map((payout): Registered => ({ id: `entered ${payout}`, day: '2026-02-01', total: 10_000, status: 'paid', payout, origin: 'ledger' })),
      ],
      ku31: ['april'], k10: ['april'], each: 15_000,
    },
    {
      books: 'the same, and paid again: less is left of the larger one than that payout',
      ledger: [
        decided('by hand', '2026-02-01', 25_000), decided('decision', '2026-03-01', 20_000), paid('V77', '2026-03-10', 20_000), paid('V80', '2026-03-12', 20_000),
        back('V110', '2026-03-15', 20_000), paid('again', '2026-03-20', 20_000),
      ],
      register: [{ ...DIVIDEND, day: '2026-03-01', status: 'paid', payout: 'V77' }], ku31: ['again'], k10: ['again'], each: 10_000,
    },
    {
      books: 'of a dividend drawn every month, each entered: the last of them is let go, whichever came back',
      ledger: [decided('by hand', '2026-02-01', 60_000), paid('february', '2026-02-25', 10_000), paid('march', '2026-03-25', 10_000), back('V110', '2026-03-27', 10_000)],
      register: [{ id: 'entered', day: '2026-02-01', total: 10_000, status: 'paid', payout: 'february', origin: 'ledger' }], ku31: [], k10: [], each: 5_000,
    },
    {
      books: 'a transfer of December annulled in January, the day a payout of as much was made: that one stands',
      ledger: [decided('decision', '2025-12-10', 20_000), paid('december', '2025-12-29', 20_000), decided('by hand', '2026-01-02', 60_000), back('V110', '2026-01-05', 20_000), paid('january', '2026-01-05', 20_000)],
      register: [{ ...DIVIDEND, day: '2025-12-10', status: 'paid', payout: 'december' }], ku31: ['january'], k10: ['january'], each: 0,
    },
    {
      books: 'before a dividend paid across New Year: KU31 names what K10 names',
      ledger: [decided('by hand', '2026-12-01', 8_000), paid('V77', '2026-12-05', 8_000), back('V110', '2026-12-06', 8_000), decided('decision', '2026-12-10', 20_000), paid('anna', '2026-12-28', 10_000), paid('bo', '2027-01-03', 10_000)],
      register: [{ ...DIVIDEND, day: '2026-12-10' }], ku31: ['V77', 'anna'], k10: ['V77', 'anna'], each: 10_000,
    },
    {
      books: 'one of two transfers of December, sent again in January, beside one by hand that nobody was paid',
      ledger: [decided('by hand', '2026-12-01', 10_000), decided('decision', '2026-12-10', 20_000), paid('anna', '2026-12-20', 10_000), paid('bo', '2026-12-20', 10_000), back('bo back', '2026-12-22', 10_000), paid('bo again', '2027-01-05', 10_000)],
      register: [{ ...DIVIDEND, day: '2026-12-10' }], ku31: ['bo'], k10: ['anna', 'bo'], each: 10_000,
    },
    {
      books: 'a transfer of a dividend that a payout of the debt the books begin with makes up for: K10 waits for that one',
      ledger: [BEGINNING, decided('decision', '2026-10-10', 20_000), paid('old debt', '2026-10-10', 10_000), paid('V77', '2026-12-30', 10_000), back('V110', '2026-12-30', 10_000)],
      register: [{ ...DIVIDEND, day: '2026-10-10' }], ku31: [], k10: ['old debt'], each: 10_000,
    },
    {
      books: 'beside a dividend of the year only decided: both are said at once',
      ledger: [hand, ...annulled], register: [{ id: 'unbooked', day: '2026-03-01', total: 5_000, status: 'decided' }], ku31: ['V77'], k10: ['V77'], each: 0,
    },
    {
      books: 'and paid again, beside a dividend of the year only decided: the annulled one is not asked about',
      ledger: [hand, ...annulled, paid('right', '2026-05-20', 20_000)], register: [{ id: 'unbooked', day: '2026-03-01', total: 5_000, status: 'decided' }], ku31: ['right'], k10: ['right'], each: 0,
    },
    {
      books: 'set against the owner\'s loan account and moved back',
      ledger: [hand, verifikat('set off', '2026-05-10', [['2898', 20_000, 0], ['2893', 0, 20_000]]), verifikat('moved back', '2026-12-31', [['2893', 20_000, 0], ['2898', 0, 20_000]])],
      register: [], ku31: ['set off'], k10: ['set off'], each: 0,
    },
    {
      books: 'annulled by the import and reversed here too: the other holder\'s payout stays',
      ledger: [hand, { ...paid('a', '2026-05-10', 10_000), status: 'reversed' }, verifikat('storno', '2026-06-01', [['1930', 10_000, 0], ['2898', 0, 10_000]], { source_type: 'storno' }), paid('b', '2026-05-11', 10_000), back('annulment', '2026-05-12', 10_000)],
      register: [], ku31: ['b'], k10: ['b'], each: 0,
    },
    {
      books: 'a decision taken back and made again is no annulment: the day it was made again still parts two dividends',
      ledger: [
        decided('first', '2026-03-01', 20_000), verifikat('taken back', '2026-03-05', [['2898', 20_000, 0], ['2098', 0, 20_000]]), DECISION, ...TRANSFERS,
        decided('again', '2026-07-01', 20_000), paid('its payout', '2026-07-10', 20_000),
      ],
      register: [DIVIDEND], ku31: ['its payout'], k10: ['taken back', 'its payout'], each: 10_000,
    },
    {
      books: 'annulled the year before, its dividend still owed: that year\'s matter, not this one\'s',
      ledger: [
        decided('last year\'s', '2025-11-01', 20_000), paid('its payout', '2025-11-10', 20_000),
        decided('by hand', '2025-11-15', 50_000), paid('V77', '2025-11-20', 50_000), back('V110', '2025-11-21', 50_000),
        decided('this year\'s', '2026-05-01', 30_000), paid('this year\'s payout', '2026-05-10', 30_000),
      ],
      register: [{ ...DIVIDEND, day: '2025-11-01', status: 'paid', decision: 'last year\'s', payout: 'its payout' }], ku31: ['this year\'s payout'], k10: ['this year\'s payout'], each: 0,
    },
    { books: 'of a dividend drawn in parts: more is left of it than that payout, so it is let go', ledger: DRAWN, register: [], ku31: ['part 1', 'part 2'], k10: ['part 1', 'part 2'], each: 0 },
    {
      books: 'of a dividend drawn in parts, and the annulment reversed here: the payout stands again',
      ledger: [...DRAWN.map((v) => (v.id === 'V110' ? { ...v, status: 'reversed' } : v)), verifikat('storno', '2026-06-01', [['2898', 4_000, 0], ['1930', 0, 4_000]], { source_type: 'storno' })],
      register: [], ku31: ['part 1', 'V77', 'part 2'], k10: ['part 1', 'V77', 'part 2'], each: 0,
    },
    {
      books: 'of a dividend drawn in parts, each part entered',
      ledger: DRAWN,
      register: [['part 1', 5_000], ['part 2', 4_000]].map(([payout, total]) => ({ id: `entered ${payout}`, day: '2026-05-01', total: Number(total), status: 'paid', payout: String(payout), origin: 'ledger' })),
      ku31: [], k10: [], each: 4_500,
    },
    { books: 'taken back before any dividend was decided', ledger: [...annulled, decided('by hand', '2026-12-31', 20_000)], register: [], ku31: [], k10: [], each: 0 },
    {
      books: 'beside a dividend of last year only decided, which it pays as little: the one by hand is still owed',
      ledger: [hand, ...annulled], register: [{ id: 'stale', day: '2025-03-01', total: 20_000, status: 'decided' }], ku31: ['V77'], k10: ['V77'], each: 0,
    },
    {
      books: 'first booked the wrong way round, then the right way the same day, and paid again',
      ledger: [hand, back('wrong way', '2026-05-12', 20_000), paid('right way', '2026-05-12', 20_000), paid('again', '2026-05-20', 20_000)], register: [], ku31: ['again'], k10: ['again'], each: 0,
    },
    {
      books: 'sent back and made again the same day in January: the one that stood when the year ended is asked about',
      ledger: [decided('by hand', '2026-12-10', 20_000), paid('sent', '2026-12-31', 20_000), back('sent back', '2027-01-03', 20_000), paid('again', '2027-01-03', 20_000)],
      register: [], ku31: ['sent'], k10: ['sent'], each: 0,
    },
    {
      books: 'of the first of two dividends, when the second is paid: a payout pays the one decided last before it',
      ledger: [decided('first', '2026-02-01', 20_000), paid('V77', '2026-02-10', 20_000), back('V110', '2026-02-12', 20_000), decided('second', '2026-03-01', 10_000), paid('its payout', '2026-03-10', 10_000)],
      register: [], ku31: ['V77', 'its payout'], k10: ['V77', 'its payout'], each: 0,
    },
    {
      books: 'both payouts of two dividends of the same amount: one for each',
      ledger: [decided('first', '2026-02-01', 10_000), decided('second', '2026-02-02', 10_000), paid('V1', '2026-02-10', 10_000), paid('V2', '2026-02-11', 10_000), back('V3', '2026-02-12', 10_000), back('V4', '2026-02-12', 10_000)],
      register: [], ku31: ['V1', 'V2'], k10: ['V1', 'V2'], each: 0,
    },
    {
      books: 'annulled the year before and still owed, beside a dividend paid with two transfers: only these wait',
      ledger: [decided('last year\'s', '2025-11-01', 20_000), paid('its payout', '2025-11-10', 20_000), decided('by hand', '2025-11-15', 50_000), paid('V77', '2025-11-20', 50_000), back('V110', '2025-11-21', 50_000), DECISION, ...TRANSFERS],
      register: [{ ...DIVIDEND, id: 'last', day: '2025-11-01', status: 'paid', decision: 'last year\'s', payout: 'its payout' }, DIVIDEND], ku31: [], k10: ['anna', 'bo'], each: 10_000,
    },
    {
      books: 'of a dividend of 2024 that the opening balances carry on: it is income of 2024',
      ledger: [decided('2024', '2024-06-01', 20_000), BEGINNING, ...annulled], register: [], ku31: [], k10: [], each: 0,
    },
    { books: 'of the debt the books begin with, not paid again', ledger: [BEGINNING, ...annulled], register: [], ku31: ['V77'], k10: ['V77'], each: 0 },
    {
      books: 'one of two transfers of the debt the books begin with',
      ledger: [BEGINNING, paid('a', '2026-05-10', 10_000), paid('b', '2026-05-10', 10_000), back('b back', '2026-05-12', 10_000)], register: [], ku31: ['a', 'b'], k10: ['a', 'b'], each: 0,
    },
  ])('$books', async ({ ledger, register, ku31, k10, each }) => {
    const books = open({ ledger, register })
    expect(await books.ku31()).toEqual(ku31)
    await expectK10(books, k10, each)
    for (const id of ku31) expect(await books.received(id)).toMatchObject({ ok: true })
  })

  it('of a dividend in the register: nobody received it, and the dividend can be paid again', async () => {
    const books = open({ ledger: [DECISION, ...annulled], register: [DIVIDEND] })
    expect(await books.ku31()).toEqual([])
    await expectK10(books, [], 10_000)
    expect(await books.offers('d')).toEqual([])
    expect(await books.payNew('d')).toMatchObject({ ok: true })
    expect(await books.received('V77')).toMatchObject({ ok: false, code: 'DIVIDEND_PAYOUT_ENTRY_INVALID', messageSv: expect.stringContaining('så den räknas inte') })
  })
})

describe('one of the transfers of a dividend in the register came back', () => {

  it('and was not sent again: the other still pays the dividend, and is no dividend of its own', async () => {
    const books = open({ ledger: [DECISION, ...TRANSFERS, back('bo back', '2026-06-22', 10_000)], register: [DIVIDEND] })
    expect(await books.ku31()).toEqual([])
    await expectK10(books, [], 10_000)
    expect(await books.offers('d')).toEqual(['anna'])
    expect(await books.payNew('d')).toMatchObject({ ok: false, code: 'DIVIDEND_PAYOUT_ALREADY_BOOKED' })
    expect(await books.received('anna')).toMatchObject({ ok: false, code: 'DIVIDEND_ENTRY_TAKEN', details: { register_dividend_unpaid: true } })
    expect(await books.received('bo')).toMatchObject({ ok: false, code: 'DIVIDEND_PAYOUT_ENTRY_INVALID', messageSv: expect.stringContaining('så den räknas inte') })
  })

  it('while the dividend is only decided: the other is still one of its transfers, not entered as a dividend of its own', async () => {
    const books = open({ ledger: [DECISION, ...TRANSFERS, back('bo back', '2026-06-22', 10_000)], register: [{ ...DIVIDEND, status: 'decided', decision: undefined }] })
    expect(await books.ku31()).toEqual([])
    await expectK10(books, ['anna'], 0)
    expect(await books.received('anna')).toMatchObject({ ok: false, code: 'DIVIDEND_ENTRY_TAKEN', details: { register_dividend_unpaid: true } })
  })

  it('and was sent again: the new one pays it with the other', async () => {
    const books = open({ ledger: [DECISION, ...TRANSFERS, back('bo back', '2026-06-22', 10_000), paid('bo again', '2026-06-25', 10_000)], register: [DIVIDEND] })
    expect(await books.ku31()).toEqual([])
    await expectK10(books, [], 10_000)
    expect(await books.offers('d')).toEqual(['anna', 'bo again'])
  })

  it('and both of them did, one sent again: the one that stands is its own, not left for two that came back', async () => {
    const ledger = [DECISION, ...TRANSFERS, back('anna back', '2026-06-22', 10_000), back('bo back', '2026-06-22', 10_000), paid('bo again', '2026-06-25', 10_000)]
    const books = open({ ledger, register: [DIVIDEND] })
    expect(await books.ku31()).toEqual([])
    await expectK10(books, [], 10_000)
    expect(await books.offers('d')).toEqual(['bo again'])
  })

  it('after New Year, and was sent again: both stood when the year ended', async () => {
    const ledger = [decided('decision', '2026-12-10', 20_000), paid('anna', '2026-12-28', 10_000), paid('bo', '2026-12-28', 10_000), back('bo back', '2027-01-03', 10_000), paid('bo again', '2027-01-05', 10_000)]
    const books = open({ ledger, register: [{ ...DIVIDEND, day: '2026-12-10' }] })
    expect(await books.ku31()).toEqual([])
    await expectK10(books, [], 10_000)
    expect(await books.offers('d')).toEqual(['anna', 'bo again'])
  })

  it('and the next dividend was paid with as much: that payout is the next one\'s', async () => {
    const ledger = [DECISION, paid('anna', '2026-05-20', 10_000), paid('bo', '2026-05-20', 10_000), back('bo back', '2026-05-22', 10_000), decided('next', '2026-09-01', 10_000), paid('its payout', '2026-09-10', 10_000)]
    const books = open({ ledger, register: [DIVIDEND] })
    expect(await books.ku31()).toEqual(['its payout'])
    await expectK10(books, ['its payout'], 10_000)
    expect(await books.offers('d')).toEqual(['anna'])
  })

  it('and it left after the next dividend was decided: it is still one of the two', async () => {
    const ledger = [DECISION, paid('anna', '2026-05-20', 10_000), decided('next', '2026-06-01', 7_000), paid('its payout', '2026-06-10', 7_000), paid('bo', '2026-06-20', 10_000), back('bo back', '2026-06-22', 10_000)]
    const books = open({ ledger, register: [DIVIDEND] })
    expect(await books.ku31()).toEqual(['its payout'])
    await expectK10(books, ['its payout'], 10_000)
  })

  it('and another dividend by hand of as much is unpaid: K10 waits for the transfer that stands, not for that one', async () => {
    const books = open({ ledger: [decided('by hand', '2026-04-01', 10_000), DECISION, ...TRANSFERS, back('bo back', '2026-06-22', 10_000)], register: [DIVIDEND] })
    expect(await books.ku31()).toEqual([])
    await expectK10(books, ['anna'], 10_000)
  })

  it('it pays one dividend, not two: the payout of one by hand does not hide behind it', async () => {
    const second: Registered = { ...DIVIDEND, id: 'second', day: '2026-06-01', decision: 'decision-2' }
    const ledger = [
      DECISION, paid('anna', '2026-05-20', 10_000), decided('decision-2', '2026-06-01', 20_000), decided('by hand', '2026-06-02', 10_000),
      paid('bo', '2026-06-20', 10_000), back('bo back', '2026-06-22', 10_000), paid('by hand paid', '2026-06-25', 10_000),
    ]
    // One of the three payouts is not the register's. Which one is asked about goes by the amounts.
    expect(await open({ ledger, register: [DIVIDEND, second] }).ku31()).toHaveLength(1)
  })

  it('a payout annulled before the dividend was decided is none of its transfers', async () => {
    const ledger = [decided('by hand', '2026-03-01', 10_000), paid('V77', '2026-03-10', 10_000), back('V110', '2026-03-12', 10_000), DECISION, paid('anna', '2026-05-20', 10_000)]
    const books = open({ ledger, register: [DIVIDEND] })
    expect(await books.ku31()).toEqual(['anna'])
    await expectK10(books, ['anna'], 10_000)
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
    {
      offered: 'its transfers on both sides of a wrong one annulled line for line, which decided nothing',
      ledger: [
        first, paid('p', '2026-03-02', 30_000), paid('wrong', '2026-03-05', 5_000), back('annulment', '2026-03-05', 5_000), paid('q', '2026-03-10', 20_000),
        decided('by hand', '2026-04-01', 50_000), paid('r', '2026-04-02', 50_000),
      ],
      register: [one], offers: { one: ['p', 'q', 'r'] },
    },
    {
      offered: 'a payout of the whole amount when the one that came back is another dividend\'s',
      ledger: [first, paid('p', '2026-03-12', 50_000), decided('decision-2', '2026-04-01', 50_000), paid('q', '2026-04-12', 50_000), back('p back', '2026-04-14', 50_000)],
      register: [{ ...one, status: 'paid', payout: 'p' }, { ...two, day: '2026-04-01' }], offers: { two: ['q'] },
    },
    {
      offered: 'a payout of the whole amount when the one that came back was paid before its decision',
      ledger: [decided('by hand', '2025-12-01', 90_000), paid('p', '2025-12-10', 50_000), first, paid('q', '2026-03-12', 50_000), back('p back', '2026-03-14', 50_000)],
      register: [one], offers: { one: ['q'] },
    },
  ])('$offered', async ({ ledger, register, offers }) => {
    const books = open({ ledger, register })
    for (const [id, expected] of Object.entries(offers)) {
      expect(await books.offers(id)).toEqual(expected)
      expect(await books.payNew(id)).toMatchObject({ ok: false, code: 'DIVIDEND_PAYOUT_ALREADY_BOOKED' })
    }
  })

  it.each<{ annulled: string; ledger: Verifikat[] }>([
    { annulled: 'annulled the day it was paid, which is the day of the decision', ledger: [first, paid('p', '2026-03-01', 50_000), back('p back', '2026-03-01', 50_000)] },
    {
      annulled: 'annulled when another of as much had come back the year before, which that return took',
      ledger: [decided('by hand', '2025-12-01', 50_000), paid('old', '2025-12-10', 50_000), back('old back', '2025-12-12', 50_000), first, paid('p', '2026-03-12', 50_000), back('p back', '2026-03-14', 50_000)],
    },
  ])('never a payout $annulled', async ({ ledger }) => {
    expect(await open({ ledger, register: [one] }).offers('one')).toEqual([])
  })

  it('never half a decision taken back by hand as a transfer of it', async () => {
    const ledger = [DECISION, verifikat('back', '2026-05-10', [['2898', 10_000, 0], ['2098', 0, 10_000]]), paid('bo', '2026-05-20', 10_000)]
    expect(await open({ ledger, register: [DIVIDEND] }).offers('d')).toEqual([])
  })
})

describe('a dividend paid with transfers that were rounded', () => {
  const total = 100_000
  const register = (over: Partial<Registered> = {}): Registered => ({ id: 'd', day: '2026-06-01', total, status: 'booked', decision: 'decision', ...over })
  const decision = (amount = total) => decided('decision', '2026-06-01', amount)
  const transfers = (...amounts: number[]) => amounts.map((amount, i) => paid(`t${i + 1}`, '2026-06-10', amount))
  const thirds = transfers(33_333, 33_333, 33_333)

  it.each<{ sent: string; amount?: number; ledger: Verifikat[]; other?: string }>([
    { sent: 'one, an öre short', ledger: transfers(99_999.99) },
    { sent: 'one, rounded up to whole kronor', amount: 100_000.5, ledger: transfers(100_001) },
    { sent: 'one to each of three holders, an öre short together', ledger: transfers(33_333.33, 33_333.33, 33_333.33) },
    { sent: 'one to each of three holders, in whole kronor', ledger: thirds },
    { sent: 'one to each of two holders, half a krona short each', amount: 12_345, ledger: transfers(6_172, 6_172) },
    { sent: 'one to each of two holders, half a krona over each', amount: 12_345, ledger: transfers(6_173, 6_173) },
    { sent: 'one to each of fourteen holders, more than a set is searched for', ledger: transfers(...Array.from({ length: 14 }, () => 7_142)) },
    { sent: 'one to each of three holders, beside a small payout nobody has recorded', ledger: [...thirds, paid('other', '2026-06-11', 4.5)], other: 'other' },
    { sent: 'one to each of three holders, beside a payout that comes less close', ledger: [paid('other', '2026-06-05', 33_335), ...transfers(33_333, 33_333.5, 33_333)], other: 'other' },
    { sent: 'one, beside another that comes less close', ledger: [paid('other', '2026-06-05', 99_999.1), ...transfers(99_999.99)], other: 'other' },
    { sent: 'one to each of two holders, rounded up, and half a krona besides', ledger: transfers(50_001, 50_001, 0.5) },
    { sent: 'one to each of three holders after another dividend was decided', ledger: [decided('next', '2026-06-05', 40_000), ...thirds], other: 'next' },
  ])('$sent: offered instead of paid again, and KU31 and K10 ask about every one as before', async ({ amount = total, ledger, other }) => {
    const payouts = ledger.map((v) => v.id).filter((id) => id !== 'next')
    const books = open({ ledger: [decision(amount), ...ledger], register: [register({ total: amount })] })
    expect(await books.offers('d')).toEqual(payouts.filter((id) => id !== other))
    expect(await books.payNew('d')).toMatchObject({ ok: false, code: 'DIVIDEND_PAYOUT_ALREADY_BOOKED' })
    expect(await books.link('d', 't1')).toMatchObject({ ok: true })
    expect(await books.ku31()).toEqual(payouts)
    await expectK10(books, payouts, amount / 2)
  })

  it('several: the step asks whether they pay it, and says that KU31 and K10 are held back by the others once one is linked, as they are', async () => {
    const refused = await open({ ledger: [decision(), ...thirds], register: [register()] }).payNew('d')
    expect(refused).toMatchObject({ ok: false, messageSv: expect.stringMatching(/ser ut att.*Kontrollera om de betalar den här utdelningen.*de andra ändå spärra KU31 och K10/) })
    expect(refused).not.toMatchObject({ messageSv: expect.stringContaining('räcker det med ett') })
    const linked = open({ ledger: [decision(), ...thirds], register: [register({ status: 'paid', payout: 't1' })] })
    expect(await linked.ku31()).toEqual(['t2', 't3'])
    await expectK10(linked, ['t2', 't3'], total / 2)
  })

  it('one: the step asks whether it pays the dividend, and linking it leaves nothing to hold KU31 and K10 back', async () => {
    const refused = await open({ ledger: [decision(), ...transfers(99_999.99)], register: [register()] }).payNew('d')
    expect(refused).toMatchObject({ ok: false, messageSv: expect.stringMatching(/ser ut att.*Kontrollera om verifikatet betalar den här utdelningen och koppla det i så fall i stället för att bokföra en ny utbetalning\.$/) })
    const linked = open({ ledger: [decision(), ...transfers(99_999.99)], register: [register({ status: 'paid', payout: 't1' })] })
    expect(await linked.ku31()).toEqual([])
    await expectK10(linked, [], total / 2)
  })

  it('several, and what they were short booked on 2898 after one was linked: nothing holds KU31 and K10 back', async () => {
    const linked = open({ ledger: [decision(), ...thirds, paid('rest', '2026-06-20', 1)], register: [register({ status: 'paid', payout: 't1' })] })
    expect(await linked.ku31()).toEqual([])
    await expectK10(linked, [], total / 2)
  })

  it('the next dividend sent the same way: each is offered its own, however much closer or how many the later ones are', async () => {
    const next = decided('decision-2', '2026-08-01', total)
    const later = ['2026-08-10', '2026-08-11', '2026-08-12'].map((day, i) => paid(`n${i + 1}`, day, 33_333.33))
    const both: Registered[] = [register(), { id: 'e', day: '2026-08-01', total, status: 'booked', decision: 'decision-2' }]
    const books = open({ ledger: [decision(), ...thirds, next, ...later], register: both })
    expect(await books.offers('d')).toEqual(['t1', 't2', 't3'])
    expect(await books.offers('e')).toEqual(['n1', 'n2', 'n3'])
    const notBooked = open({ ledger: [decision(), ...thirds, ...later], register: [register(), { id: 'e', day: '2026-08-01', total, status: 'decided' }] })
    expect(await notBooked.offers('d')).toEqual(['t1', 't2', 't3'])
    const others = Array.from({ length: 10 }, (_, i) => paid(`other${i}`, '2026-08-20', 1_000 + i))
    expect(await open({ ledger: [decision(), ...thirds, next, ...others], register: [register()] }).offers('d')).toEqual(['t1', 't2', 't3'])
  })

  it('a payout it is not said to be of can still be booked: the person can tell', async () => {
    const books = open({ ledger: [decision(), ...thirds], register: [register()] })
    expect(await books.payAnyway('d')).toMatchObject({ ok: true })
  })

  it.each([
    { apart: 'a krona, in one transfer', ledger: transfers(99_999) },
    { apart: 'two kronor, in two', ledger: transfers(49_999, 49_999) },
  ])('$apart, is no rounding: the amounts do not say whose they are', async ({ ledger }) => {
    expect(await open({ ledger: [decision(), ...ledger], register: [register()] }).offers('d')).toEqual([])
  })

  it('a payout to the öre is offered alone', async () => {
    const books = open({ ledger: [decision(), paid('near', '2026-06-05', 99_999.5), paid('exact', '2026-06-10', total)], register: [register()] })
    expect(await books.offers('d')).toEqual(['exact'])
  })

  it('a payout that another dividend has to the öre is not offered: this one can be paid', async () => {
    const ledger = [decision(), decided('decision-2', '2026-06-02', 99_999.5), paid('two', '2026-06-10', 99_999.5)]
    const books = open({ ledger, register: [register(), { id: 'e', day: '2026-06-02', total: 99_999.5, status: 'booked', decision: 'decision-2' }] })
    expect(await books.offers('e')).toEqual(['two'])
    expect(await books.offers('d')).toEqual([])
    expect(await books.payNew('d')).toMatchObject({ ok: true })
  })

  it('one that fits two dividends is offered to both: the person can tell', async () => {
    const ledger = [decision(), decided('decision-2', '2026-06-02', total), ...transfers(99_999.99)]
    const books = open({ ledger, register: [register(), { id: 'e', day: '2026-06-02', total, status: 'booked', decision: 'decision-2' }] })
    for (const id of ['d', 'e']) expect(await books.offers(id)).toEqual(['t1'])
  })

  it('sent again after the whole payout came back: those that stand are offered', async () => {
    const ledger = [decision(), paid('whole', '2026-06-03', total), back('whole back', '2026-06-04', total), ...thirds]
    const books = open({ ledger, register: [register()] })
    expect(await books.offers('d')).toEqual(['t1', 't2', 't3'])
    expect(await books.payNew('d')).toMatchObject({ ok: false, code: 'DIVIDEND_PAYOUT_ALREADY_BOOKED' })
  })

  it('a decision taken back by hand, or a payout before this dividend was decided, is none of them', async () => {
    const ledger = [paid('before', '2026-05-20', 99_999.5), decision(), verifikat('undone', '2026-06-10', [['2898', 99_999.5, 0], ['2098', 0, 99_999.5]])]
    const earlier: Registered = { id: 'e', day: '2026-05-01', total: 40_000, status: 'booked', decision: 'earlier' }
    const books = open({ ledger: [decided('earlier', '2026-05-01', 40_000), ...ledger], register: [earlier, register()] })
    expect(await books.offers('d')).toEqual([])
    expect(await books.payNew('d')).toMatchObject({ ok: true })
  })

  it('one of the whole amount is found among more payouts than a set is searched for', async () => {
    const others = Array.from({ length: 13 }, (_, i) => paid(`other${i}`, '2026-06-05', 1_000 + i))
    expect(await open({ ledger: [decision(), ...others, ...transfers(99_999.5)], register: [register()] }).offers('d')).toEqual(['t1'])
  })
})

it('two dividends decided the same day are read in one order, whatever order they were saved in: the matching walks it', async () => {
  const [a, b]: Registered[] = [{ ...DIVIDEND, id: 'a' }, { ...DIVIDEND, id: 'b' }]
  for (const register of [[a!, b!], [b!, a!]]) {
    expect((await open({ ledger: [], register }).dividends()).map((d) => d.id)).toEqual(['a', 'b'])
  }
})
