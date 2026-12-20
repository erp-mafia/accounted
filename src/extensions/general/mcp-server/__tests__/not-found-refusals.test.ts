/**
 * A record the agent named that the company does not have, as the agent
 * receives it through the one dispatch point (toToolError → getStructuredError):
 * a not-found code with retryable false, never UNKNOWN_ERROR.
 *
 * Seen in production: gnubok_get_payslip ("Employee not found in this salary
 * run"), gnubok_year_end_readiness ("Fiscal period not found"),
 * gnubok_suggest_categories ("No transactions found") and
 * gnubok_reject_pending_operation (an unknown category) each threw a plain
 * Error, so the agent was told "Något gick fel. Försök igen." for a call no
 * retry can fix.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

import { tools } from '../server'
import { toToolError } from '../tool-result'
import { getErrorEntry } from '@/lib/errors/structured-errors'

const tool = (name: string) => {
  const found = tools.find((t) => t.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

/** Run a tool that must refuse, and return the envelope the agent receives. */
async function refusal(name: string, args: Record<string, unknown>, supabase: unknown) {
  let thrown: unknown
  try {
    await tool(name).execute(args, 'company-1', 'user-1', supabase as never, { type: 'api_key' })
  } catch (err) {
    thrown = err
  }
  expect(thrown, `${name} should have refused`).toBeDefined()
  return toToolError(thrown, { toolName: name }).error
}

const RUN_ID = '5a1a0000-0000-4000-8000-000000000001'
const EMPLOYEE_ID = '5a1a0000-0000-4000-8000-000000000002'
const PERIOD_ID = '5a1a0000-0000-4000-8000-000000000003'
const TX_ID = '5a1a0000-0000-4000-8000-000000000004'
const OP_ID = '5a1a0000-0000-4000-8000-000000000005'
const SI_ID = '5a1a0000-0000-4000-8000-000000000006'
const NO_ROW = { code: 'PGRST116', message: 'Cannot coerce the result to a single JSON object', details: 'The result contains 0 rows' }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('a record the company does not have is a not-found refusal', () => {
  it('get_payslip: an employee outside the run is SALARY_RUN_EMPLOYEE_NOT_FOUND', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    const error = await refusal('gnubok_get_payslip', { salary_run_id: RUN_ID, employee_id: EMPLOYEE_ID }, supabase)

    expect(error).toMatchObject({
      code: 'SALARY_RUN_EMPLOYEE_NOT_FOUND',
      retryable: false,
      message_sv: getErrorEntry('SALARY_RUN_EMPLOYEE_NOT_FOUND')?.message_sv,
    })
    expect(error.message_en).toContain('gnubok_get_salary_run')
  })

  it('year_end_readiness: an unknown fiscal_period_id is PERIOD_NOT_FOUND', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: NO_ROW })
    const error = await refusal('gnubok_year_end_readiness', { fiscal_period_id: PERIOD_ID }, supabase)

    expect(error).toMatchObject({ code: 'PERIOD_NOT_FOUND', retryable: false })
    expect(error.message_en).toContain('gnubok_list_fiscal_periods')
  })

  it('lock_period answers an unknown period the same way', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: NO_ROW })
    const error = await refusal('gnubok_lock_period', { fiscal_period_id: PERIOD_ID }, supabase)

    expect(error).toMatchObject({ code: 'PERIOD_NOT_FOUND', retryable: false })
  })

  it('suggest_categories: ids that match no transaction are TX_CATEGORIZE_TX_NOT_FOUND', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    const error = await refusal('gnubok_suggest_categories', { transaction_ids: [TX_ID] }, supabase)

    expect(error).toMatchObject({ code: 'TX_CATEGORIZE_TX_NOT_FOUND', retryable: false })
    expect(error.message_en).toContain('gnubok_list_uncategorized_transactions')
  })

  it('approve_supplier_invoice: an unknown invoice is SI_NOT_FOUND', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    // Read with .maybeSingle(): no row is null, not PGRST116.
    enqueue({ data: null, error: null })
    const error = await refusal('gnubok_approve_supplier_invoice', { supplier_invoice_id: SI_ID }, supabase)

    expect(error).toMatchObject({ code: 'SI_NOT_FOUND', retryable: false })
  })
})

describe('a failed read is not a not-found refusal', () => {
  const TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout' }
  const INVOICE_ID = '5a1a0000-0000-4000-8000-000000000007'
  const cases: Array<{ name: string; args: Record<string, unknown>; before?: Array<{ data: unknown }> }> = [
    { name: 'gnubok_mark_invoice_as_paid', args: { invoice_id: INVOICE_ID, payment_date: '2026-06-10' } },
    { name: 'gnubok_send_invoice', args: { invoice_id: INVOICE_ID, channel: 'kivra' } },
    { name: 'gnubok_mark_invoice_as_sent', args: { invoice_id: INVOICE_ID } },
    { name: 'gnubok_match_transaction_to_invoice', args: { transaction_id: TX_ID, invoice_id: INVOICE_ID } },
    {
      name: 'gnubok_match_transaction_to_invoice',
      args: { transaction_id: TX_ID, invoice_id: INVOICE_ID },
      before: [{ data: { id: TX_ID, amount: 1250, currency: 'SEK', date: '2026-06-10', journal_entry_id: null, is_ignored: false } }],
    },
    { name: 'gnubok_find_voucher_candidates_for_invoice', args: { invoice_id: INVOICE_ID } },
    { name: 'gnubok_close_period', args: { fiscal_period_id: PERIOD_ID } },
    { name: 'gnubok_lock_period', args: { fiscal_period_id: PERIOD_ID } },
    { name: 'gnubok_uncategorize_transaction', args: { transaction_id: TX_ID } },
    { name: 'gnubok_settle_rot_rut_payout', args: { transaction_id: TX_ID, request_ids: [OP_ID] } },
    {
      name: 'gnubok_update_invoice',
      args: { invoice_id: INVOICE_ID, items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25 }] },
      before: [{ data: { id: INVOICE_ID, status: 'draft', invoice_number: null, customer_id: 'cust-1', document_type: 'invoice', currency: 'SEK', creation_complete: true } }],
    },
    {
      name: 'gnubok_create_voucher',
      args: {
        fiscal_period_id: PERIOD_ID,
        entry_date: '2026-06-15',
        description: 'Kontorsmaterial',
        lines: [
          { account_number: '6110', debit_amount: 100, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 100 },
        ],
      },
    },
  ]

  it.each(cases)('$name answers the read as a transient failure, not as not found', async ({ name, args, before }) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    for (const row of before ?? []) enqueue(row)
    enqueue({ data: null, error: TIMEOUT })
    const error = await refusal(name, args, supabase)

    expect(error.code).not.toMatch(/NOT_FOUND/)
    expect(error).toMatchObject({ code: 'TRANSIENT_ERROR', retryable: true })
  })
})

describe('reject_pending_operation names a category outside the list', () => {
  it('is VALIDATION_ERROR on category, before any write', async () => {
    const from = vi.fn()
    const rpc = vi.fn()
    const error = await refusal('gnubok_reject_pending_operation', { operation_id: OP_ID, category: 'wrong_vat' }, { from, rpc })

    expect(error).toMatchObject({ code: 'VALIDATION_ERROR', retryable: false, message_sv: 'category: Ogiltigt värde.' })
    expect(error.message_en).toBe('category must be one of: wrong_category, wrong_amount, duplicate, wrong_period, other')
    expect(from).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('server.ts answers a missing record with a code', () => {
  it('has no plain "not found" throws left', () => {
    // A bare Error naming a missing record resolves to UNKNOWN_ERROR again.
    const source = fs.readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8')
    const plain = source.match(/throw new Error\(['`"][^'`"\n]*(?:not found|hittades inte)/gi) ?? []
    expect(plain).toEqual([])
  })
})
