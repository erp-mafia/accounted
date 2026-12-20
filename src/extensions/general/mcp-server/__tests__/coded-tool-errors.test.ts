/**
 * Every tool error carries a code an agent can act on. A bare
 * `throw new Error(text)` reached the agent as UNKNOWN_ERROR, "Något gick fel.
 * Försök igen.", whether the call named a record that does not exist, asked
 * for a state change the record cannot take, or hit a database that was
 * briefly busy: one answer for a refusal no retry fixes and a failure a retry
 * does. Each case below makes one such site fail and reads the error the way
 * the dispatcher does (toToolError): the code is the specific one, and
 * retryable says whether the same call can succeed later.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { tools } from '../server'
import { toToolError } from '../tool-result'
import { eventBus } from '@/lib/events'
import { createQueuedMockSupabase, createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const ID = '33333333-3333-4333-8333-333333333333'

/** A database that could not take a row lock: transient by SQLSTATE alone, not by its text. */
const LOCK_NOT_AVAILABLE = { message: 'could not obtain lock on row in relation "x"', code: '55P03' }

function tool(name: string) {
  const found = tools.find((t) => t.name === name)
  if (!found) throw new Error(`tool ${name} not registered`)
  return found
}

type Tables = Record<string, TableMockResolver | { data: unknown; error?: unknown } | Array<{ data: unknown; error?: unknown }>>

/** The structured error the agent receives when `name` refuses these arguments. */
async function agentError(name: string, args: Record<string, unknown>, tables: Tables) {
  const { supabase } = createTableMockSupabase(tables as never)
  try {
    await tool(name).execute(args, COMPANY_ID, USER_ID, supabase as never, { type: 'api_key' } as never)
  } catch (err) {
    return toToolError(err, { toolName: name }).error
  }
  throw new Error(`${name} did not refuse`)
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('a refusal names its cause', () => {
  it('gnubok_list_dimension_values: an unregistered dimension is DIMENSION_NOT_FOUND', async () => {
    const error = await agentError('gnubok_list_dimension_values', { sie_dim_no: 12 }, {
      dimensions: { data: null },
    })
    expect(error.code).toBe('DIMENSION_NOT_FOUND')
    expect(error.retryable).toBe(false)
  })

  it('gnubok_create_dimension_value: an archived code is DIMENSION_VALUE_ARCHIVED', async () => {
    const error = await agentError('gnubok_create_dimension_value', { sie_dim_no: 6, code: 'P099', name: 'Igen' }, {
      dimensions: { data: { id: 'dim-6', sie_dim_no: 6, name: 'Projekt', resets_annually: false } },
      dimension_values: { data: { id: 'v1', code: 'P099', name: 'Gammalt', is_active: false } },
    })
    expect(error.code).toBe('DIMENSION_VALUE_ARCHIVED')
    expect(error.retryable).toBe(false)
  })

  it('gnubok_uncategorize_transaction: a transaction with no verifikat is TX_UNCATEGORIZE_NOT_BOOKED', async () => {
    const error = await agentError('gnubok_uncategorize_transaction', { transaction_id: ID }, {
      transactions: { data: { id: ID, description: 'Hyra', amount: -1000, currency: 'SEK', date: '2026-10-01', journal_entry_id: null } },
    })
    expect(error.code).toBe('TX_UNCATEGORIZE_NOT_BOOKED')
    expect(error.retryable).toBe(false)
  })

  it('gnubok_delete_draft_invoice: a sent invoice is INVOICE_DELETE_NOT_DRAFT', async () => {
    const error = await agentError('gnubok_delete_draft_invoice', { invoice_id: ID }, {
      invoices: { data: { id: ID, invoice_number: '1001', status: 'sent', total: 1250, currency: 'SEK', customer: { name: 'Kund AB' } } },
    })
    expect(error.code).toBe('INVOICE_DELETE_NOT_DRAFT')
    expect(error.retryable).toBe(false)
  })

  it('gnubok_reverse_journal_entry: an id no verifikat has is JOURNAL_ENTRY_NOT_FOUND', async () => {
    const error = await agentError('gnubok_reverse_journal_entry', { entry_id: ID }, {
      journal_entries: { data: null },
    })
    expect(error.code).toBe('JOURNAL_ENTRY_NOT_FOUND')
    expect(error.retryable).toBe(false)
  })

  it('gnubok_correct_entry: correction lines that do not balance are JOURNAL_ENTRY_NOT_BALANCED', async () => {
    const error = await agentError(
      'gnubok_correct_entry',
      {
        entry_id: ID,
        lines: [
          { account_number: '1930', debit_amount: 100, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 50 },
        ],
      },
      {},
    )
    expect(error.code).toBe('JOURNAL_ENTRY_NOT_BALANCED')
    expect(error.retryable).toBe(false)
  })

  it('gnubok_approve_supplier_invoice: an invoice already attested is SI_APPROVE_NOT_REGISTERED', async () => {
    const error = await agentError('gnubok_approve_supplier_invoice', { supplier_invoice_id: ID }, {
      supplier_invoices: { data: { id: ID, status: 'approved', approved_at: '2026-11-02T10:00:00Z', total: 500, currency: 'SEK' } },
    })
    expect(error.code).toBe('SI_APPROVE_NOT_REGISTERED')
    expect(error.retryable).toBe(false)
  })

  it('gnubok_book_skattekonto_row: a row booked already is SKATTEKONTO_ROWS_NOTHING_BOOKABLE', async () => {
    const error = await agentError('gnubok_book_skattekonto_row', { skattekonto_transaction_id: ID }, {
      company_settings: { data: { skattekonto_in_books: true } },
      skattekonto_transactions: {
        data: { id: ID, transaktionsdatum: '2026-10-12', transaktionstext: 'Ränta', belopp_skatteverket: -12, status: 'booked', is_ignored: false, journal_entry_id: 'je-1' },
      },
    })
    expect(error.code).toBe('SKATTEKONTO_ROWS_NOTHING_BOOKABLE')
    expect(error.message_en).toMatch(/ALREADY_BOOKED/)
    expect(error.retryable).toBe(false)
  })

  it('gnubok_post_annual_depreciation: a locked year is PERIOD_LOCKED', async () => {
    const error = await agentError('gnubok_post_annual_depreciation', { fiscal_period_id: ID }, {
      fiscal_periods: { data: { id: ID, name: 'FY 2025', period_end: '2025-12-31', is_closed: false, locked_at: '2026-02-01T00:00:00Z', closing_entry_id: null } },
    })
    expect(error.code).toBe('PERIOD_LOCKED')
    expect(error.retryable).toBe(false)
  })

  it('gnubok_list_transactions_without_documents: the RPC refusing the company is FORBIDDEN', async () => {
    const error = await agentError('gnubok_list_transactions_without_documents', {}, {
      'rpc:transactions_without_documents': { data: { ok: false, code: 'TRANSACTIONS_WITHOUT_DOCUMENTS_FORBIDDEN' } },
    })
    expect(error.code).toBe('FORBIDDEN')
    expect(error.retryable).toBe(false)
  })
})

describe('a database failure keeps its SQLSTATE, so a busy database reads as retryable', () => {
  it('gnubok_list_pending_operations: a failed read is TRANSIENT_ERROR', async () => {
    const error = await agentError('gnubok_list_pending_operations', {}, {
      pending_operations: { data: null, error: LOCK_NOT_AVAILABLE },
    })
    expect(error.code).toBe('TRANSIENT_ERROR')
    expect(error.retryable).toBe(true)
  })

  it('gnubok_list_accrual_schedules: a failed read is TRANSIENT_ERROR', async () => {
    const error = await agentError('gnubok_list_accrual_schedules', {}, {
      accrual_schedules: { data: null, error: LOCK_NOT_AVAILABLE },
    })
    expect(error.code).toBe('TRANSIENT_ERROR')
    expect(error.retryable).toBe(true)
  })

  it('gnubok_forget_fact: an id that names no fact is NOT_FOUND, not a crash', async () => {
    const error = await agentError('gnubok_forget_fact', { id: ID }, {
      agent_memory: { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116', details: 'The result contains 0 rows' } },
    })
    expect(error.code).toBe('NOT_FOUND')
    expect(error.retryable).toBe(false)
  })

  it('gnubok_lock_period: a guard that cannot run is PERIOD_LOCK_CHECK_FAILED, retryable', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'fp-1', name: 'FY 2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null } })
    enqueue({ data: null, error: { message: 'connection reset' }, count: null })
    const thrown = await tool('gnubok_lock_period')
      .execute({ fiscal_period_id: 'fp-1' }, COMPANY_ID, USER_ID, supabase as never, { type: 'api_key' } as never)
      .then(() => null, (err: unknown) => err)
    const error = toToolError(thrown, { toolName: 'gnubok_lock_period' }).error
    expect(error.code).toBe('PERIOD_LOCK_CHECK_FAILED')
    expect(error.retryable).toBe(true)
  })
})
