/**
 * The owner tax services against a table-mocked database: the K10 year
 * from the aktiebok, dividends, payroll and the owner's inputs; the owner
 * loan register's writes with the låneförbud warnings; KU20's recipients.
 * The registers W1 and W3 own are mocked to fixed answers.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

vi.mock('@/lib/bolaget/share-register', () => ({ loadShareRegisterData: vi.fn() }))
vi.mock('@/lib/bolaget/capital/dividends', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bolaget/capital/dividends')>()),
  loadDividends: vi.fn(),
  loadDistributions: vi.fn(),
  payoutsNotCountedAsReceived: vi.fn(),
  equityPayoutsAwaitingRecipients: vi.fn().mockResolvedValue([]),
}))
vi.mock('@/lib/bolaget/capital/contributions', () => ({ loadContributions: vi.fn() }))
vi.mock('@/lib/bolaget/capital/ku31', () => ({
  loadKu31Settings: vi.fn(),
  famansDerivationFor: vi.fn(),
  companyIdentity: vi.fn(),
  kuRecipientIdentity: vi.fn(),
  unreadablePersonnummer: vi.fn(),
  unreadableWithdrawal: vi.fn(),
  carriedRecipients: () => [],
  stockholmTimestamp: () => '2027-01-10T09:30:00',
  KU31_PROGRAM_NAME: 'Accounted',
}))
vi.mock('@/lib/bolaget/capital/ku-file-identifiers', () => ({ loadKuWithdrawals: vi.fn(async () => []), loadKuBorttag: vi.fn(), recordKuFile: vi.fn() }))
vi.mock('@/lib/bolaget/people', async (importOriginal) => ({
  checkPartyRef: (await importOriginal<typeof import('@/lib/bolaget/people')>()).checkPartyRef,
  PartyRefError: (await importOriginal<typeof import('@/lib/bolaget/people')>()).PartyRefError,
  loadRegisterParties: vi.fn(),
  ensureRegisterParty: vi.fn(),
  assertPartiesInCompany: vi.fn(),
  loadFullPersonnummer: vi.fn(),
  loadSavedCountries: vi.fn(async () => new Map()),
}))
vi.mock('../payroll', async (importOriginal) => ({ ...(await importOriginal<typeof import('../payroll')>()), loadPayrollCashPay: vi.fn() }))
vi.mock('../ledger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ledger')>()),
  accountRangeMovement: vi.fn(),
  accountRangeBalance: vi.fn(),
  loanAccountBalances: vi.fn(),
}))
vi.mock('../insiders', async (importOriginal) => ({ ...(await importOriginal<typeof import('../insiders')>()), loadInsiderTimeline: vi.fn() }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => '2026-10-29',
}))

const { loadShareRegisterData } = await import('@/lib/bolaget/share-register')
const { loadDividends, loadDistributions, payoutsNotCountedAsReceived, equityPayoutsAwaitingRecipients } = await import('@/lib/bolaget/capital/dividends')
const { loadContributions } = await import('@/lib/bolaget/capital/contributions')
const { loadKu31Settings, famansDerivationFor, companyIdentity } = await import('@/lib/bolaget/capital/ku31')
const { loadRegisterParties, ensureRegisterParty } = await import('@/lib/bolaget/people')
const { loadPayrollCashPay } = await import('../payroll')
const { loadInsiderTimeline } = await import('../insiders')
const { accountRangeMovement, accountRangeBalance, loanAccountBalances } = await import('../ledger')
const { loadOwnerLoansView, loadBoardLoansNote } = await import('../loans-view')
const { loadK10Year, saveK10Inputs, k10PdfBlockedReason } = await import('../k10')
const { createOwnerLoan, updateOwnerLoan, setLoanInterest } = await import('../loans')
const { loadKu20Status } = await import('../ku20')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const ANNA = '00000000-0000-4000-8000-0000000b0001'
const BO = '00000000-0000-4000-8000-0000000b0002'
const HOLDING = '00000000-0000-4000-8000-0000000b0003'
const LOAN = '00000000-0000-4000-8000-0000000e0001'
const CLASS_A = '00000000-0000-4000-8000-0000000ca001'

const PARTIES = new Map([
  [ANNA, { party_id: ANNA, name: 'Anna Ek', kind: 'person', org_number: null, personnummer_masked: 'XXXXXXXX-1234', foreign_id_masked: null, birth_date: null, address: null, email: null }],
  [BO, { party_id: BO, name: 'Bo Ek', kind: 'person', org_number: null, personnummer_masked: null, foreign_id_masked: null, birth_date: null, address: null, email: null }],
  [HOLDING, { party_id: HOLDING, name: 'Holding AB', kind: 'company', org_number: '5560000000', personnummer_masked: null, foreign_id_masked: null, birth_date: null, address: null, email: null }],
])

function ev(over: Record<string, unknown>) {
  return {
    id: `ev-${String(over.event_number)}`, event_date: '2020-01-10', kind: 'bildande', share_class_id: CLASS_A, to_share_class_id: null, from_party_id: null,
    to_party_id: ANNA, range_start: 1, range_end: 1_000, transfer_reason: null, price_total: 25_000, ratio: null, aktiebrev_number: null, aktiebrev_action: null,
    counterparty_party_id: null, note_status: null, corrects_event_id: null, registered_on: null, decision_id: null, document_id: null, journal_entry_id: null,
    note: null, created_at: '2020-01-10T00:00:00Z', ...over,
  }
}

const EVENTS = [
  ev({ event_number: 1 }),
  ev({ event_number: 2, event_date: '2024-06-01', kind: 'overlatelse', from_party_id: ANNA, to_party_id: HOLDING, range_start: 601, range_end: 1_000, transfer_reason: 'kop', price_total: 400_000 }),
]

function registerAtStart() {
  return {
    as_of: '2025-12-31',
    events: EVENTS,
    summary: {
      total_shares: 1_000,
      total_votes: 1_000,
      classes: [],
      holders: [
        { party_id: ANNA, shares: 600, votes: 600, capital_pct: 60, votes_pct: 60, by_class: [], ranges: [{ share_class_id: CLASS_A, party_id: ANNA, range_start: 1, range_end: 600 }] },
        { party_id: HOLDING, shares: 400, votes: 400, capital_pct: 40, votes_pct: 40, by_class: [], ranges: [{ share_class_id: CLASS_A, party_id: HOLDING, range_start: 601, range_end: 1_000 }] },
      ],
    },
    parties: PARTIES,
  }
}

let mock: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

function timeline(snapshot: { holders?: Array<[string, number]>; board?: string[]; ceo?: string[] } = {}) {
  const s = { holders: new Map(snapshot.holders ?? []), board: new Set(snapshot.board ?? []), ceo: new Set(snapshot.ceo ?? []) }
  vi.mocked(loadInsiderTimeline).mockResolvedValue(() => s)
}

beforeEach(() => {
  vi.clearAllMocks()
  mock = createTableMockSupabase({ k10_owner_inputs: { data: [] }, owner_loans: { data: { id: LOAN } }, parties: { data: [] } })
  ctx = { supabase: mock.supabase as never, companyId: COMPANY, userId: USER, log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never }
  vi.mocked(loadShareRegisterData).mockResolvedValue(registerAtStart() as never)
  vi.mocked(loadDividends).mockResolvedValue([
    { id: 'div-1', status: 'paid', payment_date: '2026-05-15' },
    { id: 'div-2', status: 'decided', payment_date: '2026-06-15' },
    { id: 'div-3', status: 'paid', payment_date: '2025-05-15' },
  ] as never)
  vi.mocked(loadDistributions).mockResolvedValue(new Map([['div-1', [{ party_id: ANNA, share_count: 600, amount: 60_000, by_class: [] }, { party_id: HOLDING, share_count: 400, amount: 40_000, by_class: [] }]]]))
  vi.mocked(loadContributions).mockResolvedValue([])
  vi.mocked(payoutsNotCountedAsReceived).mockResolvedValue([])
  vi.mocked(equityPayoutsAwaitingRecipients).mockResolvedValue([])
  vi.mocked(accountRangeMovement).mockResolvedValue(0)
  vi.mocked(accountRangeBalance).mockResolvedValue(0)
  vi.mocked(loadKu31Settings).mockResolvedValue({ famansforetag: true } as never)
  vi.mocked(famansDerivationFor).mockResolvedValue({ derived: true, top_four_votes_pct: 100, holders: 2 })
  vi.mocked(loadRegisterParties).mockImplementation(async (_c, ids) => new Map(ids.filter((id) => PARTIES.has(id)).map((id) => [id, PARTIES.get(id)!])) as never)
  vi.mocked(loadPayrollCashPay).mockResolvedValue({
    year: 2025,
    total: 1_500_000,
    runs: 12,
    payments: [], opening_balances: [], opening_balance_amount: 0, board_fees: [],
    employees: [
      { employee_id: 'emp-bo', name: 'Bo Ek', amount: 800_000 },
      { employee_id: 'emp-anna', name: 'Anna  ek', amount: 700_000 },
    ],
  })
  vi.mocked(ensureRegisterParty).mockResolvedValue(BO)
  timeline()
})

describe('loadK10Year', () => {
  it('computes the underlag of each natural-person owner from the registers, the dividends and the payroll', async () => {
    const view = await loadK10Year(ctx, 2026)
    expect(vi.mocked(loadShareRegisterData).mock.calls[0]![1]).toBe('2025-12-31')
    expect(vi.mocked(loadPayrollCashPay).mock.calls[0]![2]).toBe(2025)
    expect(view).toMatchObject({ supported: true, start_date: '2025-12-31', famansforetag: { value: true, confirmed: true }, total_shares_at_start: 1_000 })
    expect(view.company_holders).toEqual([{ party_id: HOLDING, name: 'Holding AB', shares: 400 }])
    expect(view.owners).toHaveLength(1)
    const anna = view.owners[0]!
    expect(anna).toMatchObject({ party_id: ANNA, identity: 'XXXXXXXX-1234', shares_at_start: 600, dividend_received: 60_000, warnings: [] })
    // Bildande 25 000 kr for 1 000 shares, 600 of them kept.
    expect(anna.cost_basis).toMatchObject({ register_amount: 15_000, complete: true })
    expect(anna.own_pay_employees.map((e) => e.employee_id)).toEqual(['emp-anna'])
    // 0.6 x 322 400 + 50 % x (0.6 x 1 500 000 - 644 800) = 193 440 + 127 600.
    expect(anna.result).toMatchObject({ basic_amount: 193_440, wage_space: 127_600, capital_interest: 0, annual_limit: 321_040, dividend: 60_000, saved_space_carried_forward: 261_040 })
  })

  it('uses what the owner entered over the books', async () => {
    mock.setTable('k10_owner_inputs', { data: [{ party_id: ANNA, saved_dividend_space: 100_000, cost_basis_override: 500_000, payroll_base_override: null, own_pay_override: 0, uses_basic_amount: true, note: null, updated_at: '2026-10-01' }] })
    const anna = (await loadK10Year(ctx, 2026)).owners[0]!
    expect(anna.inputs_saved).toBe(true)
    // (500 000 - 100 000) x 11.55 % = 46 200; own pay 0 caps the lönebaserat utrymme at 0.
    expect(anna.result).toMatchObject({ capital_interest: 46_200, wage_space: 0, total_limit: 193_440 + 46_200 + 100_000 })
  })

  it('names a minskning för återbetalning registered in the year: the underlag does not count it yet', async () => {
    expect((await loadK10Year(ctx, 2026)).owners[0]!.warnings.map((w) => w.code)).not.toContain('K10_REPAYMENT_NOT_INCLUDED')
    // With indragning of 100 shares: an inlösen, KU32, and the gain treated as utdelning (IL 57:2).
    mock.setTable('capital_changes', { data: [{ id: 'cc-1', registered_on: '2026-09-15', share_count: 100, share_capital_amount: 2_500 }] })
    const anna = (await loadK10Year(ctx, 2026)).owners[0]!
    const w = anna.warnings.find((x) => x.code === 'K10_REPAYMENT_NOT_INCLUDED')!
    expect(w.message_sv).toContain('Bolaget registrerade 2026-09-15 en minskning av aktiekapitalet för återbetalning med 2 500 kr.')
    expect(w.message_sv).toContain('"Till avyttring räknas även inlösen av delägarrätter och fordringsrätter."')
    expect(w.message_sv).toContain('57 kap. 2 § IL')
    // The figures are unchanged: a warning only.
    expect(anna.result).toMatchObject({ dividend: 60_000, saved_space_carried_forward: 261_040 })
  })

  it('splits the grundbelopp by the holdings in other fåmansföretag, and asks for them after an old "used elsewhere"', async () => {
    mock.setTable('k10_owner_inputs', { data: [{ party_id: ANNA, saved_dividend_space: 0, cost_basis_override: null, payroll_base_override: null, own_pay_override: null, other_holdings_pct: 90, uses_basic_amount: true, note: null, updated_at: null }] })
    // 60 % here and 90 % elsewhere: 322 400 x 60 / 150.
    expect((await loadK10Year(ctx, 2026)).owners[0]!.result!.basic_amount).toBe(128_960)
    mock.setTable('k10_owner_inputs', { data: [{ party_id: ANNA, saved_dividend_space: 0, cost_basis_override: null, payroll_base_override: null, own_pay_override: null, other_holdings_pct: null, uses_basic_amount: false, note: null, updated_at: null }] })
    const legacy = (await loadK10Year(ctx, 2026)).owners[0]!
    expect(legacy.result!.basic_amount).toBe(0)
    expect(legacy.warnings.map((w) => w.code)).toContain('K10_OTHER_HOLDINGS_MISSING')
  })

  it('warns when the owner is not on the payroll by name, and when a gift leaves the cost basis open', async () => {
    vi.mocked(loadPayrollCashPay).mockResolvedValue({ year: 2025, total: 800_000, runs: 12, payments: [], opening_balances: [], opening_balance_amount: 0, board_fees: [], employees: [{ employee_id: 'emp-bo', name: 'Bo Ek', amount: 800_000 }] })
    vi.mocked(loadShareRegisterData).mockResolvedValue({
      ...registerAtStart(),
      events: [EVENTS[0], { ...EVENTS[1], transfer_reason: 'gava', price_total: null, to_party_id: HOLDING }, ev({ event_number: 3, event_date: '2025-02-01', kind: 'overlatelse', from_party_id: ANNA, to_party_id: ANNA, range_start: 1, range_end: 600, transfer_reason: 'arv', price_total: null })],
    } as never)
    const anna = (await loadK10Year(ctx, 2026)).owners[0]!
    expect(anna.warnings.map((w) => w.code).sort()).toEqual(['K10_COST_BASIS_INCOMPLETE', 'K10_OWN_PAY_UNMATCHED', 'K10_QUALIFIED_UNANSWERED'])
    expect(anna.qualified).toEqual({ value: null, source: null })
  })

  it('makar named on one row share one lönebaserat utrymme, and their pay counts for each other\'s cap', async () => {
    vi.mocked(loadShareRegisterData).mockResolvedValue({
      ...registerAtStart(),
      summary: {
        total_shares: 1_000,
        total_votes: 1_000,
        classes: [],
        holders: [
          { party_id: ANNA, shares: 500, votes: 500, capital_pct: 50, votes_pct: 50, by_class: [], ranges: [{ share_class_id: CLASS_A, party_id: ANNA, range_start: 1, range_end: 500 }] },
          { party_id: BO, shares: 500, votes: 500, capital_pct: 50, votes_pct: 50, by_class: [], ranges: [{ share_class_id: CLASS_A, party_id: BO, range_start: 501, range_end: 1_000 }] },
        ],
      },
    } as never)
    vi.mocked(loadPayrollCashPay).mockResolvedValue({ year: 2025, total: 1_500_000, runs: 12, payments: [], opening_balances: [], opening_balance_amount: 0, board_fees: [], employees: [{ employee_id: 'emp-anna', name: 'Anna Ek', amount: 1_500_000 }] })
    mock.setTable('k10_owner_inputs', { data: [{ party_id: ANNA, saved_dividend_space: 0, cost_basis_override: null, payroll_base_override: null, own_pay_override: null, uses_basic_amount: true, spouse_party_id: BO, note: null, updated_at: '2026-10-01' }] })
    const view = await loadK10Year(ctx, 2026)
    const anna = view.owners.find((o) => o.party_id === ANNA)!
    const bo = view.owners.find((o) => o.party_id === BO)!
    expect(anna.spouse).toEqual({ party_id: BO, name: 'Bo Ek' })
    expect(bo.spouse).toEqual({ party_id: ANNA, name: 'Anna Ek' })
    // 50 % x (1 500 000 - 644 800) = 427 600, 213 800 each; Bo's cap is 50 x Anna's pay.
    expect(anna.result!.wage_space).toBe(213_800)
    expect(bo.result!.wage_space).toBe(213_800)
    expect(bo.warnings.map((w) => w.code)).not.toContain('K10_OWN_PAY_UNMATCHED')
  })

  /** Anna and Bo, makar at the start of 2026, with the shares and the payroll given. */
  function makar(shares: { anna: number; bo: number }, employees: Array<{ employee_id: string; name: string; amount: number }>) {
    vi.mocked(loadShareRegisterData).mockResolvedValue({
      ...registerAtStart(),
      summary: {
        total_shares: shares.anna + shares.bo,
        total_votes: shares.anna + shares.bo,
        classes: [],
        holders: [
          { party_id: ANNA, shares: shares.anna, votes: shares.anna, capital_pct: 0, votes_pct: 0, by_class: [], ranges: [{ share_class_id: CLASS_A, party_id: ANNA, range_start: 1, range_end: shares.anna }] },
          { party_id: BO, shares: shares.bo, votes: shares.bo, capital_pct: 0, votes_pct: 0, by_class: [], ranges: [{ share_class_id: CLASS_A, party_id: BO, range_start: shares.anna + 1, range_end: shares.anna + shares.bo }] },
        ],
      },
    } as never)
    const total = employees.reduce((n, e) => n + e.amount, 0)
    vi.mocked(loadPayrollCashPay).mockResolvedValue({ year: 2025, total, runs: 12, payments: [], opening_balances: [], opening_balance_amount: 0, board_fees: [], employees })
    mock.setTable('k10_owner_inputs', { data: [{ party_id: ANNA, saved_dividend_space: 0, cost_basis_override: null, payroll_base_override: null, own_pay_override: null, uses_basic_amount: true, spouse_party_id: BO, note: null, updated_at: '2026-10-01' }] })
  }

  it("caps makar at 50 times the higher of their pays, not the sum: Skatteverket's Amy and Gedion (IL 57:16 tredje stycket)", async () => {
    // Beräkna ditt gränsbelopp, "Lönebaserat utrymme för makar": 4 000 000 kr paid in 2025, Amy (60 %)
    // 500 000 and Gedion (40 %) 300 000; "Amy hade högst kontant ersättning (500 000 kronor)": at most
    // 25 000 000 kr (50 x 500 000) each. Summed, the cap read 40 000 000.
    makar({ anna: 600, bo: 400 }, [
      { employee_id: 'emp-staff', name: 'Cia Berg', amount: 3_200_000 },
      { employee_id: 'emp-anna', name: 'Anna Ek', amount: 500_000 },
      { employee_id: 'emp-bo', name: 'Bo Ek', amount: 300_000 },
    ])
    const view = await loadK10Year(ctx, 2026)
    const anna = view.owners.find((o) => o.party_id === ANNA)!
    const bo = view.owners.find((o) => o.party_id === BO)!
    const line = (o: typeof anna, key: string) => o.result!.lines.find((l) => l.key === key)!
    for (const owner of [anna, bo]) {
      expect(line(owner, 'own_pay').amount).toBe(500_000)
      expect(line(owner, 'own_pay').detail_sv).toBe('Den högsta av makarnas löner 2025: Anna Ek 500 000 kr, Bo Ek 300 000 kr')
      expect(line(owner, 'own_pay_cap').amount).toBe(25_000_000)
      expect(owner.own_pay_employees.map((e) => e.employee_id)).toEqual(['emp-anna'])
      expect(owner.warnings.map((w) => w.code)).not.toContain('K10_OWN_PAY_UNMATCHED')
    }
    // (4 000 000 - 644 800) x 0,5 = 1 677 600: 60 % and 40 %.
    expect(anna.result!.wage_space).toBe(1_006_560)
    expect(bo.result!.wage_space).toBe(671_040)
  })

  it('where the cap binds, makar get 50 times the higher pay, not 50 times the two pays together', async () => {
    // 50/50, löneunderlag 4 000 000: 838 800 each before the cap. Pay 10 000 and 6 000: 50 x 10 000 = 500 000
    // (the sum would allow 800 000).
    makar({ anna: 500, bo: 500 }, [
      { employee_id: 'emp-staff', name: 'Cia Berg', amount: 3_984_000 },
      { employee_id: 'emp-anna', name: 'Anna Ek', amount: 10_000 },
      { employee_id: 'emp-bo', name: 'Bo Ek', amount: 6_000 },
    ])
    const view = await loadK10Year(ctx, 2026)
    expect(view.owners).toHaveLength(2)
    for (const owner of view.owners) {
      expect(owner.result!.lines.find((l) => l.key === 'wage_space_before_cap')!.amount).toBe(838_800)
      expect(owner.result!.wage_space).toBe(500_000)
      expect(owner.blankett!.fields.find((f) => f.code === '4521')!.value).toBe(500_000)
    }
  })

  describe('the takbelopp is shared in the närståendekrets, per company and year (IL 57:20 a)', () => {
    /** Makar 50/50 (gränsbelopp 375 000 each: 161 200 + 213 800) with the 2026 dividends given. */
    async function makarWithDividends(anna: number, bo: number) {
      makar({ anna: 500, bo: 500 }, [{ employee_id: 'emp-anna', name: 'Anna Ek', amount: 1_500_000 }])
      vi.mocked(loadDistributions).mockResolvedValue(
        new Map([['div-1', [{ party_id: ANNA, share_count: 500, amount: anna, by_class: [] }, { party_id: BO, share_count: 500, amount: bo, by_class: [] }]]]),
      )
      const view = await loadK10Year(ctx, 2026)
      return { anna: view.owners.find((o) => o.party_id === ANNA)!, bo: view.owners.find((o) => o.party_id === BO)! }
    }
    const shared = (o: { warnings: Array<{ code: string; message_sv: string }> }) => o.warnings.find((w) => w.code === 'K10_SERVICE_CEILING_SHARED')

    it('warns both makar when their dividend in tjänst together passes 90 IBB, without splitting it', async () => {
      // 5 000 000 - 375 000 = 4 625 000 and 4 000 000 - 375 000 = 3 625 000 in tjänst: 8 250 000 > 7 506 000.
      const { anna, bo } = await makarWithDividends(5_000_000, 4_000_000)
      expect(anna.result!.dividend_service).toBe(4_625_000)
      expect(bo.result!.dividend_service).toBe(3_625_000)
      for (const [owner, other] of [[anna, 'Bo Ek'], [bo, 'Anna Ek']] as const) {
        const w = shared(owner)!
        expect(w.message_sv).toContain(`Du och ${other}`)
        expect(w.message_sv).toContain('sammanlagt 8 250 000 kr')
        expect(w.message_sv).toContain('7 506 000 kr för 2026')
        expect(w.message_sv).toContain('per år och företag (57 kap. 20 a § IL)')
      }
      // Each underlag still states its own figures: the split is not guessed.
      expect(anna.blankett!.fields.find((f) => f.code === '4526')!.value).toBe(4_625_000)
    })

    it('says nothing when both pass the gränsbelopp but stay under the takbelopp together', async () => {
      const { anna, bo } = await makarWithDividends(1_000_000, 1_000_000)
      expect(anna.result!.dividend_service).toBe(625_000)
      expect(shared(anna)).toBeUndefined()
      expect(shared(bo)).toBeUndefined()
    })

    it('says nothing when only one of them takes dividend in tjänst, even above the takbelopp', async () => {
      const { anna, bo } = await makarWithDividends(9_000_000, 100_000)
      expect(anna.result!.dividend_service).toBe(7_506_000)
      expect(bo.result!.dividend_service).toBe(0)
      expect(shared(anna)).toBeUndefined()
      expect(shared(bo)).toBeUndefined()
    })
  })

  it('counts only the pay paid while a share was held in the year before (57:16 a)', async () => {
    // Audit case D: every share bought 2025-07-01, payroll 1 200 000 paid evenly.
    const monthly = Array.from({ length: 12 }, (_, i) => ({ date: `2025-${String(i + 1).padStart(2, '0')}-25`, amount: 100_000 }))
    vi.mocked(loadPayrollCashPay).mockResolvedValue({ year: 2025, total: 1_200_000, runs: 12, opening_balance_amount: 0, payments: monthly, opening_balances: [], board_fees: [], employees: [{ employee_id: 'emp-anna', name: 'Anna Ek', amount: 1_200_000 }] })
    const holders = (ranges: Array<[number, number]>) => ({
      total_shares: 1_000,
      total_votes: 1_000,
      classes: [],
      holders: [{ party_id: ANNA, shares: 1_000, votes: 1_000, capital_pct: 100, votes_pct: 100, by_class: [], ranges: ranges.map(([range_start, range_end]) => ({ share_class_id: CLASS_A, party_id: ANNA, range_start, range_end })) }],
    })
    vi.mocked(loadShareRegisterData).mockResolvedValue({
      ...registerAtStart(),
      events: [ev({ event_number: 1, to_party_id: BO }), ev({ event_number: 2, event_date: '2025-07-01', kind: 'overlatelse', from_party_id: BO, to_party_id: ANNA, transfer_reason: 'kop', price_total: 1_000_000 })],
      summary: holders([[1, 1_000]]),
    } as never)
    const bought = (await loadK10Year(ctx, 2026)).owners[0]!
    // H2 2025: 600 000, under the 8 IBB deduction of 644 800: nothing (the full year would give 277 600).
    expect(bought.result!.lines.find((l) => l.key === 'payroll_owner_share')!.amount).toBe(600_000)
    expect(bought.result!.wage_space).toBe(0)

    // Half held all year, half bought 2025-07-01: (500 x 1 200 000 + 500 x 600 000) / 1 000 = 900 000.
    vi.mocked(loadShareRegisterData).mockResolvedValue({
      ...registerAtStart(),
      events: [
        ev({ event_number: 1, range_start: 1, range_end: 500 }),
        ev({ event_number: 2, range_start: 501, range_end: 1_000, to_party_id: BO }),
        ev({ event_number: 3, event_date: '2025-07-01', kind: 'overlatelse', from_party_id: BO, to_party_id: ANNA, range_start: 501, range_end: 1_000, transfer_reason: 'kop', price_total: 500_000 }),
      ],
      summary: holders([[1, 1_000]]),
    } as never)
    const half = (await loadK10Year(ctx, 2026)).owners[0]!
    expect(half.result!.lines.find((l) => l.key === 'payroll_owner_share')!.amount).toBe(900_000)
    expect(half.result!.wage_space).toBe(127_600)
  })

  it('spreads a löneunderlag entered by hand over the days the shares were held, and says so', async () => {
    vi.mocked(loadShareRegisterData).mockResolvedValue({
      ...registerAtStart(),
      events: [ev({ event_number: 1, to_party_id: BO }), ev({ event_number: 2, event_date: '2025-07-02', kind: 'overlatelse', from_party_id: BO, to_party_id: ANNA, transfer_reason: 'kop', price_total: 1_000_000 })],
      summary: { total_shares: 1_000, total_votes: 1_000, classes: [], holders: [{ party_id: ANNA, shares: 1_000, votes: 1_000, capital_pct: 100, votes_pct: 100, by_class: [], ranges: [{ share_class_id: CLASS_A, party_id: ANNA, range_start: 1, range_end: 1_000 }] }] },
    } as never)
    mock.setTable('k10_owner_inputs', { data: [{ party_id: ANNA, saved_dividend_space: 0, cost_basis_override: null, payroll_base_override: 3_650_000, own_pay_override: 1_000_000, uses_basic_amount: true, note: null, updated_at: null }] })
    const anna = (await loadK10Year(ctx, 2026)).owners[0]!
    // 2025-07-02 to 2025-12-31 is 183 of 365 days: 3 650 000 x 183 / 365 = 1 830 000.
    expect(anna.result!.lines.find((l) => l.key === 'payroll_owner_share')!.amount).toBe(1_830_000)
    expect(anna.warnings.map((w) => w.code)).toContain('K10_PAYROLL_SPREAD')
  })

  it('names the year\'s payouts on 2898 without recipients: they count 0 kr and the PDF waits', async () => {
    vi.mocked(payoutsNotCountedAsReceived).mockResolvedValue([{ journal_entry_id: 'je-1', voucher: 'A12', entry_date: '2026-05-20', description: 'Utdelning', amount: 100_000, account: '2898' }])
    const view = await loadK10Year(ctx, 2026)
    // Matched against every dividend of the register, as KU31 matches them.
    expect(vi.mocked(payoutsNotCountedAsReceived).mock.calls[0]!.slice(1)).toEqual([COMPANY, 2026, await vi.mocked(loadDividends).mock.results[0]!.value])
    expect(view.unlinked_dividend_payouts.map((p) => p.journal_entry_id)).toEqual(['je-1'])
    expect(k10PdfBlockedReason(view)).toMatchObject({ code: 'K10_DIVIDENDS_UNLINKED', messageSv: expect.stringContaining('A12 2026-05-20 (100 000 kr)') })
    vi.mocked(payoutsNotCountedAsReceived).mockResolvedValue([])
    // div-2 of the year is still only decided.
    expect(k10PdfBlockedReason(await loadK10Year(ctx, 2026))).toMatchObject({ code: 'K10_DIVIDEND_UNBOOKED', messageSv: expect.stringContaining('en utdelning med betalningsdag 2026 står som beslutad') })
    vi.mocked(loadDividends).mockResolvedValue([{ id: 'div-1', status: 'paid', payment_date: '2026-05-15' }, { id: 'div-3', status: 'decided', payment_date: '2027-05-15' }] as never)
    expect(k10PdfBlockedReason(await loadK10Year(ctx, 2026))).toBeNull()
  })

  it('an aktiebok with no shares says it is missing, never "not a fåmansföretag", and computes nobody', async () => {
    vi.mocked(loadKu31Settings).mockResolvedValue(null as never)
    vi.mocked(loadShareRegisterData).mockResolvedValue({ ...registerAtStart(), events: [], summary: { total_shares: 0, total_votes: 0, classes: [], holders: [] } } as never)
    const view = await loadK10Year(ctx, 2026)
    expect(view).toMatchObject({ applies: false, not_applicable: 'aktiebok_missing', famansforetag: { value: null, confirmed: false }, owners: [] })
    expect(view.not_applicable_reason_sv).toContain('Aktieboken saknas')
  })

  it('computes no K10 for a company that is not a fåmansföretag, and takes no figures for it', async () => {
    vi.mocked(loadKu31Settings).mockResolvedValue({ famansforetag: false } as never)
    const view = await loadK10Year(ctx, 2026)
    expect(view).toMatchObject({ applies: false, not_applicable: 'not_famansforetag', famansforetag: { value: false, confirmed: true }, owners: [] })
    expect(await saveK10Inputs(ctx, { party_id: ANNA, income_year: 2026, saved_dividend_space: 1 }, { dryRun: false })).toMatchObject({ ok: false, code: 'K10_NOT_APPLICABLE' })
    expect(mock.payloads('k10_owner_inputs', 'upsert')).toEqual([])
  })

  it('kvalificerade andelar: counted from pay, the owner\'s answer over it, and no K10 for shares that are not', async () => {
    expect((await loadK10Year(ctx, 2026)).owners[0]!.qualified).toEqual({ value: true, source: 'pay' })
    mock.setTable('k10_owner_inputs', { data: [{ party_id: ANNA, saved_dividend_space: 50_000, cost_basis_override: null, payroll_base_override: null, own_pay_override: null, uses_basic_amount: true, qualified: false, note: null, updated_at: null }] })
    const no = (await loadK10Year(ctx, 2026)).owners[0]!
    expect(no).toMatchObject({ qualified: { value: false, source: 'owner' }, result: null, warnings: [] })
    await saveK10Inputs(ctx, { party_id: ANNA, income_year: 2026, qualified: true }, { dryRun: false })
    expect(mock.payloads('k10_owner_inputs', 'upsert')[0]).toMatchObject({ qualified: true, saved_dividend_space: 50_000 })
  })

  it('styrelsearvode through the payroll is neither löneunderlag nor own pay: an owner paid only board fees is told so', async () => {
    vi.mocked(loadPayrollCashPay).mockResolvedValue({ year: 2025, total: 800_000, runs: 12, payments: [], opening_balances: [], opening_balance_amount: 0, board_fees: [{ employee_id: 'emp-anna', name: 'Anna Ek', amount: 60_000 }], employees: [{ employee_id: 'emp-bo', name: 'Bo Ek', amount: 800_000 }] })
    const anna = (await loadK10Year(ctx, 2026)).owners[0]!
    const codes = anna.warnings.map((w) => w.code)
    expect(codes).toContain('K10_OWN_PAY_BOARD_FEE')
    expect(codes).not.toContain('K10_OWN_PAY_UNMATCHED')
    expect(anna.warnings.find((w) => w.code === 'K10_OWN_PAY_BOARD_FEE')!.message_sv).toContain('60 000 kr')
    expect(anna.own_pay_employees).toEqual([])
    expect(anna.result!.lines.find((l) => l.key === 'payroll_base')).toMatchObject({ amount: 800_000, detail_sv: expect.stringContaining('utan styrelsearvode till styrelseledamöter (60 000 kr)') })
  })

  it('warns that pay covered by lönebidrag is no löneunderlag when 3988 has grants in the year before, until the löneunderlag is entered', async () => {
    vi.mocked(accountRangeMovement).mockResolvedValue(-150_000)
    const anna = (await loadK10Year(ctx, 2026)).owners[0]!
    expect(vi.mocked(accountRangeMovement).mock.calls[0]!.slice(2)).toEqual([{ first: '3988', last: '3988' }, { from: '2025-01-01', to: '2025-12-31' }])
    const warning = anna.warnings.find((w) => w.code === 'K10_PAYROLL_GRANTS')
    expect(warning?.message_sv).toContain('150 000 kr')
    expect(warning?.message_sv).toContain('57 kap. 18 § IL')

    mock.setTable('k10_owner_inputs', { data: [{ party_id: ANNA, saved_dividend_space: 0, cost_basis_override: null, payroll_base_override: 1_350_000, own_pay_override: null, uses_basic_amount: true, note: null, updated_at: null }] })
    expect((await loadK10Year(ctx, 2026)).owners[0]!.warnings.map((w) => w.code)).not.toContain('K10_PAYROLL_GRANTS')

    // Grants given back (a debit on 3988) are no grant.
    mock.setTable('k10_owner_inputs', { data: [] })
    vi.mocked(accountRangeMovement).mockResolvedValue(20_000)
    expect((await loadK10Year(ctx, 2026)).owners[0]!.warnings.map((w) => w.code)).not.toContain('K10_PAYROLL_GRANTS')
  })

  it('asks for the löneunderlag by hand when the ledger has salary costs but no payroll runs, or the company has subsidiaries', async () => {
    vi.mocked(loadPayrollCashPay).mockResolvedValue({ year: 2025, total: 0, runs: 0, opening_balance_amount: 0, payments: [], opening_balances: [], board_fees: [], employees: [] })
    vi.mocked(accountRangeMovement).mockResolvedValue(720_000)
    vi.mocked(accountRangeBalance).mockResolvedValue(100_000)
    const view = await loadK10Year(ctx, 2026)
    expect(vi.mocked(accountRangeMovement).mock.calls[0]!.slice(2)).toEqual([{ first: '7000', last: '7299' }, { from: '2025-01-01', to: '2025-12-31' }])
    expect(vi.mocked(accountRangeBalance).mock.calls[0]!.slice(2)).toEqual([{ first: '1310', last: '1318' }, '2025-12-31'])
    expect(view.payroll_ledger).toEqual({ salary_cost: 720_000, group_shares: 100_000 })
    const codes = view.owners[0]!.warnings.map((w) => w.code)
    expect(codes).toContain('K10_PAYROLL_OUTSIDE')
    expect(codes).toContain('K10_PAYROLL_SUBSIDIARIES')
    expect(view.owners[0]!.warnings.find((w) => w.code === 'K10_PAYROLL_OUTSIDE')!.message_sv).toContain('720 000 kr')

    // Entered by hand: no warning, and the line says where the figure is from.
    mock.setTable('k10_owner_inputs', { data: [{ party_id: ANNA, saved_dividend_space: 0, cost_basis_override: null, payroll_base_override: 900_000, own_pay_override: 600_000, uses_basic_amount: true, note: null, updated_at: null }] })
    const entered = (await loadK10Year(ctx, 2026)).owners[0]!
    expect(entered.warnings.map((w) => w.code)).not.toContain('K10_PAYROLL_OUTSIDE')
    expect(entered.result!.lines.find((l) => l.key === 'payroll_base')).toMatchObject({ amount: 900_000, source: 'owner', detail_sv: expect.stringContaining('för hand') })
  })

  it('reads no salary costs when the payroll here has runs, only the grants for personnel', async () => {
    await loadK10Year(ctx, 2026)
    expect(vi.mocked(accountRangeMovement).mock.calls.map((c) => c[2])).toEqual([{ first: '3988', last: '3988' }])
  })

  it('has no underlag before the 2026 rules', async () => {
    const view = await loadK10Year(ctx, 2025)
    expect(view).toMatchObject({ supported: false, owners: [] })
    expect(view.unsupported_reason_sv).toContain('2026')
  })
})

describe('saveK10Inputs', () => {
  it('refuses a year without parameters and a party that is no owner', async () => {
    expect(await saveK10Inputs(ctx, { party_id: ANNA, income_year: 2025, saved_dividend_space: 1 }, { dryRun: false })).toMatchObject({ ok: false, code: 'K10_YEAR_UNSUPPORTED' })
    expect(await saveK10Inputs(ctx, { party_id: BO, income_year: 2026, saved_dividend_space: 1 }, { dryRun: false })).toMatchObject({ ok: false, code: 'K10_OWNER_NOT_FOUND' })
    expect(mock.payloads('k10_owner_inputs', 'upsert')).toEqual([])
  })

  it('previews without writing, then upserts keeping omitted fields', async () => {
    const preview = await saveK10Inputs(ctx, { party_id: ANNA, income_year: 2026, saved_dividend_space: 120_000 }, { dryRun: true })
    expect(preview).toMatchObject({ ok: true, dryRun: true, preview: { after: { saved_dividend_space: 120_000, other_holdings_pct: null } } })
    expect(mock.payloads('k10_owner_inputs', 'upsert')).toEqual([])
    const saved = await saveK10Inputs(ctx, { party_id: ANNA, income_year: 2026, saved_dividend_space: 120_000, cost_basis_override: 30_000 }, { dryRun: false })
    expect(saved.ok).toBe(true)
    expect(mock.payloads('k10_owner_inputs', 'upsert')[0]).toMatchObject({
      company_id: COMPANY, party_id: ANNA, income_year: 2026, saved_dividend_space: 120_000, cost_basis_override: 30_000, payroll_base_override: null, own_pay_override: null, other_holdings_pct: null, uses_basic_amount: true, updated_by: USER,
    })
  })

  it('an answer on the other holdings replaces an old "used elsewhere"', async () => {
    mock.setTable('k10_owner_inputs', { data: [{ party_id: ANNA, saved_dividend_space: 0, cost_basis_override: null, payroll_base_override: null, own_pay_override: null, other_holdings_pct: null, uses_basic_amount: false, note: null, updated_at: null }] })
    await saveK10Inputs(ctx, { party_id: ANNA, income_year: 2026, other_holdings_pct: 100 }, { dryRun: false })
    expect(mock.payloads('k10_owner_inputs', 'upsert')[0]).toMatchObject({ other_holdings_pct: 100, uses_basic_amount: true })
  })
})

describe('saveK10Inputs: makar', () => {
  beforeEach(() => {
    vi.mocked(loadShareRegisterData).mockResolvedValue({
      ...registerAtStart(),
      summary: {
        total_shares: 1_000,
        total_votes: 1_000,
        classes: [],
        holders: [
          { party_id: ANNA, shares: 500, votes: 500, capital_pct: 50, votes_pct: 50, by_class: [], ranges: [{ share_class_id: CLASS_A, party_id: ANNA, range_start: 1, range_end: 500 }] },
          { party_id: BO, shares: 500, votes: 500, capital_pct: 50, votes_pct: 50, by_class: [], ranges: [{ share_class_id: CLASS_A, party_id: BO, range_start: 501, range_end: 1_000 }] },
        ],
      },
    } as never)
  })

  it('writes the pair on both rows, the spouse\'s other figures untouched', async () => {
    const saved = await saveK10Inputs(ctx, { party_id: ANNA, income_year: 2026, spouse_party_id: BO }, { dryRun: false })
    expect(saved.ok).toBe(true)
    const upserts = mock.payloads('k10_owner_inputs', 'upsert') as Array<Record<string, unknown>>
    expect(upserts[0]).toMatchObject({ party_id: ANNA, spouse_party_id: BO })
    expect(upserts[1]).toEqual({ company_id: COMPANY, party_id: BO, income_year: 2026, spouse_party_id: ANNA, updated_by: USER })
  })

  it('clears the old spouse\'s side when the pair is removed', async () => {
    mock.setTable('k10_owner_inputs', { data: [{ party_id: ANNA, saved_dividend_space: 0, cost_basis_override: null, payroll_base_override: null, own_pay_override: null, uses_basic_amount: true, spouse_party_id: BO, note: null, updated_at: null }] })
    const saved = await saveK10Inputs(ctx, { party_id: ANNA, income_year: 2026, spouse_party_id: null }, { dryRun: false })
    expect(saved.ok).toBe(true)
    expect(mock.payloads('k10_owner_inputs', 'upsert')).toHaveLength(1)
    expect(mock.payloads('k10_owner_inputs', 'upsert')[0]).toMatchObject({ party_id: ANNA, spouse_party_id: null })
    expect(mock.payloads('k10_owner_inputs', 'update')[0]).toMatchObject({ spouse_party_id: null })
  })

  it('refuses the owner themself, a company and a person who held no shares', async () => {
    for (const spouse of [ANNA, HOLDING, '00000000-0000-4000-8000-0000000b0009']) {
      expect(await saveK10Inputs(ctx, { party_id: ANNA, income_year: 2026, spouse_party_id: spouse }, { dryRun: true })).toMatchObject({ ok: false, code: 'K10_SPOUSE_INVALID' })
    }
    expect(mock.payloads('k10_owner_inputs', 'upsert')).toEqual([])
  })
})

describe('createOwnerLoan', () => {
  it('a loan to a 60 % holder is registered with a låneförbud warning, on 1685 by default', async () => {
    timeline({ holders: [[ANNA, 60]] })
    const outcome = await createOwnerLoan(ctx, { party: { party_id: ANNA }, direction: 'lends', principal: 50_000, start_date: '2026-03-01' }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { owner_loan_id: LOAN, account: '1685', outstanding: 50_000, loan_ban: { status: 'prohibited' } } })
    expect(outcome.ok && !outcome.dryRun && outcome.warnings?.map((w) => w.code)).toEqual(['LOAN_BAN_PROHIBITED'])
    expect(mock.payloads('owner_loans', 'insert')[0]).toMatchObject({ company_id: COMPANY, party_id: ANNA, kind: 'loan', direction: 'lends', account: '1685', status: 'active', exception: 'none', created_by: USER })
  })

  it('a loan from an owner is outside the förbud, on 2893 by default; the dry run writes nothing', async () => {
    timeline({ holders: [[ANNA, 60]] })
    const preview = await createOwnerLoan(ctx, { party: { party_id: ANNA }, direction: 'borrows', principal: 200_000, interest_rate: 5, start_date: '2026-03-01' }, { dryRun: true })
    expect(preview).toMatchObject({ ok: true, dryRun: true, preview: { account: '2893', loan_ban: { status: 'not_applicable' }, warnings: [] } })
    expect(mock.payloads('owner_loans', 'insert')).toEqual([])
  })

  it('a business loan to a board member is cleared and goes on the 21:10 list', async () => {
    timeline({ board: [BO] })
    const outcome = await createOwnerLoan(ctx, { party: { party_id: BO }, direction: 'lends', principal: 10_000, start_date: '2026-03-01', exception: 'business_loan' }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { loan_ban: { status: 'exception', exception: 'business_loan', special_list: true } } })
  })

  it('refuses an account on the wrong side, a related person without the insider, and outstanding above principal', async () => {
    expect(await createOwnerLoan(ctx, { party: { party_id: ANNA }, direction: 'lends', account: '2893', principal: 1, start_date: '2026-03-01' }, { dryRun: false })).toMatchObject({ ok: false, code: 'OWNER_LOAN_ACCOUNT_INVALID' })
    expect(await createOwnerLoan(ctx, { party: { party_id: BO }, direction: 'lends', relation: 'related_person', principal: 1, start_date: '2026-03-01' }, { dryRun: false })).toMatchObject({ ok: false, code: 'OWNER_LOAN_RELATED_REQUIRED' })
    expect(await createOwnerLoan(ctx, { party: { party_id: ANNA }, direction: 'borrows', principal: 100, outstanding: 200, start_date: '2026-03-01' }, { dryRun: false })).toMatchObject({ ok: false, code: 'OWNER_LOAN_OUTSTANDING_INVALID' })
    expect(mock.payloads('owner_loans', 'insert')).toEqual([])
  })

  it('refuses a personnummer as an org number: it is entered in the app only', async () => {
    const outcome = await createOwnerLoan(ctx, { party: { name: 'Bo Ek', org_number: '19121212-1212' }, direction: 'lends', principal: 1, start_date: '2026-03-01' }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: false, code: 'BOLAGET_PERSONNUMMER_IN_APP_ONLY' })
  })
})

function loanRow(over: Record<string, unknown> = {}) {
  return {
    id: LOAN, party_id: ANNA, kind: 'loan', direction: 'borrows', relation: 'none', related_to_party_id: null, relation_detail: null, account: '2893',
    principal: 200_000, outstanding: 200_000, interest_rate: 5, start_date: '2026-03-01', maturity_date: null, terms: null, document_id: null,
    exception: 'none', exception_note: null, status: 'active', repaid_on: null, note: null, created_at: '2026-03-01T00:00:00Z', ...over,
  }
}

describe('updateOwnerLoan', () => {
  it('answers not found, and refuses to change a cancelled loan', async () => {
    mock.setTable('owner_loans', { data: null })
    expect(await updateOwnerLoan(ctx, { owner_loan_id: LOAN, outstanding: 1 }, { dryRun: false })).toMatchObject({ ok: false, code: 'OWNER_LOAN_NOT_FOUND' })
    mock.setTable('owner_loans', { data: loanRow({ status: 'cancelled' }) })
    expect(await updateOwnerLoan(ctx, { owner_loan_id: LOAN, outstanding: 1 }, { dryRun: false })).toMatchObject({ ok: false, code: 'OWNER_LOAN_STATUS_INVALID' })
  })

  it('marks a loan repaid: outstanding 0 and the day', async () => {
    mock.setTable('owner_loans', { data: loanRow() })
    const outcome = await updateOwnerLoan(ctx, { owner_loan_id: LOAN, status: 'repaid', repaid_on: '2026-11-30' }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { status: 'repaid', outstanding: 0 } })
    expect(mock.payloads('owner_loans', 'update')[0]).toMatchObject({ status: 'repaid', repaid_on: '2026-11-30', outstanding: 0, account: '2893', interest_rate: 5 })
  })
})

describe('setLoanInterest', () => {
  it('warns when less than 30 % was withheld on interest to a natural person', async () => {
    mock.setTable('owner_loans', { data: loanRow() })
    const outcome = await setLoanInterest(ctx, { owner_loan_id: LOAN, income_year: 2026, interest_amount: 8_000, tax_withheld: 0 }, { dryRun: false })
    expect(outcome.ok && !outcome.dryRun && outcome.warnings?.map((w) => w.code)).toEqual(['KU20_WITHHOLDING_EXPECTED'])
    expect(mock.payloads('owner_loan_interest', 'upsert')[0]).toMatchObject({ company_id: COMPANY, owner_loan_id: LOAN, income_year: 2026, interest_amount: 8_000, tax_withheld: 0, updated_by: USER })
  })

  it('expects the withholding from every natural-person lender, owner or not, fåmansföretag or not (SFL 10:15, 17:1-3)', async () => {
    vi.mocked(loadKu31Settings).mockResolvedValue({ famansforetag: false } as never)
    mock.setTable('owner_loans', { data: loanRow({ party_id: BO }) })
    const person = await setLoanInterest(ctx, { owner_loan_id: LOAN, income_year: 2026, interest_amount: 8_000, tax_withheld: 0 }, { dryRun: false })
    expect(person.ok && !person.dryRun && person.warnings?.map((w) => w.code)).toEqual(['KU20_WITHHOLDING_EXPECTED'])
    expect(person.ok && !person.dryRun && person.warnings?.[0]?.message_sv).toContain('fysisk person (2400 kr på 8000 kr)')
    mock.setTable('owner_loans', { data: loanRow({ party_id: HOLDING }) })
    const company = await setLoanInterest(ctx, { owner_loan_id: LOAN, income_year: 2026, interest_amount: 8_000, tax_withheld: 0 }, { dryRun: false })
    expect(company.ok && !company.dryRun && company.warnings).toBeUndefined()
  })

  it('takes 30 % withheld without a warning, and refuses tax above the interest', async () => {
    mock.setTable('owner_loans', { data: loanRow() })
    const ok = await setLoanInterest(ctx, { owner_loan_id: LOAN, income_year: 2026, interest_amount: 8_000, tax_withheld: 2_400 }, { dryRun: false })
    expect(ok.ok && !ok.dryRun && ok.warnings).toBeUndefined()
    expect(await setLoanInterest(ctx, { owner_loan_id: LOAN, income_year: 2026, interest_amount: 100, tax_withheld: 200 }, { dryRun: false })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
  })
})

describe('loadOwnerLoansView: the ledger scan', () => {
  it('reads the scanned accounts the chart has besides the loans\' own, and flags 2893 in debit without a registered loan', async () => {
    mock.setTable('owner_loans', { data: [] })
    mock.setTable('owner_loan_interest', { data: [] })
    mock.setTable('chart_of_accounts', { data: [{ account_number: '1685' }, { account_number: '2893' }] })
    vi.mocked(loanAccountBalances).mockResolvedValue(new Map([['1685', 0], ['2893', 20_000]]))
    const view = await loadOwnerLoansView(ctx, '2026-11-30')
    expect(vi.mocked(loanAccountBalances).mock.calls[0]!.slice(2)).toEqual([['1685', '2893'], '2026-11-30'])
    expect(view.reconciliation).toEqual([{ account: '2893', register_amount: 0, ledger_amount: -20_000, difference: -20_000, matches: false, owner_loan_ids: [], flag: 'owed_by_related' }])
    expect(view.ledger_flagged).toBe(1)
  })
})

describe('loadBoardLoansNote (ÅRL 5:18)', () => {
  it('holds the loans owed at any time in the räkenskapsår, those repaid before the balance day too', async () => {
    timeline({ board: [BO] })
    mock.setTable('owner_loans', {
      data: [
        loanRow({ id: 'given-repaid', party_id: BO, direction: 'lends', account: '1685', principal: 50_000, outstanding: 0, status: 'repaid', start_date: '2026-02-01', repaid_on: '2026-06-30', interest_rate: 3 }),
        loanRow({ id: 'old-repaid', party_id: BO, direction: 'lends', account: '1685', principal: 80_000, outstanding: 0, status: 'repaid', start_date: '2024-05-01', repaid_on: '2026-03-15', interest_rate: null }),
        loanRow({ id: 'repaid-before', party_id: BO, direction: 'lends', account: '1685', principal: 10_000, outstanding: 0, status: 'repaid', start_date: '2024-05-01', repaid_on: '2025-12-01' }),
        loanRow({ id: 'from-owner', party_id: BO }),
      ],
    })
    const note = await loadBoardLoansNote(ctx, '2026-12-31', '2026-01-01')
    expect(note.applicable).toBe(true)
    expect(note.categories).toHaveLength(1)
    expect(note.categories[0]!.items).toEqual([
      { kind: 'loan', amount: 0, interest_rate: 3, terms: null, repaid_in_year: 50_000, repaid_on: '2026-06-30' },
      { kind: 'loan', amount: 0, interest_rate: null, terms: null, repaid_in_year: null, repaid_on: '2026-03-15' },
    ])
  })
})

describe('loadKu20Status: an aktiebok with no shares', () => {
  it('blocks the file: field 061 cannot be told, and it is never read as "not a fåmansföretag"', async () => {
    timeline()
    vi.mocked(companyIdentity).mockResolvedValue({ name: 'Exempel AB', org_number: '5560160680' })
    vi.mocked(loadKu31Settings).mockResolvedValue({ famansforetag: null, contact_name: 'Anna Ek', contact_phone: '070', contact_email: 'a@b.se' } as never)
    vi.mocked(famansDerivationFor).mockResolvedValue({ derived: false, top_four_votes_pct: 0, holders: 0 })
    mock.setTable('owner_loans', { data: [loanRow()] })
    mock.setTable('owner_loan_interest', { data: [{ owner_loan_id: LOAN, income_year: 2026, interest_amount: 8_000, tax_withheld: 0, note: null }] })
    const status = await loadKu20Status(ctx, 2026)
    expect(status.famansforetag).toEqual({ value: null, confirmed: false })
    expect(status.blockers.map((b) => b.code)).toContain('KU20_FAMANS_UNKNOWN')
    expect(status.warnings.map((w) => w.code)).not.toContain('KU20_FAMANS_UNCONFIRMED')
    expect(status.ready).toBe(false)
  })
})

describe('loadKu20Status', () => {
  it('lists interest paid to persons with fields 503, 001 and 061; companies get none', async () => {
    timeline({ holders: [[ANNA, 60]] })
    vi.mocked(companyIdentity).mockResolvedValue({ name: 'Exempel AB', org_number: '5560160680' })
    vi.mocked(loadKu31Settings).mockResolvedValue({ famansforetag: true, contact_name: 'Anna Ek', contact_phone: '070', contact_email: 'a@b.se' } as never)
    mock.setTable('owner_loans', { data: [loanRow(), loanRow({ id: 'loan-h', party_id: HOLDING }), loanRow({ id: 'loan-l', direction: 'lends', account: '1685' })] })
    mock.setTable('owner_loan_interest', {
      data: [
        { owner_loan_id: LOAN, income_year: 2026, interest_amount: 8_000.75, tax_withheld: 2_400, note: null },
        { owner_loan_id: 'loan-h', income_year: 2026, interest_amount: 5_000, tax_withheld: 0, note: null },
        { owner_loan_id: 'loan-l', income_year: 2026, interest_amount: 900, tax_withheld: 0, note: null },
      ],
    })
    const status = await loadKu20Status(ctx, 2026)
    expect(status.recipients).toEqual([
      expect.objectContaining({ party_id: ANNA, interest: 8_000.75, reported_interest: 8_000, reported_tax: 2_400, delagare: true, expected_tax: 2_400.23, reason: null }),
    ])
    expect(status.legal_person_interest).toBe(5_000)
    expect(status.blockers).toEqual([])
    expect(status.warnings.map((w) => w.code)).toEqual(['KU20_WITHHOLDING_EXPECTED'])
    expect(status.ready).toBe(true)
  })

  it('expects 30 % from a lender who owns no shares, and marks field 061 for delägare only', async () => {
    timeline({ holders: [[ANNA, 60]] })
    vi.mocked(companyIdentity).mockResolvedValue({ name: 'Exempel AB', org_number: '5560160680' })
    vi.mocked(loadKu31Settings).mockResolvedValue({ famansforetag: true, contact_name: 'Anna Ek', contact_phone: '070', contact_email: 'a@b.se' } as never)
    vi.mocked(loadRegisterParties).mockImplementation(async (_c, ids) => new Map(ids.map((id) => [id, { ...PARTIES.get(id === BO ? BO : ANNA)!, party_id: id, personnummer_masked: 'XXXXXXXX-0000' }])) as never)
    mock.setTable('owner_loans', { data: [loanRow({ party_id: BO })] })
    mock.setTable('owner_loan_interest', { data: [{ owner_loan_id: LOAN, income_year: 2026, interest_amount: 1_000, tax_withheld: 300, note: null }] })
    const status = await loadKu20Status(ctx, 2026)
    expect(status.recipients).toEqual([expect.objectContaining({ party_id: BO, delagare: false, expected_tax: 300 })])
    expect(status.warnings.map((w) => w.code)).not.toContain('KU20_WITHHOLDING_EXPECTED')
  })
})
