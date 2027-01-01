/**
 * KU31 from the dividend register: who is reported, what blocks the file,
 * and the file itself. The register, the people module and the admin check
 * are mocked; the XML is the real builder's.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'
import { luhnValid } from '../ku31-xml'

vi.mock('@/lib/bolaget/share-register', () => ({ loadShareRegisterData: vi.fn() }))
vi.mock('@/lib/bolaget/people', () => ({ loadRegisterParties: vi.fn(), loadFullPersonnummer: vi.fn(), ensureRegisterParty: vi.fn(), checkPartyRef: vi.fn() }))
vi.mock('@/lib/operations/access', () => ({ requireCompanyAdmin: vi.fn(), COMPANY_ADMIN_ROLES: ['owner', 'admin'] }))
vi.mock('@/lib/posting/port', () => ({ postingPort: { postJournalEntry: vi.fn() } }))
vi.mock('@/lib/bookkeeping/engine', () => ({ findFiscalPeriod: vi.fn() }))
vi.mock('@/lib/reports/trial-balance', () => ({ generateTrialBalance: vi.fn() }))
vi.mock('@/lib/bookkeeping/entry-lines', () => ({ fetchEntryLines: vi.fn() }))
vi.mock('../free-equity', () => ({ checkFreeEquity: vi.fn() }))
vi.mock('../deadlines', () => ({ syncKu31Deadline: vi.fn(), upsertCapitalDeadline: vi.fn() }))
// Read over whole books in unpaid-dividend.test.ts; the other reads of the ledger here are answered in their order.
vi.mock('../dividends', async (importOriginal) => ({ ...(await importOriginal<typeof import('../dividends')>()), dividendsUnpaidAtYearEnd: vi.fn() }))
vi.mock('../ku-file-identifiers', () => ({ loadKuWithdrawals: vi.fn(), loadKuBorttag: vi.fn(), recordKuFile: vi.fn() }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => '2027-01-10',
}))

const { loadShareRegisterData } = await import('@/lib/bolaget/share-register')
const { fetchEntryLines } = await import('@/lib/bookkeeping/entry-lines')
const { loadRegisterParties, loadFullPersonnummer } = await import('@/lib/bolaget/people')
const { requireCompanyAdmin } = await import('@/lib/operations/access')
const { loadKuWithdrawals, loadKuBorttag, recordKuFile } = await import('../ku-file-identifiers')
const { dividendsUnpaidAtYearEnd } = await import('../dividends')
const { loadKu31Status, generateKu31File, saveKu31Settings, splitName } = await import('../ku31')

function withCheck(nine: string): string {
  for (let d = 0; d <= 9; d += 1) if (luhnValid(`${nine}${d}`)) return `${nine}${d}`
  throw new Error('no check digit')
}

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const ORG = withCheck('556000000')
const ANNA = 'party-anna'
const BO = 'party-bo'
const CIA = 'party-cia'
const BOLAG = 'party-bolag'
const DODSBO = 'party-dodsbo'
function pnr(nine: string): string {
  const ten = withCheck(nine)
  return `19${ten.slice(0, 6)}-${ten.slice(6)}`
}

const PERSON = (party_id: string, name: string, masked: string | null) => ({
  party_id,
  name,
  kind: 'person' as const,
  org_number: null,
  personnummer_masked: masked,
  foreign_id_masked: null,
  birth_date: null,
  address: null,
  email: null,
})
const JOHN = 'party-john'
const KARI = 'party-kari'
const ALL_PARTIES = new Map<string, unknown>([
  // Resident in Norway: a foreign id and no personnummer (kupongskatt, not KU31).
  [JOHN, { ...PERSON(JOHN, 'John Hansen', null), foreign_id_masked: 'XXXXXXX4567', address: { line1: 'Storgata 1', line2: null, postal_code: '0155', city: 'Oslo', country: 'NO' } }],
  // A Swedish personnummer and an address in Denmark: resident abroad too.
  [KARI, { ...PERSON(KARI, 'Kari Holm', 'XXXXXXXX-5675'), address: { line1: 'Gade 2', line2: null, postal_code: '1000', city: 'København', country: 'DK' } }],
  [ANNA, PERSON(ANNA, 'Anna Ek', 'XXXXXXXX-1231')],
  [BO, PERSON(BO, 'Bo Ek', 'XXXXXXXX-2342')],
  [CIA, PERSON(CIA, 'Cia Berg', 'XXXXXXXX-3453')],
  [DODSBO, PERSON(DODSBO, 'Dödsboet efter Dan Ek', 'XXXXXXXX-4564')],
  [BOLAG, { party_id: BOLAG, name: 'Holding AB', kind: 'company', org_number: ORG, personnummer_masked: null, foreign_id_masked: null, birth_date: null, address: null, email: null }],
])

function dividendRow(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    company_id: COMPANY,
    decided_on: '2026-05-01',
    decided_by: 'arsstamma',
    origin: 'register',
    share_class_ids: null,
    amount_per_share: null,
    total_amount: 100_000,
    record_date: '2026-05-01',
    record_date_basis: 'decision_date',
    payment_date: '2026-05-15',
    status: 'paid',
    paid_on: '2026-05-15',
    ...over,
  }
}

let mock: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

const specRows: Array<{ party_id: string; specification_number: number }> = []

function setup(distributions: Array<{ dividend_id: string; party_id: string; amount: number }>, dividends = [dividendRow('d1')], settings: Record<string, unknown> | null = { famansforetag: true, contact_name: 'Anna Ek', contact_phone: '0701234567', contact_email: 'anna@exempel.se', last_generated_at: null }) {
  specRows.length = 0
  mock = createTableMockSupabase({
    dividends: { data: dividends },
    dividend_distributions: { data: distributions.map((d) => ({ ...d, share_count: 1, by_class: [] })) },
    ku31_filings: (chain) => (chain.some((c) => c.method === 'update' || c.method === 'insert') ? { data: null } : { data: settings }),
    companies: { data: { name: 'Exempel AB', org_number: ORG } },
    ku31_specification_numbers: (chain) => {
      const insert = chain.find((c) => c.method === 'insert')
      if (insert) {
        specRows.push(insert.args[0] as (typeof specRows)[number])
        return { data: null }
      }
      return { data: [...specRows] }
    },
  })
  ctx = { supabase: mock.supabase as never, companyId: COMPANY, userId: USER, log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never }
  const ids = new Set(distributions.map((d) => d.party_id))
  vi.mocked(loadRegisterParties).mockImplementation(async (_c, list) => new Map([...ALL_PARTIES].filter(([id]) => (list as string[]).includes(id) && ids.has(id))) as never)
}

const WITHDRAWAL = {
  id: 'w1',
  specification_number: 4,
  identity: 'XXXXXXXX-4564',
  name: 'Dödsboet efter Dan Ek',
  party_id: DODSBO,
  last_in_file_at: '2026-12-01T10:00:00.000Z',
  withdrawn_in_file_at: null,
  never_filed: false,
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requireCompanyAdmin).mockResolvedValue(null)
  vi.mocked(loadKuWithdrawals).mockResolvedValue([])
  vi.mocked(loadKuBorttag).mockResolvedValue([])
  vi.mocked(fetchEntryLines).mockResolvedValue([] as never)
  vi.mocked(dividendsUnpaidAtYearEnd).mockResolvedValue(null)
  vi.mocked(loadShareRegisterData).mockResolvedValue({
    summary: { holders: [{ party_id: ANNA, votes: 600 }, { party_id: BO, votes: 400 }] },
  } as never)
})

describe('loadKu31Status', () => {
  it('one owner: ready, the amount summed over the year and öre dropped for field 574', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 60_000.75 }, { dividend_id: 'd2', party_id: ANNA, amount: 1_000.5 }], [dividendRow('d1'), dividendRow('d2', { payment_date: '2026-12-20' })])
    const status = await loadKu31Status(ctx, 2026)
    expect(status.recipients).toEqual([
      expect.objectContaining({ party_id: ANNA, amount: 61_001.25, reported_amount: 61_001, reported: true, reason: null, identity: 'XXXXXXXX-1231' }),
    ])
    // 31 January 2027 is a Sunday: the last day is Monday 1 February (lag 1930:173 2 §).
    expect(status.deadline).toBe('2027-02-01')
    expect(status.famansforetag_derivation.derived).toBe(true)
    expect(status.blockers).toEqual([])
    expect(status.ready).toBe(true)
  })

  it('leaves out a Swedish legal person and keeps a dödsbo (SFL 19:2)', async () => {
    setup([{ dividend_id: 'd1', party_id: BOLAG, amount: 50_000 }, { dividend_id: 'd1', party_id: DODSBO, amount: 50_000 }])
    const status = await loadKu31Status(ctx, 2026)
    expect(status.recipients.find((r) => r.party_id === BOLAG)).toMatchObject({ reported: false, reason: 'legal_person' })
    expect(status.recipients.find((r) => r.party_id === DODSBO)).toMatchObject({ reported: true, reason: null })
    expect(status.ready).toBe(true)
  })

  it('blocks on a recipient without personnummer, pointing to the person form', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 50_000 }, { dividend_id: 'd1', party_id: BO, amount: 50_000 }])
    vi.mocked(loadRegisterParties).mockResolvedValue(new Map([[ANNA, ALL_PARTIES.get(ANNA)], [BO, PERSON(BO, 'Bo Ek', null)]]) as never)
    const status = await loadKu31Status(ctx, 2026)
    expect(status.ready).toBe(false)
    expect(status.blockers).toEqual([
      expect.objectContaining({ code: 'KU31_PERSONNUMMER_MISSING', party_id: BO, message_sv: expect.stringContaining('Aktiebok') }),
    ])
  })

  it('blocks until the fåmansföretag question and the contact are answered', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 1 }], [dividendRow('d1')], null)
    const status = await loadKu31Status(ctx, 2026)
    expect(status.blockers.map((b) => b.code)).toEqual(['KU31_FAMANS_UNANSWERED', 'KU31_CONTACT_MISSING'])
  })

  it('names a minskning för återbetalning registered in the year, without blocking the file: KU31 or KU32 is not made for it', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 60_000 }])
    expect((await loadKu31Status(ctx, 2026)).warnings).toEqual([])
    mock.setTable('capital_changes', (chain) => {
      // Only a registered minskning för återbetalning of the year, as the filters ask.
      const eq = Object.fromEntries(chain.filter((c) => c.method === 'eq').map((c) => [c.args[0], c.args[1]]))
      const range = chain.filter((c) => c.method === 'gte' || c.method === 'lte').map((c) => c.args)
      return eq.kind === 'minskning' && eq.purpose === 'aterbetalning' && eq.status === 'registered' && JSON.stringify(range) === JSON.stringify([['registered_on', '2026-01-01'], ['registered_on', '2026-12-31']])
        ? { data: [{ id: 'cc-1', registered_on: '2026-09-15', share_count: 0, share_capital_amount: 250_000 }] }
        : { data: [] }
    })
    const status = await loadKu31Status(ctx, 2026)
    expect(status.warnings).toEqual([{ code: 'KU31_REPAYMENT_NOT_INCLUDED', message_sv: expect.stringContaining('Bolaget registrerade 2026-09-15 en minskning av aktiekapitalet för återbetalning med 250 000 kr.') }])
    expect(status.warnings[0]!.message_sv).toContain('"Utdelning inkluderar även utbetalning till aktieägarna vid minskning av aktiekapitalet')
    expect(status.blockers).toEqual([])
    expect(status.ready).toBe(true)
  })

  it('blocks the file while a dividend with a betalningsdag in the year is decided but not booked', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 1 }], [dividendRow('d1'), dividendRow('d3', { status: 'decided' }), dividendRow('d4', { status: 'decided', payment_date: '2027-05-15' })])
    const status = await loadKu31Status(ctx, 2026)
    expect(status.unbooked_dividends).toBe(1)
    expect(status.blockers).toEqual([expect.objectContaining({ code: 'KU31_UNBOOKED_DIVIDEND', message_sv: expect.stringContaining('Bokför eller avbryt den') })])
    expect(status.ready).toBe(false)
    expect(await generateKu31File(ctx, 2026)).toMatchObject({ ok: false, code: 'KU31_NOT_READY' })
  })

  it('a holder resident abroad is left out as kupongskatt and does not block the file for the Swedish ones', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 60_000 }, { dividend_id: 'd1', party_id: JOHN, amount: 30_000 }, { dividend_id: 'd1', party_id: KARI, amount: 10_000 }])
    const status = await loadKu31Status(ctx, 2026)
    expect(status.recipients.find((r) => r.party_id === JOHN)).toMatchObject({ reported: false, reason: 'foreign_resident', identity: 'XXXXXXX4567' })
    expect(status.recipients.find((r) => r.party_id === KARI)).toMatchObject({ reported: false, reason: 'foreign_resident' })
    expect(status.recipients.find((r) => r.party_id === ANNA)).toMatchObject({ reported: true, reason: null })
    expect(status.blockers).toEqual([])
    expect(status.ready).toBe(true)
    vi.mocked(loadFullPersonnummer).mockResolvedValue(new Map([[ANNA, pnr('800101123')]]))
    const file = await generateKu31File(ctx, 2026)
    expect(file.ok && !file.dryRun && file.data.recipients).toBe(1)
  })

  it('leaves out a cancelled dividend (its verifikat reversed by storno)', async () => {
    const rows = [{ dividend_id: 'd1', party_id: ANNA, amount: 60_000 }, { dividend_id: 'd9', party_id: BO, amount: 40_000 }]
    setup(rows, [dividendRow('d1'), dividendRow('d9', { status: 'cancelled' })])
    // Only the dividends asked for, as the .in() filter answers.
    mock.setTable('dividend_distributions', (chain) => {
      const ids = (chain.find((c) => c.method === 'in')?.args[1] ?? []) as string[]
      return { data: rows.filter((r) => ids.includes(r.dividend_id)).map((r) => ({ ...r, share_count: 1, by_class: [] })) }
    })
    const status = await loadKu31Status(ctx, 2026)
    expect(status.recipients.map((r) => r.party_id)).toEqual([ANNA])
    expect(status.dividends.find((d) => d.dividend_id === 'd9')).toMatchObject({ status: 'cancelled' })
  })

  it('says the file is for inkomstår 2026 only (schema 12.0)', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 1 }], [dividendRow('d1', { payment_date: '2025-05-15' })])
    const status = await loadKu31Status(ctx, 2025)
    expect(status.file_supported).toBe(false)
    expect(status.blockers.map((b) => b.code)).toContain('KU31_SCHEMA_YEAR')
  })

  describe('a dividend paid before it was in the register (D 2898 in the ledger)', () => {
    const payoutLine = (id: string, amount: number, date: string) => ({
      journal_entry_id: id,
      account_number: '2898',
      debit_amount: String(amount),
      journal_entries: { id, voucher_series: 'A', voucher_number: 12, entry_date: date, description: 'Utdelning' },
    })

    it('lists the payout and blocks the file until who received it is recorded, in place of "no dividend"', async () => {
      setup([], [])
      vi.mocked(fetchEntryLines)
        .mockResolvedValueOnce([payoutLine('je-pay', 50_000, '2026-04-30')] as never)
        .mockResolvedValueOnce([] as never) // no payout straight from eget kapital
        .mockResolvedValueOnce([{ journal_entry_id: 'je-pay', account_number: '1930' }] as never)
      const status = await loadKu31Status(ctx, 2026)
      expect(status.ledger_payouts).toEqual([{ journal_entry_id: 'je-pay', voucher: 'A12', entry_date: '2026-04-30', description: 'Utdelning', amount: 50_000, account: '2898' }])
      const codes = status.blockers.map((b) => b.code)
      expect(codes).toContain('KU31_LEDGER_PAYOUT')
      expect(codes).not.toContain('KU31_NO_RECIPIENTS')
      expect(status.blockers.find((b) => b.code === 'KU31_LEDGER_PAYOUT')?.message_sv).toBe(
        'En utbetalning på 2898 under 2026 saknar mottagare. Ange vem som fick den under Bolaget, Kapital, innan filen skapas. Ange inte en utdelning som är registrerad med Ny utdelning: då kommer den med två gånger.',
      )
      expect(status.ready).toBe(false)
    })

    it('blocks a file that has register recipients too: it would leave the earlier payout out', async () => {
      setup([{ dividend_id: 'd1', party_id: ANNA, amount: 100_000 }])
      vi.mocked(fetchEntryLines)
        .mockResolvedValueOnce([payoutLine('je-early', 20_000, '2026-02-10'), payoutLine('je-late', 30_000, '2026-11-10')] as never)
        .mockResolvedValueOnce([] as never) // no payout straight from eget kapital
        .mockResolvedValueOnce([{ journal_entry_id: 'je-early', account_number: '1930' }, { journal_entry_id: 'je-late', account_number: '1930' }] as never)
      const status = await loadKu31Status(ctx, 2026)
      expect(status.ledger_payouts.map((p) => p.journal_entry_id)).toEqual(['je-early', 'je-late'])
      expect(status.blockers).toEqual([expect.objectContaining({ code: 'KU31_LEDGER_PAYOUT', message_sv: expect.stringContaining('2 utbetalningar på 2898 under 2026') })])
    })

    it('a decision undone by hand (2898 against eget kapital only) is no payout', async () => {
      setup([], [])
      vi.mocked(fetchEntryLines)
        .mockResolvedValueOnce([payoutLine('je-undo', 50_000, '2026-04-30')] as never)
        .mockResolvedValueOnce([] as never) // no payout straight from eget kapital
        .mockResolvedValueOnce([{ journal_entry_id: 'je-undo', account_number: '2098' }] as never)
      const status = await loadKu31Status(ctx, 2026)
      expect(status.ledger_payouts).toEqual([])
      expect(status.blockers.map((b) => b.code)).toContain('KU31_NO_RECIPIENTS')
    })

    it('a payout annulled by a verifikat imported by SIE (both posted, no storno links them) is no payout', async () => {
      setup([], [])
      vi.mocked(fetchEntryLines)
        .mockResolvedValueOnce([
          { ...payoutLine('je-pay', 15_000, '2026-03-02'), credit_amount: '0' },
          { ...payoutLine('je-annul', 0, '2026-03-02'), credit_amount: '15000' },
        ] as never)
        .mockResolvedValueOnce([] as never) // no payout straight from eget kapital
        .mockResolvedValueOnce([] as never) // nothing on 2898 the year before
        .mockResolvedValueOnce([
          { journal_entry_id: 'je-pay', account_number: '2898', debit_amount: 15_000, credit_amount: 0 },
          { journal_entry_id: 'je-pay', account_number: '1932', debit_amount: 0, credit_amount: 15_000 },
          { journal_entry_id: 'je-annul', account_number: '1932', debit_amount: 15_000, credit_amount: 0 },
          { journal_entry_id: 'je-annul', account_number: '2898', debit_amount: 0, credit_amount: 15_000 },
        ] as never)
      const status = await loadKu31Status(ctx, 2026)
      expect(status.ledger_payouts).toEqual([])
      expect(status.blockers.map((b) => b.code)).not.toContain('KU31_LEDGER_PAYOUT')
    })

    it('leaves the payout of a booked dividend not yet paid to its pay step: it is reported from the register', async () => {
      setup([{ dividend_id: 'd1', party_id: ANNA, amount: 100_000 }], [dividendRow('d1', { status: 'booked', paid_on: null })])
      vi.mocked(fetchEntryLines)
        .mockResolvedValueOnce([payoutLine('je-bank', 100_000, '2026-05-20')] as never)
        .mockResolvedValueOnce([] as never) // no payout straight from eget kapital
        .mockResolvedValueOnce([{ journal_entry_id: 'je-bank', account_number: '1930' }] as never)
      const status = await loadKu31Status(ctx, 2026)
      expect(status.ledger_payouts).toEqual([])
      expect(status.recipients.map((r) => [r.party_id, r.amount])).toEqual([[ANNA, 100_000]])
      expect(status.ready).toBe(true)
    })

    describe('a register dividend paid with a transfer to each holder (the bank feed books one verifikat per transfer)', () => {
      const holders = [
        { dividend_id: 'd1', party_id: ANNA, amount: 60_000 },
        { dividend_id: 'd1', party_id: BO, amount: 40_000 },
      ]
      /** The entry-line reads in the order they come; none left over for the next test. */
      function ledgerReads(...answers: unknown[][]) {
        const queue = [...answers]
        vi.mocked(fetchEntryLines).mockImplementation((async () => queue.shift() ?? []) as never)
      }

      it('booked, not yet marked paid: the transfers are its payout, reported once from the register', async () => {
        setup(holders, [dividendRow('d1', { status: 'booked', paid_on: null })])
        ledgerReads(
          [payoutLine('je-anna', 60_000, '2026-05-20'), payoutLine('je-bo', 40_000, '2026-05-20')],
          [], // no payout straight from eget kapital
          [{ journal_entry_id: 'je-anna', account_number: '1930' }, { journal_entry_id: 'je-bo', account_number: '1930' }],
        )
        const status = await loadKu31Status(ctx, 2026)
        expect(status.ledger_payouts).toEqual([])
        expect(status.recipients.map((r) => [r.party_id, r.amount])).toEqual([[ANNA, 60_000], [BO, 40_000]])
        expect(status.ready).toBe(true)
      })

      it('marked paid against one transfer (one verifikat per dividend): the other transfer is its payout too', async () => {
        setup(holders, [dividendRow('d1', { status: 'paid', payout_entry_id: 'je-anna' })])
        ledgerReads(
          // The year's 2898 lines; the dividend names je-anna, so je-bo is the one left.
          [payoutLine('je-anna', 60_000, '2026-05-20'), payoutLine('je-bo', 40_000, '2026-05-20')],
          [], // no payout straight from eget kapital
          [{ journal_entry_id: 'je-bo', account_number: '1930' }],
          // The verifikat the dividend is marked paid with.
          [payoutLine('je-anna', 60_000, '2026-05-20')],
        )
        const status = await loadKu31Status(ctx, 2026)
        expect(status.ledger_payouts).toEqual([])
        expect(status.blockers.map((b) => b.code)).not.toContain('KU31_LEDGER_PAYOUT')
        expect(status.ready).toBe(true)
      })

      it('the transfer that paid the rest of last year\'s dividend is not matched again against this year\'s payout of the same amount', async () => {
        // Paid in 2025 with a transfer each; the same 40 000 kr goes out in 2026 before a 2026 dividend is in the register.
        setup(holders, [dividendRow('d1', { decided_on: '2025-05-01', record_date: '2025-05-01', payment_date: '2025-05-20', status: 'paid', paid_on: '2025-05-20', payout_entry_id: 'je-anna-25' })])
        ledgerReads(
          [payoutLine('je-anna-25', 60_000, '2025-05-20'), payoutLine('je-bo-25', 40_000, '2025-05-20'), payoutLine('je-bo-26', 40_000, '2026-05-20')],
          [], // no payout straight from eget kapital
          [{ journal_entry_id: 'je-bo-25', account_number: '1930' }, { journal_entry_id: 'je-bo-26', account_number: '1930' }],
          [payoutLine('je-anna-25', 60_000, '2025-05-20')],
        )
        const status = await loadKu31Status(ctx, 2026)
        expect(status.ledger_payouts.map((p) => p.journal_entry_id)).toEqual(['je-bo-26'])
        expect(status.blockers.map((b) => b.code)).toContain('KU31_LEDGER_PAYOUT')
      })

      it('a transfer beyond what the dividend leaves unpaid is still a payout without recipients', async () => {
        setup(holders, [dividendRow('d1', { status: 'paid', payout_entry_id: 'je-anna' })])
        ledgerReads(
          [payoutLine('je-anna', 60_000, '2026-05-20'), payoutLine('je-other', 25_000, '2026-06-01')],
          [], // no payout straight from eget kapital
          [{ journal_entry_id: 'je-other', account_number: '1930' }],
          [payoutLine('je-anna', 60_000, '2026-05-20')],
        )
        const status = await loadKu31Status(ctx, 2026)
        expect(status.ledger_payouts.map((p) => p.journal_entry_id)).toEqual(['je-other'])
        expect(status.blockers.map((b) => b.code)).toContain('KU31_LEDGER_PAYOUT')
      })
    })
  })
})

describe('loadKu31Status: kontrolluppgifter an earlier file carried', () => {
  it('lists what the next file withdraws, compared by the recipients already numbered', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 60_000 }, { dividend_id: 'd1', party_id: BO, amount: 40_000 }])
    specRows.push({ party_id: ANNA, specification_number: 1 })
    vi.mocked(loadKuWithdrawals).mockResolvedValue([WITHDRAWAL])
    const status = await loadKu31Status(ctx, 2026)
    expect(status.withdrawals).toEqual([WITHDRAWAL])
    // Bo has no field 570 yet: he is in no earlier file, so nothing of his can be carried again.
    expect(loadKuWithdrawals).toHaveBeenCalledWith(COMPANY, 'KU31', 2026, [{ party_id: ANNA, specification_number: 1, name: 'Anna Ek' }])
    expect(status.ready).toBe(true)
  })

  it('a year whose dividends were all cancelled after a file still gets one, of borttag only', async () => {
    setup([], [dividendRow('d1', { status: 'cancelled' })])
    vi.mocked(loadKuWithdrawals).mockResolvedValue([WITHDRAWAL])
    const status = await loadKu31Status(ctx, 2026)
    expect(status.blockers.map((b) => b.code)).not.toContain('KU31_NO_RECIPIENTS')
    expect(status.ready).toBe(true)
  })

  it('a withdrawal said never filed does not make a file', async () => {
    setup([], [dividendRow('d1', { status: 'cancelled' })])
    vi.mocked(loadKuWithdrawals).mockResolvedValue([{ ...WITHDRAWAL, never_filed: true }])
    const status = await loadKu31Status(ctx, 2026)
    expect(status.blockers.map((b) => b.code)).toContain('KU31_NO_RECIPIENTS')
  })
})

describe('generateKu31File', () => {
  it('three owners: one KU31 each with full personnummer, numbered, stamped as generated', async () => {
    setup([
      { dividend_id: 'd1', party_id: ANNA, amount: 60_000 },
      { dividend_id: 'd1', party_id: BO, amount: 30_000 },
      { dividend_id: 'd1', party_id: CIA, amount: 10_000 },
    ])
    vi.mocked(loadFullPersonnummer).mockResolvedValue(new Map([[ANNA, pnr('800101123')], [BO, pnr('750615234')], [CIA, pnr('900203345')]]))
    const outcome = await generateKu31File(ctx, 2026)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.recipients).toBe(3)
    expect(outcome.data.total_reported).toBe(100_000)
    expect(outcome.data.filename).toBe(`KU31_2026_${ORG}.xml`)
    const xml = outcome.data.xml
    expect(xml.match(/<ku:KU31>/g)).toHaveLength(3)
    expect(xml).toContain(`<ku:Inkomsttagare faltkod="215">${pnr('800101123').replace('-', '')}</ku:Inkomsttagare>`)
    expect(xml).toContain('<ku:Delagare faltkod="061">1</ku:Delagare>')
    expect(xml).toContain('<ku:Fornamn faltkod="216">Anna</ku:Fornamn>')
    expect(mock.payloads('ku31_specification_numbers', 'insert')).toEqual([
      { company_id: COMPANY, income_year: 2026, party_id: ANNA, specification_number: 1 },
      { company_id: COMPANY, income_year: 2026, party_id: BO, specification_number: 2 },
      { company_id: COMPANY, income_year: 2026, party_id: CIA, specification_number: 3 },
    ])
    expect(mock.payloads('ku31_filings', 'update')[0]).toMatchObject({ last_generated_by: USER })
  })

  it('an estate and a company: the estate is reported, the company is not', async () => {
    setup([{ dividend_id: 'd1', party_id: BOLAG, amount: 70_000 }, { dividend_id: 'd1', party_id: DODSBO, amount: 30_000 }])
    vi.mocked(loadFullPersonnummer).mockResolvedValue(new Map([[DODSBO, pnr('400101456')]]))
    const outcome = await generateKu31File(ctx, 2026)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.recipients).toBe(1)
    expect(outcome.data.xml).not.toContain(ORG.slice(2) + '</ku:Inkomsttagare>')
    expect(outcome.data.xml).toContain('<ku:UtbetaldUtdelning faltkod="574">30000</ku:UtbetaldUtdelning>')
  })

  it('refuses while a recipient misses a personnummer, and never decrypts anything', async () => {
    setup([{ dividend_id: 'd1', party_id: BO, amount: 50_000 }])
    vi.mocked(loadRegisterParties).mockResolvedValue(new Map([[BO, PERSON(BO, 'Bo Ek', null)]]) as never)
    const outcome = await generateKu31File(ctx, 2026)
    expect(outcome).toMatchObject({ ok: false, code: 'KU31_NOT_READY' })
    expect(loadFullPersonnummer).not.toHaveBeenCalled()
  })

  it('is for an owner or administrator only', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 1 }])
    vi.mocked(requireCompanyAdmin).mockResolvedValue({ ok: false, code: 'FORBIDDEN' })
    expect(await generateKu31File(ctx, 2026)).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(loadFullPersonnummer).not.toHaveBeenCalled()
  })

  it('withdraws first what an earlier file carried and the registers no longer give, then records what this file carried', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 60_000 }])
    vi.mocked(loadFullPersonnummer).mockResolvedValue(new Map([[ANNA, pnr('800101123')]]))
    const old = pnr('400101456').replace('-', '')
    vi.mocked(loadKuBorttag).mockResolvedValue([{ id: 'w1', identity: old, specification_number: 4 }])
    const outcome = await generateKu31File(ctx, 2026)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data).toMatchObject({ recipients: 1, withdrawals: 1 })
    const xml = outcome.data.xml
    const borttag = xml.indexOf('<ku:Borttag faltkod="205">1</ku:Borttag>')
    expect(borttag).toBeGreaterThan(-1)
    expect(borttag).toBeLessThan(xml.indexOf('<ku:UtbetaldUtdelning'))
    expect(xml).toContain(`<ku:Inkomsttagare faltkod="215">${old}</ku:Inkomsttagare>`)
    expect(loadKuBorttag).toHaveBeenCalledWith(COMPANY, 'KU31', 2026, [{ party_id: ANNA, specification_number: 1, name: 'Anna Ek' }])
    expect(recordKuFile).toHaveBeenCalledWith(ctx, 'KU31', 2026, [{ party_id: ANNA, specification_number: 1, name: 'Anna Ek' }], ['w1'])
  })

  it('a file of borttag only when every dividend of the year was cancelled', async () => {
    setup([], [dividendRow('d1', { status: 'cancelled' })])
    vi.mocked(loadKuWithdrawals).mockResolvedValue([WITHDRAWAL])
    vi.mocked(loadKuBorttag).mockResolvedValue([{ id: 'w1', identity: pnr('400101456').replace('-', ''), specification_number: 4 }])
    const outcome = await generateKu31File(ctx, 2026)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data).toMatchObject({ recipients: 0, withdrawals: 1, total_reported: 0 })
    expect(outcome.data.xml.match(/<ku:KU31>/g)).toHaveLength(1)
    expect(outcome.data.xml).not.toContain('UtbetaldUtdelning')
    expect(recordKuFile).toHaveBeenCalledWith(ctx, 'KU31', 2026, [], ['w1'])
  })

  it('refuses when a withdrawn kontrolluppgift\'s personnummer does not read, and records nothing', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 60_000 }])
    vi.mocked(loadFullPersonnummer).mockResolvedValue(new Map([[ANNA, pnr('800101123')]]))
    vi.mocked(loadKuBorttag).mockResolvedValue(null)
    expect(await generateKu31File(ctx, 2026)).toMatchObject({ ok: false, code: 'KU31_NOT_READY', details: { blockers: [{ code: 'KU31_BORTTAG_UNREADABLE' }] } })
    expect(recordKuFile).not.toHaveBeenCalled()
  })
})

describe('saveKu31Settings', () => {
  it('stores the confirmed answer with what the aktiebok suggested', async () => {
    setup([], [], null)
    await saveKu31Settings(ctx, 2026, { famansforetag: false, contact_name: ' Anna Ek ', contact_email: '' })
    expect(mock.payloads('ku31_filings', 'insert')[0]).toMatchObject({
      company_id: COMPANY,
      income_year: 2026,
      famansforetag: false,
      famansforetag_derived: true,
      famansforetag_confirmed_by: USER,
      contact_name: 'Anna Ek',
      contact_email: null,
    })
  })
})

describe('splitName', () => {
  it('takes the last word as surname', () => {
    expect(splitName('Anna Maria Ek')).toEqual({ first: 'Anna Maria', last: 'Ek' })
    expect(splitName('Ek')).toEqual({ first: null, last: null })
  })

  it('reads a holder the company register wrote surname first', () => {
    expect(splitName('Ek, Anna Maria')).toEqual({ first: 'Anna Maria', last: 'Ek' })
  })
})


describe('loadKu31Status: dividends only the ledger has, unpaid when the year ended', () => {
  it('warns about them by their verifikat without blocking the file: the ledger does not say which day they could be drawn', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 100_000 }])
    vi.mocked(dividendsUnpaidAtYearEnd).mockResolvedValue({ amount: 60_000, decisions: [{ voucher: 'A31', decided_on: '2026-12-10' }] })
    const status = await loadKu31Status(ctx, 2026)
    expect(status.warnings).toEqual([{ code: 'KU31_UNPAID_DIVIDEND', message_sv: expect.stringContaining('så det är inte med i filen'), vouchers: 'A31 (2026-12-10)', amount: 60_000 }])
    expect(status.ready).toBe(true)
    expect(vi.mocked(dividendsUnpaidAtYearEnd).mock.calls[0]!.slice(1, 3)).toEqual([COMPANY, 2026])
  })
})

describe('loadKu31Status: a dividend paid straight from eget kapital (D 2091 / K bank, no 2898)', () => {
  const line = (id: string, account: string, debit: number, credit: number) => ({
    journal_entry_id: id,
    account_number: account,
    debit_amount: String(debit),
    credit_amount: String(credit),
    journal_entries: { id, voucher_series: 'B', voucher_number: 31, entry_date: '2026-05-20', description: 'Aktieutdelning' },
  })
  const payout = [line('je-31', '2091', 600_000, 0), line('je-31', '1930', 0, 600_000)]
  /** The entry-line reads in order: the year's 2898 lines, its 2091 and 2098 debits, every line of those verifikat. */
  function ledgerReads(...answers: unknown[][]) {
    const queue = [...answers]
    vi.mocked(fetchEntryLines).mockImplementation((async () => queue.shift() ?? []) as never)
  }

  it('warns about it by its verifikat without blocking the file, since only the person knows it was a dividend', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 100_000 }])
    ledgerReads([], [payout[0]!], payout)
    const status = await loadKu31Status(ctx, 2026)
    expect(status.ledger_payouts).toEqual([])
    expect(status.equity_payouts).toEqual([{ journal_entry_id: 'je-31', voucher: 'B31', entry_date: '2026-05-20', description: 'Aktieutdelning', amount: 600_000, account: '2091' }])
    expect(status.blockers.map((b) => b.code)).not.toContain('KU31_LEDGER_PAYOUT')
    expect(status.warnings).toEqual([
      {
        code: 'KU31_EQUITY_PAYOUT',
        message_sv:
          'Ett verifikat under 2026 minskar eget kapital mot en tillgång utan att någon mottagare finns i utdelningsregistret: B31 2026-05-20 (600 000 kr från 2091). Är det en utdelning som inte redan finns i registret, ange vem som fick den under Bolaget, Kapital, så kommer den med i filen.',
      },
    ])
    expect(status.ready).toBe(true)
  })

  it('names nothing once a dividend in the register names the verifikat', async () => {
    setup([{ dividend_id: 'd1', party_id: ANNA, amount: 600_000 }], [dividendRow('d1', { origin: 'ledger', payout_entry_id: 'je-31' })])
    ledgerReads([], [payout[0]!], payout)
    const status = await loadKu31Status(ctx, 2026)
    expect(status.equity_payouts).toEqual([])
    expect(status.warnings).toEqual([])
  })
})
