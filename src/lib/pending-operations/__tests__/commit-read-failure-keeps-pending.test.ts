/**
 * A read that fails before an executor writes anything says nothing about
 * whether the row is there. Answered as 404 it rejected the proposal and told
 * the agent the customer, invoice, period or verifikat was gone, so the agent
 * would stage it again or create it anew. These executors now hand the
 * proposal back to 'pending' with TRANSIENT_ERROR, and write nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const freeEmailLimitRefusal = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null))
vi.mock('@/lib/usage/free-email', async () => ({ ...(await import('@/tests/free-email-fake')), freeEmailLimitRefusal }))
// send_invoice: an ordinary company with the capability, read before the claim.
vi.mock('@/lib/sandbox/guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sandbox/guard')>()),
  isSandboxCompany: vi.fn().mockResolvedValue(false),
}))
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/email/service', () => ({
  getEmailService: () => ({ isConfigured: () => true, sendEmail: vi.fn() }),
}))
const postingPortCalls = vi.hoisted(() => vi.fn())
vi.mock('@/lib/posting/port', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/posting/port')>()
  // Every call into the posting port is recorded: none may happen here.
  const port = new Proxy(actual.postingPort as object, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function'
        ? (...args: unknown[]) => {
            postingPortCalls(prop)
            return (value as (...a: unknown[]) => unknown).apply(target, args)
          }
        : value
    },
  })
  return { ...actual, postingPort: port }
})

import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import type { PendingOperation } from '@/types'
import { commitPendingOperation } from '../commit'

const TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout' }
const INVOICE_ID = '11111111-1111-4111-8111-111111111111'

function makePendingOp(operation_type: string, params: Record<string, unknown>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type,
    status: 'pending',
    title: 'test',
    params,
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2026-06-01T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-06-01T00:00:00Z',
  } as PendingOperation
}

function draft() {
  return {
    id: INVOICE_ID,
    status: 'draft',
    invoice_number: null,
    journal_entry_id: null,
    is_self_billed: false,
    credited_invoice_id: null,
    customer_id: 'cust-1',
    document_type: 'invoice',
    invoice_date: '2026-07-01',
    due_date: '2026-07-31',
    currency: 'SEK',
    default_dimensions: {},
  }
}

const cases: Array<{ name: string; op: PendingOperation; before: Array<{ data: unknown }> }> = [
  {
    name: 'create_invoice: the customer read',
    op: makePendingOp('create_invoice', {
      customer_id: 'cust-1',
      invoice_date: '2026-06-01',
      due_date: '2026-07-01',
      items: [{ description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, vat_rate: 25 }],
    }),
    before: [],
  },
  {
    name: 'update_invoice: the invoice read',
    op: makePendingOp('update_invoice', { invoice_id: INVOICE_ID, changes: { notes: 'x' } }),
    before: [],
  },
  {
    name: 'update_invoice: the customer read',
    op: makePendingOp('update_invoice', { invoice_id: INVOICE_ID, changes: { notes: 'x' } }),
    before: [{ data: draft() }],
  },
  {
    name: 'mark_invoice_paid: the invoice read',
    op: makePendingOp('mark_invoice_paid', { invoice_id: INVOICE_ID, payment_date: '2026-06-10' }),
    before: [],
  },
  {
    name: 'send_invoice: the invoice read',
    op: makePendingOp('send_invoice', { invoice_id: INVOICE_ID }),
    before: [],
  },
  {
    name: 'mark_invoice_sent: the invoice read',
    op: makePendingOp('mark_invoice_sent', { invoice_id: INVOICE_ID }),
    before: [],
  },
  {
    name: 'create_voucher (opening balance): the fiscal period read',
    op: makePendingOp('create_voucher', {
      entry_date: '2026-01-01',
      description: 'Ingående balans',
      fiscal_period_id: 'fp-1',
      is_opening_balance: true,
      lines: [
        { account_number: '1930', debit_amount: 1000, credit_amount: 0 },
        { account_number: '2081', debit_amount: 0, credit_amount: 1000 },
      ],
    }),
    before: [],
  },
  {
    name: 'correct_entry: the verifikat read',
    op: makePendingOp('correct_entry', {
      entry_id: 'je-1',
      lines: [
        { account_number: '5410', debit_amount: 1000, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
      ],
    }),
    before: [],
  },
  {
    name: 'ignore_transaction (a skattekonto row): the row read',
    op: makePendingOp('ignore_transaction', { skattekonto_transaction_id: '22222222-2222-4222-8222-222222222222' }),
    before: [],
  },
  {
    name: 'reverse_entry: the verifikat read',
    op: makePendingOp('reverse_entry', { entry_id: 'je-1' }),
    before: [],
  },
]

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('commitPendingOperation: a failed read keeps the proposal pending', () => {
  it.each(cases)('$name', async ({ op, before }) => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' } }) // CAS claim pending -> committing
    for (const row of before) enqueue(row)
    enqueue({ data: null, error: TIMEOUT }) // the read under test fails
    enqueue({ data: null }) // dispatcher: back to pending

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result).toMatchObject({ status: 'failed', code: 'TRANSIENT_ERROR', operation_status: 'pending' })
    // The only writes are the claim and its release: the proposal is not
    // rejected, and nothing else is written.
    const writes = calls.filter((c) => ['insert', 'upsert', 'delete', 'update'].includes(c.method) || c.table === 'rpc')
    expect(writes.every((c) => c.table === 'pending_operations')).toBe(true)
    const statuses = calls
      .filter((c) => c.table === 'pending_operations' && c.method === 'update')
      .map((c) => (c.args[0] as { status?: string }).status)
    expect(statuses).not.toContain('rejected')
    expect(statuses.at(-1)).toBe('pending')
    expect(postingPortCalls).not.toHaveBeenCalled()
  })
})
