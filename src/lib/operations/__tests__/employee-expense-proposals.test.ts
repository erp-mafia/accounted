/**
 * The booking proposals on the approver's list. One press books what is
 * proposed, so the account must be this seller's own (its template by name,
 * else the company's latest utlägg for the seller), and a proposal is
 * withheld wherever the form has something to decide: a company that
 * deducts no moms, an account with limited deduction, a seller a booking
 * review rule names. A failed read leaves every report to the form.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { CompanyEmployeeExpenseReport, ReceiptReadingKept } from '@/lib/expenses/employee-expense-reports'

const templatesMock = vi.fn()
// Only the read of the templates is stood in for: the name rules the seller key is made by stay real.
vi.mock('@/lib/bookkeeping/counterparty-templates', async (load) => ({
  ...(await load<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  findCounterpartyTemplatesBatch: (...args: unknown[]) => templatesMock(...args),
}))
const rulesMock = vi.fn()
vi.mock('@/lib/booking-review/rules', () => ({
  loadActiveBookingReviewRules: (...args: unknown[]) => rulesMock(...args),
}))

const liabilityMock = vi.fn()
vi.mock('@/lib/expenses/claimant-liability-account', () => ({
  readClaimantLiabilityAccount: (...args: unknown[]) => liabilityMock(...args),
}))

import { withApprovalProposals } from '../employee-expense-proposals'

const COMPANY_ID = 'company-1'
const mock = createQueuedMockSupabase()
const client = mock.supabase as unknown as SupabaseClient
const log = { warn: vi.fn() }

const reading = (name: string | null, over: Partial<ReceiptReadingKept> = {}): ReceiptReadingKept => ({
  supplier: { name, vatNumber: null, address: null },
  invoice: { invoiceDate: '2026-12-07', currency: 'SEK' },
  totals: { total: 349, vatAmount: 69.8 },
  merchantCategory: null,
  legibility: 'good',
  ...over,
})
const report = (id: string, over: Partial<CompanyEmployeeExpenseReport> = {}): CompanyEmployeeExpenseReport => ({
  id,
  employee_id: 'emp-1',
  employee_name: 'Anna Andersson',
  expense_date: '2026-12-07',
  amount_sek: 349,
  stated_amount_sek: null,
  description: null,
  document_id: `doc-${id}`,
  status: 'pending',
  created_at: '2026-12-07T17:00:00Z',
  reading: reading('Clas Ohlson AB'),
  own: false,
  ...over,
})
const chart = [
  { account_number: '5410', account_name: 'Förbrukningsinventarier' },
  { account_number: '5800', account_name: 'Resekostnader' },
  { account_number: '6071', account_name: 'Representation, avdragsgill' },
  { account_number: '5820', account_name: 'Hyrbilskostnader' },
]
/** The reads, in the order they are made: the moms setting, the chart, the company's claims, its legal form. */
const reads = (opts: { vatRegistered?: boolean | null; accounts?: unknown[]; claims?: unknown[]; entityType?: string } = {}) => {
  // A run that proposes nothing never reads the legal form: what it left is not the next run's.
  mock.reset()
  mock.enqueue({ data: { vat_registered: opts.vatRegistered === undefined ? true : opts.vatRegistered } })
  mock.enqueue({ data: opts.accounts ?? chart })
  mock.enqueue({ data: opts.claims ?? [] })
  mock.enqueue({ data: { entity_type: opts.entityType ?? 'aktiebolag' } })
}
/** The seller's own template: found by its name. */
const template = (debit: string, over: Record<string, unknown> = {}) => ({
  confidence: 0.9,
  matchMethod: 'exact_normalized',
  template: { debit_account: debit, credit_account: '1930' },
  ...over,
})
/** Every seller asked about gets this template. */
const everySeller = (match: unknown) =>
  templatesMock.mockImplementation(async (_client: unknown, _companyId: string, probes: Array<{ id: string }>) => new Map(probes.map((probe) => [probe.id, match])))
const run = (reports: CompanyEmployeeExpenseReport[]) => withApprovalProposals(client, COMPANY_ID, reports, log)

describe('withApprovalProposals', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mock.reset()
    templatesMock.mockResolvedValue(new Map())
    rulesMock.mockResolvedValue([])
    // No claim on an account of their own: the usual one.
    liabilityMock.mockImplementation(async (_client: unknown, _companyId: string, _claimant: unknown, usual: string) => usual)
  })

  it("proposes the booking on the account of the seller's own template, named from the chart", async () => {
    reads()
    everySeller(template('5410'))
    const [row] = await run([report('r1')])
    expect(row.proposal).toEqual({
      description: 'Clas Ohlson AB',
      expense_date: '2026-12-07',
      amount: 349,
      vat_amount: 69.8,
      expense_account: '5410',
      expense_account_name: 'Förbrukningsinventarier',
      liability_account: '2820',
      liability_is_own: false,
    })
    // Every read is the company's own.
    expect(mock.findCalls('company_settings', 'eq')).toEqual([['company_id', COMPANY_ID]])
    expect(mock.findCalls('expense_claims', 'eq')).toEqual([['company_id', COMPANY_ID]])
    expect(mock.findCalls('chart_of_accounts', 'eq')).toEqual([['company_id', COMPANY_ID], ['is_active', true]])
    expect(templatesMock.mock.calls[0][1]).toBe(COMPANY_ID)
    expect(rulesMock).toHaveBeenCalledWith(client, COMPANY_ID)
  })

  it('names the account the person is owed on when it is their own, read once per person', async () => {
    reads({ entityType: 'ideell_forening' })
    everySeller(template('5410'))
    liabilityMock.mockImplementation(async (_client: unknown, _companyId: string, claimant: { employee_id: string | null }, usual: string) =>
      claimant.employee_id === 'emp-1' ? '2894' : usual,
    )
    const rows = await run([
      report('r1'),
      report('r2'),
      report('r3', { employee_id: null, employee_name: 'Kim Berg' }),
      report('r4', { reading: null, employee_id: 'emp-2' }),
    ])
    expect(rows.map((row) => row.proposal && [row.proposal.liability_account, row.proposal.liability_is_own])).toEqual([
      ['2894', true],
      ['2894', true],
      ['2890', false],
      null,
    ])
    expect(liabilityMock.mock.calls.map((call) => call.slice(1))).toEqual([
      [COMPANY_ID, { employee_id: 'emp-1', claimant_name: 'Anna Andersson' }, '2820'],
      [COMPANY_ID, { employee_id: null, claimant_name: 'Kim Berg' }, '2890'],
    ])
  })

  it('leaves every report to the form when the account the person is owed on cannot be read', async () => {
    reads()
    everySeller(template('5410'))
    liabilityMock.mockRejectedValue(new Error('boom'))
    expect((await run([report('r1')]))[0].proposal).toBeNull()
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('takes no account from a template found by a shared word or a near spelling: that is another seller', async () => {
    for (const matchMethod of ['token_subset', 'fuzzy']) {
      reads()
      everySeller(template('5410', { matchMethod }))
      const [row] = await run([report('r1')])
      expect(row.proposal).toBeNull()
    }
    // An alias the company has named for the seller is the seller's own.
    reads()
    everySeller(template('5410', { matchMethod: 'exact_alias' }))
    expect((await run([report('r1')]))[0].proposal?.expense_account).toBe('5410')
  })

  it("falls back to the account of the company's latest utlägg for the same seller", async () => {
    reads({
      claims: [
        { description: 'clas  ohlson ab', expense_account: '5410', created_at: '2026-11-01T10:00:00Z' },
        { description: 'Clas Ohlson AB', expense_account: '5800', created_at: '2026-10-01T10:00:00Z' },
      ],
    })
    const [row] = await run([report('r1')])
    expect(row.proposal?.expense_account).toBe('5410')
  })

  it('passes over a template that is not sure enough, books no cost from a cash ledger, or names an account outside the chart', async () => {
    for (const match of [template('5410', { confidence: 0.4 }), template('2893'), template('6110')]) {
      reads()
      everySeller(match)
      const [row] = await run([report('r1')])
      expect(row.proposal).toBeNull()
    }
  })

  it('proposes nothing for a company that is not registered for moms, and reads nothing more', async () => {
    mock.enqueue({ data: { vat_registered: false } })
    everySeller(template('5410'))
    expect((await run([report('r1')])).every((row) => row.proposal === null)).toBe(true)
    expect(templatesMock).not.toHaveBeenCalled()
    expect(mock.findCalls('chart_of_accounts', 'eq')).toEqual([])
    // A setting that was never answered counts as registered, as everywhere else.
    reads({ vatRegistered: null })
    everySeller(template('5410'))
    expect((await run([report('r1')]))[0].proposal?.expense_account).toBe('5410')
  })

  it('leaves an account with limited moms deduction to the form: representation, and a hired or leased personbil', async () => {
    for (const account of ['6071', '5820']) {
      reads()
      everySeller(template(account))
      const [row] = await run([report('r1')])
      expect(row.proposal).toBeNull()
    }
  })

  it('leaves a seller a booking review rule names to the form, and proposes for the others', async () => {
    reads()
    everySeller(template('5410'))
    rulesMock.mockResolvedValue([{ counterparty_key: 'clas ohlson', accounts: null }, { counterparty_key: null, accounts: ['5800'] }])
    const rows = await run([report('r1'), report('r2', { reading: reading('Byggmax AB') })])
    expect(rows.map((row) => row.proposal?.expense_account ?? null)).toEqual([null, '5410'])
  })

  it('asks for every seller in one read of the templates, and reads nothing when no report can use an account', async () => {
    reads()
    everySeller(template('5410'))
    const rows = await run([report('r1'), report('r2', { reading: reading('CLAS OHLSON AB') }), report('r3', { reading: reading('Taxi Stockholm') })])
    expect(rows.map((row) => row.proposal?.expense_account)).toEqual(['5410', '5410', '5410'])
    expect(templatesMock).toHaveBeenCalledTimes(1)
    expect((templatesMock.mock.calls[0][2] as Array<{ description: string }>).map((probe) => probe.description)).toEqual(['Clas Ohlson AB', 'Taxi Stockholm'])

    vi.clearAllMocks()
    const none = await run([
      report('r4', { reading: null }),
      report('r5', { stated_amount_sek: 359 }),
      report('r6', { reading: reading('Restaurangen', { merchantCategory: 'restaurant' }) }),
    ])
    expect(none.every((row) => row.proposal === null)).toBe(true)
    expect(templatesMock).not.toHaveBeenCalled()
    expect(client.from).not.toHaveBeenCalled()
  })

  it('proposes nothing for a report the reader made themselves: someone else decides it', async () => {
    reads()
    everySeller(template('5410'))
    const rows = await run([report('r1', { own: true }), report('r2')])
    expect(rows.map((row) => row.proposal?.expense_account ?? null)).toEqual([null, '5410'])
  })

  it('leaves every report to the form when a read fails or the chart is empty, and says so in the log', async () => {
    mock.enqueue({ data: null, error: { message: 'boom' } })
    expect((await run([report('r1')])).every((row) => row.proposal === null)).toBe(true)
    expect(log.warn).toHaveBeenCalledTimes(1)

    reads({ accounts: [] })
    everySeller(template('5410'))
    expect((await run([report('r1')])).every((row) => row.proposal === null)).toBe(true)

    reads()
    templatesMock.mockRejectedValueOnce(new Error('boom'))
    expect((await run([report('r1')])).every((row) => row.proposal === null)).toBe(true)
  })
})
