/**
 * The booking proposals on the approver's list: the account is found the way
 * the approval form finds it (the seller's counterparty template, else the
 * company's latest utlägg for the seller), once per seller, and a failed
 * read leaves every report to the form.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { CompanyEmployeeExpenseReport, ReceiptReadingKept } from '@/lib/expenses/employee-expense-reports'

const templateMock = vi.fn()
vi.mock('@/lib/bookkeeping/counterparty-templates', () => ({
  findCounterpartyTemplateForName: (...args: unknown[]) => templateMock(...args),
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
]
/** The two reads every lookup starts with: the company's claims, then its chart. */
const reads = (claims: unknown[] = [], accounts: unknown[] = chart) => {
  mock.enqueue({ data: claims })
  mock.enqueue({ data: accounts })
}
const run = (reports: CompanyEmployeeExpenseReport[]) => withApprovalProposals(client, COMPANY_ID, reports, log)

describe('withApprovalProposals', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mock.reset()
    templateMock.mockResolvedValue(null)
  })

  it("proposes the booking on the account of the seller's counterparty template, named from the chart", async () => {
    reads()
    templateMock.mockResolvedValue({ confidence: 0.9, matchMethod: 'exact_normalized', template: { debit_account: '5410', credit_account: '1930' } })
    const [row] = await run([report('r1')])
    expect(row.proposal).toEqual({
      description: 'Clas Ohlson AB',
      expense_date: '2026-12-07',
      amount: 349,
      vat_amount: 69.8,
      expense_account: '5410',
      expense_account_name: 'Förbrukningsinventarier',
    })
    expect(templateMock).toHaveBeenCalledWith(client, COMPANY_ID, 'Clas Ohlson AB')
    // Both reads are the company's own.
    expect(mock.findCalls('expense_claims', 'eq')).toEqual([['company_id', COMPANY_ID]])
    expect(mock.findCalls('chart_of_accounts', 'eq')).toEqual([['company_id', COMPANY_ID], ['is_active', true]])
  })

  it("falls back to the account of the company's latest utlägg for the same seller", async () => {
    reads([
      { description: 'clas  ohlson ab', expense_account: '5410', created_at: '2026-11-01T10:00:00Z' },
      { description: 'Clas Ohlson AB', expense_account: '5800', created_at: '2026-10-01T10:00:00Z' },
    ])
    const [row] = await run([report('r1')])
    expect(row.proposal?.expense_account).toBe('5410')
  })

  it('passes over a template that is not sure enough, books no cost from a cash ledger, or names an account outside the chart', async () => {
    for (const template of [
      { confidence: 0.4, template: { debit_account: '5410', credit_account: '1930' } },
      { confidence: 0.9, template: { debit_account: '2893', credit_account: '1930' } },
      { confidence: 0.9, template: { debit_account: '6110', credit_account: '1930' } },
    ]) {
      reads()
      templateMock.mockResolvedValueOnce(template)
      const [row] = await run([report('r1')])
      expect(row.proposal).toBeNull()
    }
  })

  it('looks a seller up once however many receipts it has, and reads nothing when no report can use an account', async () => {
    reads()
    templateMock.mockResolvedValue({ confidence: 0.9, template: { debit_account: '5410', credit_account: '1930' } })
    const rows = await run([report('r1'), report('r2', { reading: reading('CLAS OHLSON AB') }), report('r3', { reading: reading('Taxi Stockholm') })])
    expect(rows.map((row) => row.proposal?.expense_account)).toEqual(['5410', '5410', '5410'])
    expect(templateMock).toHaveBeenCalledTimes(2)

    vi.clearAllMocks()
    const none = await run([
      report('r4', { reading: null }),
      report('r5', { stated_amount_sek: 359 }),
      report('r6', { reading: reading('Restaurangen', { merchantCategory: 'restaurant' }) }),
    ])
    expect(none.every((row) => row.proposal === null)).toBe(true)
    expect(templateMock).not.toHaveBeenCalled()
    expect(client.from).not.toHaveBeenCalled()
  })

  it("proposes nothing for a report the reader made themselves: someone else decides it", async () => {
    reads()
    templateMock.mockResolvedValue({ confidence: 0.9, template: { debit_account: '5410', credit_account: '1930' } })
    const rows = await run([report('r1', { own: true }), report('r2')])
    expect(rows.map((row) => row.proposal?.expense_account ?? null)).toEqual([null, '5410'])
  })

  it('leaves every report to the form when a read fails or the chart is empty, and says so in the log', async () => {
    mock.enqueue({ data: null, error: { message: 'boom' } })
    mock.enqueue({ data: chart })
    expect((await run([report('r1')])).every((row) => row.proposal === null)).toBe(true)
    expect(log.warn).toHaveBeenCalledTimes(1)

    reads([], [])
    templateMock.mockResolvedValue({ confidence: 0.9, template: { debit_account: '5410', credit_account: '1930' } })
    expect((await run([report('r1')])).every((row) => row.proposal === null)).toBe(true)

    reads()
    templateMock.mockRejectedValueOnce(new Error('boom'))
    expect((await run([report('r1')])).every((row) => row.proposal === null)).toBe(true)
  })
})
