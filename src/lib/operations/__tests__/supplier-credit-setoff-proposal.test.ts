/**
 * supplier-invoices.set-off-credit as a proposal
 * (gnubok_set_off_supplier_credit): the approval books what the preview showed
 * or nothing, and the approver is told of an invoice that waits for attest.
 * The rules and the booking are supplier-credit-setoff/book.ts, tested there.
 * End to end over a real database:
 * tests/tool-pg/supplier-credit-on-its-own.tool.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'

const mocks = vi.hoisted(() => ({
  draft: vi.fn(),
  commit: vi.fn(),
  awaitsAttest: vi.fn(),
}))
vi.mock('@/lib/posting/port', () => ({
  postingPort: {
    draftJournalEntry: (...args: unknown[]) => mocks.draft(...args),
    commitSqlPosting: (...args: unknown[]) => mocks.commit(...args),
  },
}))
vi.mock('@/lib/invoices/supplier-voucher-matching', () => ({ afterSupplierInvoiceLinked: vi.fn(async () => null) }))
vi.mock('@/lib/supplier-invoices/attest-policy-read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supplier-invoices/attest-policy-read')>()),
  // The policy holds back what it is asked about, of the ones that wait.
  loadAttestBlockedInvoiceIds: async (_supabase: unknown, _companyId: string, ids: readonly string[]) => new Set(ids.filter((id) => mocks.awaitsAttest(id))),
}))

import { planStagedOperation } from '../stage'
import { supplierInvoicesSetOffCredit as setOffCredit } from '../supplier-invoice-actions'

const CREDIT = '66666666-6666-4666-8666-666666666666'
const INVOICE = '88888888-8888-4888-8888-888888888888'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger

const invoiceRow = (columns: Record<string, unknown>) => ({
  id: INVOICE,
  company_id: 'company-1',
  supplier_id: 'supplier-1',
  supplier_invoice_number: '10234',
  arrival_number: 12,
  status: 'registered',
  is_credit_note: false,
  currency: 'SEK',
  total: 12500,
  remaining_amount: 12500,
  invoice_date: '2026-03-02',
  due_date: '2026-04-01',
  registration_journal_entry_id: 'entry-1',
  bank_entered_at: null,
  default_dimensions: {},
  vat_amount_sek: 2500,
  vat_treatment: 'standard_25',
  ...columns,
})

/** The books with the two invoices as they stand when asked. */
function books({ credit = {}, invoice = {} }: { credit?: Record<string, unknown>; invoice?: Record<string, unknown> } = {}) {
  const company = { company_id: 'company-1' }
  const { supabase } = createRowsMockSupabase({
    supplier_invoices: [
      invoiceRow(invoice),
      invoiceRow({ id: CREDIT, supplier_invoice_number: 'K-778', arrival_number: 13, total: -1250, remaining_amount: -1250, invoice_date: '2026-03-18', ...credit }),
    ],
    suppliers: [{ ...company, id: 'supplier-1', name: 'Dryck och Back AB' }],
    company_settings: [{ ...company, accounting_method: 'accrual', defer_invoice_booking: false }],
    chart_of_accounts: [{ ...company, account_number: '2440', is_active: true }],
    fiscal_periods: [{ ...company, id: 'period-1', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }],
  })
  return { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log }
}

const input = setOffCredit.input.parse({
  supplier_invoice_id: CREDIT,
  allocations: [{ supplier_invoice_id: INVOICE, amount: 500 }],
  setoff_date: '2026-03-20',
})
async function propose(now: Parameters<typeof books>[0] = {}) {
  const outcome = await setOffCredit.run(books(now), input, { dryRun: true })
  if (!outcome.ok || !outcome.dryRun) throw new Error('refused')
  return planStagedOperation(setOffCredit.mcp!.stage!, input, outcome.preview)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.draft.mockResolvedValue({ id: 'entry-2', status: 'draft' })
  mocks.commit.mockResolvedValue({ outcome: 'posted', entry: { id: 'entry-2', voucher_series: 'A', voucher_number: 12 } })
})

describe('the set-off of a supplier credit as a proposal', () => {
  it('is booked as its card says, and not at all once what is left of the credit or the invoice has changed', async () => {
    const { preview, params } = await propose()
    expect(preview).toMatchObject({ amount: 500, credit_remaining_after: 750, invoices: [{ remaining_after: 12000 }] })
    const approve = (now: Parameters<typeof books>[0] = {}) => setOffCredit.run(books(now), setOffCredit.input.parse(params), { dryRun: false })

    // The same 500 set off in the app meanwhile, or by another proposal: the credit still has room for it.
    const changed = { ok: false, code: 'SI_SETOFF_PROPOSAL_CHANGED' }
    expect(await approve({ credit: { remaining_amount: -750, status: 'partially_paid' }, invoice: { remaining_amount: 12000, status: 'partially_paid' } })).toMatchObject(changed)
    expect(await approve({ invoice: { remaining_amount: 11500, status: 'partially_paid' } })).toMatchObject(changed)
    expect(mocks.draft).not.toHaveBeenCalled()

    // An attest, or a due date that has passed, changes nothing the card says.
    expect(await approve({ invoice: { status: 'approved', approved_at: '2026-03-19T08:00:00Z' } })).toMatchObject({ ok: true, data: { amount: 500 } })
    expect(await approve({ invoice: { status: 'overdue' } })).toMatchObject({ ok: true })
  })

  it('names an invoice that waits for attest, for the agent and the approver', async () => {
    const without = await propose()
    expect(without.preview).not.toHaveProperty('warnings')
    expect(without.extras).not.toHaveProperty('complianceNote')

    mocks.awaitsAttest.mockReturnValue(true)
    const { preview, extras } = await propose()
    expect(preview.warnings).toMatchObject([{ code: 'SI_SETOFF_AWAITS_ATTEST' }])
    expect(extras.complianceNote).toMatch(/^Väntar på attest: 10234\./)

    // Part paid already, it can no longer be attested: asking for it would be no way on.
    expect((await propose({ invoice: { status: 'partially_paid', remaining_amount: 9000 } })).preview).not.toHaveProperty('warnings')
  })
})
