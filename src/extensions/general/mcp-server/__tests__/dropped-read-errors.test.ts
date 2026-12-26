/**
 * A read that fails for a moment answers `{ data: null, error }`: supabase-js
 * does not throw. Where a tool took only `data`, the failure read as "there is
 * nothing": an invoice "not found", a period "not found", no employees on a
 * salary run, no similar supplier, a chart without the accounts. Each case
 * below makes one read fail with a statement timeout and shows the tool now
 * answers that error (its SQLSTATE kept, so it is retryable) and stages
 * nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

// The dry runs these tools run before their own reads: the services are
// tested on their own, here they pass so the read after them is reached.
const { payslipDryRun, runSalaryDryRun } = vi.hoisted(() => ({
  payslipDryRun: vi.fn(),
  runSalaryDryRun: vi.fn(),
}))
vi.mock('@/lib/salary/payslip-lines', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/payslip-lines')>()),
  updatePayslipLine: payslipDryRun,
}))
// Email is configured: the bulk send checks it before its reads.
vi.mock('@/lib/email/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/service')>()),
  getEmailService: vi.fn(async () => ({ isConfigured: () => true })),
}))
vi.mock('@/lib/salary/run-employees', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/run-employees')>()),
  setRunEmployeeSalary: runSalaryDryRun,
}))

import { tools } from '../server'
import { eventBus } from '@/lib/events'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ID = '44444444-4444-4444-8444-444444444444'

const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' }

type Chain = Parameters<TableMockResolver>[0]
const selected = (chain: Chain): string => String(chain.find((c) => c.method === 'select')?.args[0] ?? '')
const isWrite = (chain: Chain) => chain.some((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))

/** A table that answers `rows` to every read and fails the read `fails` picks. */
function table(rows: unknown, fails: (chain: Chain) => boolean = () => true): TableMockResolver {
  return (chain) => (!isWrite(chain) && fails(chain) ? { data: null, error: TIMEOUT } : { data: rows, error: null })
}

function client(tables: Record<string, TableMockResolver | { data: unknown }>) {
  const db = createTableMockSupabase(tables)
  return {
    supabase: db.supabase as never,
    staged: () => db.calls.some((c) => c.table === 'pending_operations' && c.method === 'insert'),
  }
}

function tool(name: string) {
  const found = tools.find((t) => t.name === name)
  if (!found) throw new Error(`tool ${name} not registered`)
  return found
}

async function expectReadError(name: string, args: Record<string, unknown>, db: ReturnType<typeof client>) {
  await expect(tool(name).execute(args, COMPANY_ID, USER_ID, db.supabase, undefined)).rejects.toMatchObject({ code: '57014' })
  expect(db.staged()).toBe(false)
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('a failed read is answered as the failure, not as nothing', () => {
  it('gnubok_approve_supplier_invoice: not "supplier invoice not found"', async () => {
    await expectReadError('gnubok_approve_supplier_invoice', { supplier_invoice_id: ID }, client({ supplier_invoices: table(null) }))
  })

  it('gnubok_convert_invoice: not "invoice not found"', async () => {
    await expectReadError('gnubok_convert_invoice', { invoice_id: ID }, client({ invoices: table(null) }))
  })

  it('gnubok_credit_invoice: not "invoice not found"', async () => {
    await expectReadError(
      'gnubok_credit_invoice',
      { invoice_id: ID },
      client({ invoices: table(null), company_settings: { data: { accounting_method: 'accrual' } } }),
    )
  })

  it('gnubok_delete_draft_invoice: not "invoice not found"', async () => {
    await expectReadError('gnubok_delete_draft_invoice', { invoice_id: ID }, client({ invoices: table(null) }))
  })

  it('gnubok_run_year_end: not "period not found"', async () => {
    await expectReadError('gnubok_run_year_end', { fiscal_period_id: ID }, client({ fiscal_periods: table(null) }))
  })

  it('gnubok_post_annual_depreciation: not "period not found"', async () => {
    await expectReadError('gnubok_post_annual_depreciation', { fiscal_period_id: ID }, client({ fiscal_periods: table(null) }))
  })

  it('gnubok_uncategorize_transaction: not "the verifikat is not posted, nothing to reverse"', async () => {
    await expectReadError(
      'gnubok_uncategorize_transaction',
      { transaction_id: ID },
      client({
        transactions: { data: { id: ID, description: 'Hyra', amount: -1000, currency: 'SEK', date: '2026-10-01', category: 'rent', journal_entry_id: OTHER_ID } },
        journal_entries: table(null),
      }),
    )
  })

  it('gnubok_export_sie: not "company settings not found"', async () => {
    await expectReadError('gnubok_export_sie', { fiscal_period_id: ID }, client({ company_settings: table(null) }))
  })

  it('gnubok_book_skattekonto_row: not "the skattekonto row was not found"', async () => {
    await expectReadError(
      'gnubok_book_skattekonto_row',
      { skattekonto_transaction_id: ID },
      client({ company_settings: { data: { skattekonto_in_books: true } }, skattekonto_transactions: table(null) }),
    )
  })

  it('gnubok_book_skattekonto_rows: not every row skipped as not found', async () => {
    await expectReadError(
      'gnubok_book_skattekonto_rows',
      { skattekonto_transaction_ids: [ID, OTHER_ID] },
      client({
        company_settings: { data: { skattekonto_in_books: true } },
        // Only the rows the call names fail; any later read of the table answers.
        skattekonto_transactions: table([], (chain) => chain.some((c) => c.method === 'in' && c.args[0] === 'id')),
      }),
    )
  })

  it('gnubok_bulk_book_inbox_items: not a batch staged with no dates or total', async () => {
    await expectReadError(
      'gnubok_bulk_book_inbox_items',
      { item_ids: [ID], category: 'expense_software' },
      client({
        invoice_inbox_items: { data: [{ id: ID, matched_transaction_id: OTHER_ID, created_journal_entry_id: null, created_supplier_invoice_id: null }] },
        transactions: table(null),
      }),
    )
  })

  it('gnubok_suggest_categories: not every row under no_signal_transaction_ids', async () => {
    await expectReadError(
      'gnubok_suggest_categories',
      { transaction_ids: [ID] },
      client({
        transactions: { data: [{ id: ID, description: 'Hyra', amount: -1000, currency: 'SEK', date: '2026-10-01' }] },
        mapping_rules: table(null),
      }),
    )
  })

  it('gnubok_get_salary_run: not a run with no employees and zero totals', async () => {
    await expectReadError(
      'gnubok_get_salary_run',
      { salary_run_id: ID },
      client({
        salary_runs: { data: { id: ID, period_year: 2026, period_month: 10, status: 'draft' } },
        salary_run_employees: table(null),
      }),
    )
  })

  it('gnubok_create_salary_run: not a preview of a run with no employees', async () => {
    await expectReadError(
      'gnubok_create_salary_run',
      { period_year: 2026, period_month: 10, payment_date: '2026-10-25' },
      client({ employees: table([], (chain) => chain.some((c) => c.method === 'select' && (c.args[1] as { head?: boolean } | undefined)?.head === true)) }),
    )
  })

  it('gnubok_update_payslip_line: not staged without the period check', async () => {
    payslipDryRun.mockResolvedValue({ ok: true, data: { item_type: 'bonus', description: 'Bonus', amount: 1000 } })
    await expectReadError(
      'gnubok_update_payslip_line',
      { salary_run_id: ID, salary_line_item_id: OTHER_ID, amount: 1000 },
      client({ salary_runs: table(null) }),
    )
  })

  it('gnubok_set_run_salary: not staged without the period check', async () => {
    runSalaryDryRun.mockResolvedValue({
      ok: true,
      data: { salary_run_employee_id: OTHER_ID, salary_type: 'monthly', previous_monthly_salary: 30000, monthly_salary: 32000 },
    })
    await expectReadError(
      'gnubok_set_run_salary',
      { salary_run_id: ID, employee_id: OTHER_ID, monthly_salary: 32000 },
      client({ salary_runs: table(null), employees: { data: { first_name: 'Ada', last_name: 'Ek' } } }),
    )
  })

  it('gnubok_bulk_send_invoices: not titled "send" for drafts the approval books', async () => {
    await expectReadError(
      'gnubok_bulk_send_invoices',
      { invoice_ids: [ID] },
      client({
        invoices: {
          data: [{
            id: ID, company_id: COMPANY_ID, document_type: 'invoice', status: 'draft', invoice_number: null, invoice_date: '2026-10-01',
            total: 1250, currency: 'SEK', customer_id: OTHER_ID,
            customer: { id: OTHER_ID, name: 'Kund AB', email: 'kund@example.se', address_line1: 'Gatan 1', postal_code: '11122', city: 'Stockholm' },
          }],
        },
        company_settings: table(
          { company_name: 'Bolaget AB', address_line1: 'Vägen 2', postal_code: '11133', city: 'Stockholm', bankgiro: '991-2346', accounting_method: 'accrual' },
          (chain) => selected(chain).includes('defer_invoice_booking'),
        ),
      }),
    )
  })
})
