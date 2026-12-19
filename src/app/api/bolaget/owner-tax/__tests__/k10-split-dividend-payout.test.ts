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
    book: (id: string) => bookDividend(ctx as never, { dividend_id: id } as never, { dryRun: true }),
    /** Who received a payout already in the ledger, all of it Anna, as the step previews it: what the preview warns about. */
    recordWarns: async (payout_entry_id: string) => {
      const amount = ledger.find((v) => v.id === payout_entry_id)!.lines.find(([account]) => account === '2898')![1]
      const outcome = await recordLedgerPayout(ctx as never, { payout_entry_id, decided_by: 'arsstamma', recipients: [{ party_id: ANNA, amount }] } as never, { dryRun: true })
      expect(outcome).toMatchObject({ ok: true, dryRun: true })
      return (outcome as unknown as { preview: { warnings: string[] } }).preview.warnings
    },
    cancel: (id: string) => cancelDividend(ctx as never, { dividend_id: id }, { dryRun: true }),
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

describe('recipients entered for a 2898 payout that may pay a dividend in the register: KU31 and K10 would count it twice', () => {
  const decision = decided('decision', '2026-12-10', 20_000)
  const december: Registered = { ...DIVIDEND, day: '2026-12-10' }
  const anna = paid('anna', '2026-12-20', 10_000)

  it('one transfer in December and one in January: the preview names the dividend and the voucher to link to it', async () => {
    const ledger = [decision, anna, paid('bo', '2027-01-10', 10_000)]
    const books = open({ ledger, register: [december] })
    expect(await books.ku31()).toEqual(['anna'])
    expect(await books.recordWarns('anna')).toEqual([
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
  ])('warns when $when', async ({ ledger, register = [december], payout = 'anna', names = ['20 000 kr beslutad 2026-12-10'], link }) => {
    const books = open({ ledger, register })
    expect(await books.ku31()).toContain(payout)
    const [warning, ...more] = await books.recordWarns(payout)
    expect(more).toEqual([])
    expect(warning!.match(/[\d ]+ kr beslutad [\d-]+/g)!.map((m) => m.trim()).sort()).toEqual([...names].sort())
    expect(/Koppla i stället verifikat (\S+ \(\S+\)) till /.exec(warning!)?.[1]).toBe(link && `A${ledger.findIndex((v) => v.id === link) + 1} (${ledger.find((v) => v.id === link)!.day})`)
    if (!link) return
    // The way out it names is offered by the payout step, and settles it.
    expect(await books.offers('d')).toContain(link)
    expect(await open({ ledger, register: register.map((d) => (d.id === 'd' ? { ...d, status: 'paid', payout: link } : d)) }).ku31()).toEqual([])
  })

  it.each<{ when: string; ledger?: Verifikat[]; register: Registered[] }>([
    { when: 'the register has no dividend', register: [] },
    { when: 'it is cancelled', register: [{ ...december, status: 'cancelled' }] },
    { when: 'it was recorded from the ledger, with a payout of its own', ledger: [paid('own', '2026-12-11', 5_000)], register: [{ ...december, status: 'paid', payout: 'own', origin: 'ledger' }] },
    { when: 'it is paid in several vouchers and the first was recorded from the ledger', ledger: [decided('by hand', '2026-12-10', 15_000), paid('own', '2026-12-11', 5_000)], register: [{ ...december, total: 5_000, status: 'paid', payout: 'own', origin: 'ledger' }] },
    { when: 'it was decided after the payout', ledger: [paid('later', '2026-12-22', 1_000)], register: [{ ...december, day: '2026-12-21' }] },
    { when: 'the payout is a krona more than it', register: [{ ...december, total: 9_999 }] },
    { when: 'its own payout leaves less than the payout', ledger: [paid('own', '2026-12-11', 12_000)], register: [{ ...december, status: 'paid', payout: 'own' }] },
    { when: 'it is marked paid and another transfer pays the rest', ledger: [paid('own', '2026-12-11', 5_000), paid('rest', '2026-12-12', 15_000)], register: [{ ...december, status: 'paid', payout: 'own' }] },
    { when: 'it is not marked paid but a payout of the year pays all of it', ledger: [paid('all', '2026-12-11', 20_000)], register: [december] },
  ])('says nothing when $when', async ({ ledger = [], register }) => {
    const books = open({ ledger: [...ledger, paid('payout', '2026-12-20', 10_000)], register })
    expect(await books.ku31()).toContain('payout')
    expect(await books.recordWarns('payout')).toEqual([])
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
