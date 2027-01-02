/**
 * The bank payment operations (../payment-orders.ts): what the machine doors
 * answer, that a dry run writes nothing and asks no bank, and that signing
 * stays a person's act (the doors only hand out the Betalningar link).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
import { createTableMockSupabase, makeSwedishIban } from '@/tests/helpers'
import {
  registerPaymentInitiationProvider,
  resetPaymentInitiationProviders,
  type PaymentInitiationProvider,
} from '@/lib/payments/initiation/provider'
import { generateSkattekontoOcr } from '@/lib/skatteverket/skattekonto-ocr'
import type { OperationContext } from '@/lib/operations/types'
import { namesPay, proposalAsReadBy } from '@/lib/pending-operations/readable-proposal'

const mock = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))

import {
  paymentOrdersApprove,
  paymentOrdersAttest,
  paymentOrdersCancel,
  paymentOrdersGet,
  paymentOrdersList,
  paymentOrdersPrepare,
  paymentOrdersRequestApproval,
  paymentOrdersUnapprove,
  paymentsAvailability,
  paymentsSigningLink,
  paymentsUsage,
  paymentsVerification,
  paymentsVerificationStart,
  paymentsPageUrl,
  toOrderOut,
} from '../payment-orders'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const ORDER_A = 'a0000000-0000-4000-8000-00000000000a'
const ORDER_B = 'b0000000-0000-4000-8000-00000000000b'
const INVOICE_A = '10000000-0000-4000-8000-000000000001'
const ACCOUNT = 'ac000000-0000-4000-8000-000000000001'

const noBank = async (): Promise<never> => {
  throw new Error('the operation contacted the bank')
}
const provider = {
  id: 'open_payments',
  isAvailableFor: () => true,
  createPayment: noBank,
  getPaymentState: noBank,
  createSigningBasket: noBank,
  startSigning: noBank,
  pollSigning: noBank,
  cancelPayment: noBank,
  getBankCapabilities: noBank,
  getCompanyVerification: async () => ({ status: 'valid' as const, validUntil: '2027-10-03' }),
  startCompanyVerification: noBank,
} as unknown as PaymentInitiationProvider

function orderRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    supplier_invoice_id: INVOICE_A,
    batch_id: null,
    status: 'draft',
    amount: '737.50',
    currency: 'SEK',
    requested_execution_date: '2026-10-20',
    cash_account_id: ACCOUNT,
    payee_type: 'bankgiro',
    payee_bankgiro: '50501055',
    payee_plusgiro: null,
    payee_clearing: null,
    payee_account: null,
    payee_iban: null,
    payee_name: 'Derome Bygg AB',
    payee_source: 'supplier',
    payee_check: 'known',
    reference_type: 'ocr',
    reference: '4400112233',
    end_to_end_id: 'ACC0A',
    provider_status: null,
    provider_error_code: null,
    outcome_unknown_at: null,
    approved_at: null,
    submitted_at: null,
    signed_at: null,
    executed_at: null,
    cancelled_at: null,
    matched_at: null,
    created_at: '2026-10-10T09:00:00Z',
    updated_at: '2026-10-10T09:00:00Z',
    supplier_invoice: { supplier_invoice_number: 'CD3014794407', due_date: '2026-10-20', supplier: { name: 'Derome Bygg AB' } },
    ...overrides,
  }
}

const ACCOUNT_ROW = {
  id: ACCOUNT,
  name: 'Företagskonto',
  ledger_account: '1930',
  iban: 'SE3550000000054910000003',
  currency: 'SEK',
  enabled: true,
  bank_connection: { bank_name: 'SEB' },
}

const INVOICE_ROW = {
  id: INVOICE_A,
  supplier_id: 'sup-1',
  status: 'approved',
  approved_at: '2026-09-29T08:00:00Z',
  due_date: '2026-10-20',
  remaining_amount: 737.5,
  currency: 'SEK',
  is_credit_note: false,
  payment_reference: '4400112233',
  supplier_invoice_number: 'CD3014794407',
  payee_bankgiro: null,
  payee_plusgiro: null,
  payee_clearing: null,
  payee_account: null,
}

const SUPPLIER_ROW = { id: 'sup-1', name: 'Derome Bygg AB', bankgiro: '5050-1055', plusgiro: null, bank_account: null, clearing_number: null, account_number: null }

let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

// The fixtures' execution dates are fixed calendar days, and approval moves a
// date that is no longer a future banking day (bankDayFor). A fixed clock keeps
// them in the future; on the wall clock the approve test broke the day its
// fixture date became today.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-15T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

beforeEach(() => {
  resetPaymentInitiationProviders()
  registerPaymentInitiationProvider(provider)
  db = createTableMockSupabase({
    company_settings: { data: { org_number: '5566778899', is_sandbox: false } },
    cash_accounts: { data: ACCOUNT_ROW },
    supplier_invoices: { data: [INVOICE_ROW] },
    suppliers: { data: [SUPPLIER_ROW] },
    supplier_payment_batch_items: { data: [] },
    payment_orders: { data: [] },
    payment_order_events: { data: null },
    bankid_identities: { data: null },
  })
  mock.supabase = db.supabase
  ctx = {
    supabase: db.supabase as never,
    companyId: COMPANY,
    userId: 'user-1',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never,
  }
})

const run = <I, O>(op: { run: (c: OperationContext, i: I, o: { dryRun: boolean }) => Promise<O> }, input: I, dryRun = false) =>
  op.run(ctx, input, { dryRun })

describe('toOrderOut', () => {
  it('answers qualified ids, a payee label and the invoice behind the order; never a bare id', () => {
    const out = toOrderOut(orderRow(ORDER_A) as never)
    expect(out).toMatchObject({
      payment_order_id: ORDER_A,
      supplier_invoice_id: INVOICE_A,
      payment_order_batch_id: null,
      amount: 737.5,
      payee: { type: 'bankgiro', label: 'BG 5050-1055', name: 'Derome Bygg AB', source: 'supplier', check: 'known' },
      reference: { type: 'ocr', value: '4400112233' },
      outcome_unknown: false,
      supplier_invoice: { supplier_invoice_number: 'CD3014794407', due_date: '2026-10-20', supplier_name: 'Derome Bygg AB' },
    })
    expect(out).not.toHaveProperty('id')
    expect(out).not.toHaveProperty('idempotency_key')
  })

  it('labels every payee type and flags an unknown bank outcome', () => {
    expect(toOrderOut(orderRow(ORDER_A, { payee_type: 'plusgiro', payee_plusgiro: '1234567' }) as never).payee.label).toBe('PG 123456-7')
    expect(
      toOrderOut(orderRow(ORDER_A, { payee_type: 'bank_account', payee_clearing: '3300', payee_account: '1234567' }) as never).payee.label,
    ).toBe('3300 1234567')
    expect(toOrderOut(orderRow(ORDER_A, { payee_type: 'iban', payee_iban: 'SE3550000000054910000003' }) as never).payee.label).toBe(
      'SE3550000000054910000003',
    )
    expect(toOrderOut(orderRow(ORDER_A, { outcome_unknown_at: '2026-10-10T10:00:00Z', supplier_invoice: null }) as never)).toMatchObject({
      outcome_unknown: true,
      supplier_invoice: null,
    })
  })

  // crm#1777: an agent saw the same awaiting_signature + RCVD for a signed
  // payment as for one nobody signed. The Betalningar page tells them apart
  // from the signing; the machine doors now answer the same.
  it('bank_confirming: signed while the bank still answers RCVD, from the order\'s signing in either embed shape', () => {
    const waiting = { status: 'awaiting_signature', batch_id: 'batch-1', provider_status: 'RCVD' }
    expect(toOrderOut(orderRow(ORDER_A, { ...waiting, signing: { status: 'signed' } }) as never).bank_confirming).toBe(true)
    expect(toOrderOut(orderRow(ORDER_A, { ...waiting, signing: [{ status: 'awaiting_second_signer' }] }) as never).bank_confirming).toBe(true)
    // Nobody has signed: the BankID is still open, or Accounted has not seen it finish.
    expect(toOrderOut(orderRow(ORDER_A, { ...waiting, signing: { status: 'awaiting_signature' } }) as never).bank_confirming).toBe(false)
    // An unknown outcome is a person's to resolve, never "confirming".
    expect(
      toOrderOut(orderRow(ORDER_A, { ...waiting, outcome_unknown_at: '2026-10-10T10:00:00Z', signing: { status: 'signed' } }) as never).bank_confirming,
    ).toBe(false)
    // Unsigned at the bank, in a signing that failed.
    expect(toOrderOut(orderRow(ORDER_A, { ...waiting, status: 'submitted', signing: { status: 'failed' } }) as never).bank_confirming).toBe(false)
    // A draft is in no signing (prepare answers it without the embed).
    expect(toOrderOut(orderRow(ORDER_A) as never).bank_confirming).toBe(false)
  })
})

describe('payment-orders.list', () => {
  it('lists newest first with a next cursor when the page is full, filtered by company', async () => {
    db.setTable('payment_orders', { data: [orderRow(ORDER_A), orderRow(ORDER_B)] })
    const result = await run(paymentOrdersList, { status: 'all', limit: 1 })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.payment_orders).toHaveLength(1)
    expect(result.data.payment_orders[0].payment_order_id).toBe(ORDER_A)
    expect(result.data.next_cursor).toEqual(expect.any(String))
    expect(db.findCall('payment_orders', 'eq')).toEqual(['company_id', COMPANY])
  })

  it('open means not closed and not settled; one status is a plain filter', async () => {
    await run(paymentOrdersList, { status: 'open', limit: 50 })
    expect(db.findCall('payment_orders', 'not')).toEqual(['status', 'in', '(rejected,cancelled,failed)'])
    expect(db.findCall('payment_orders', 'is')).toEqual(['supplier_invoice_payment_id', null])
    db.reset()
    await run(paymentOrdersList, { status: 'approved', limit: 50, supplier_invoice_id: INVOICE_A })
    expect(db.findCalls('payment_orders', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['status', 'approved'],
      ['supplier_invoice_id', INVOICE_A],
    ])
  })

  it('reads each order\'s signing with it and answers bank_confirming (crm#1777)', async () => {
    db.setTable('payment_orders', {
      data: [
        orderRow(ORDER_A, { status: 'awaiting_signature', batch_id: 'batch-1', provider_status: 'RCVD', signing: { status: 'signed' } }),
        orderRow(ORDER_B, { status: 'awaiting_signature', batch_id: 'batch-2', provider_status: 'RCVD', signing: { status: 'awaiting_signature' } }),
      ],
    })
    const result = await run(paymentOrdersList, { status: 'open', limit: 50 })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(String(db.findCall('payment_orders', 'select')?.[0])).toContain('signing:payment_order_batches!fk_payment_orders_batch(status)')
    expect(result.data.payment_orders.map((o) => [o.payment_order_id, o.bank_confirming])).toEqual([
      [ORDER_A, true],
      [ORDER_B, false],
    ])
  })
})

describe('payment-orders.get', () => {
  it('answers the order, or PAYMENT_ORDER_NOT_FOUND', async () => {
    db.setTable('payment_orders', { data: orderRow(ORDER_A) })
    const found = await run(paymentOrdersGet, { payment_order_id: ORDER_A })
    expect(found.ok && !found.dryRun && found.data.payment_order_id).toBe(ORDER_A)
    db.setTable('payment_orders', { data: null })
    const missing = await run(paymentOrdersGet, { payment_order_id: ORDER_B })
    expect(missing).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' })
  })

  it('reads the order\'s signing with it and answers bank_confirming (crm#1777)', async () => {
    db.setTable('payment_orders', {
      data: orderRow(ORDER_A, { status: 'awaiting_signature', batch_id: 'batch-1', provider_status: 'RCVD', signing: [{ status: 'signed' }] }),
    })
    const found = await run(paymentOrdersGet, { payment_order_id: ORDER_A })
    if (!found.ok || found.dryRun) throw new Error('unexpected')
    expect(String(db.findCall('payment_orders', 'select')?.[0])).toContain('signing:payment_order_batches!fk_payment_orders_batch(status)')
    expect(found.data).toMatchObject({ status: 'awaiting_signature', provider_status: 'RCVD', bank_confirming: true })
  })

  it('says who cancelled the order and how its latest BankID ended unsigned, so CANC is not read as the bank\'s doing', async () => {
    db.setTable('payment_orders', { data: orderRow(ORDER_A, { status: 'cancelled', provider_status: 'CANC', cancelled_at: '2026-10-14T14:56:00Z' }) })
    // The order's own events, then its signing's: answered by which column the read filters on.
    db.setTable('payment_order_events', (chain) =>
      chain.some((c) => c.method === 'in' && c.args[0] === 'batch_id')
        ? { data: [{ payment_order_id: null, batch_id: 'batch-1', event_type: 'error', to_status: null, detail: { code: 'SIGNING_SESSION_EXPIRED', stage: 'signing' }, occurred_at: '2026-10-14T14:50:00Z' }] }
        : {
            data: [
              { payment_order_id: ORDER_A, batch_id: 'batch-1', event_type: 'submitted', to_status: 'submitted', detail: {}, occurred_at: '2026-10-14T14:47:00Z' },
              { payment_order_id: ORDER_A, batch_id: null, event_type: 'cancelled', to_status: 'cancelled', detail: {}, occurred_at: '2026-10-14T14:56:00Z' },
            ],
          },
    )
    const found = await run(paymentOrdersGet, { payment_order_id: ORDER_A })
    if (!found.ok || found.dryRun) throw new Error('unexpected')
    expect(found.data).toMatchObject({
      status: 'cancelled',
      provider_status: 'CANC',
      cancelled_by: 'person',
      last_signing_failure: { code: 'SIGNING_SESSION_EXPIRED', at: '2026-10-14T14:50:00Z' },
    })
  })

  it('answers the order without its history when the history cannot be read', async () => {
    db.setTable('payment_orders', { data: orderRow(ORDER_A, { status: 'cancelled' }) })
    db.setTable('payment_order_events', { data: null, error: { message: 'boom' } })
    const found = await run(paymentOrdersGet, { payment_order_id: ORDER_A })
    if (!found.ok || found.dryRun) throw new Error('unexpected')
    expect(found.data).toMatchObject({ status: 'cancelled', cancelled_by: null, last_signing_failure: null })
  })
})

describe('payment-orders.prepare', () => {
  const input = { supplier_invoice_ids: [INVOICE_A], cash_account_id: ACCOUNT }

  it('dry run: answers the lines with payee labels and writes nothing, calls no RPC', async () => {
    const result = await run(paymentOrdersPrepare, input, true)
    if (!result.ok || !result.dryRun) throw new Error('expected a preview')
    expect(result.preview).toMatchObject({
      cash_account_id: ACCOUNT,
      debtor: { bic: 'ESSESESS' },
      total_amount: 737.5,
      currency: 'SEK',
      skipped: [],
    })
    const lines = result.preview.lines as Array<Record<string, unknown>>
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      supplier_invoice_id: INVOICE_A,
      amount: 737.5,
      payee: { type: 'bankgiro', label: 'BG 5050-1055', source: 'supplier' },
      reference: { type: 'ocr', value: '4400112233' },
    })
    expect(lines[0]).not.toHaveProperty('payee_bankgiro')
    expect(db.findCall('rpc:create_payment_orders', 'rpc')).toBeUndefined()
    expect(db.calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
  })

  it('creates drafts through create_payment_orders and answers them with the Betalningar link', async () => {
    db.setTable('rpc:create_payment_orders', { data: { ok: true, orders: [orderRow(ORDER_A, { supplier_invoice: undefined })] } })
    const result = await run(paymentOrdersPrepare, input)
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.created).toBe(true)
    expect(result.data.payment_orders[0]).toMatchObject({ payment_order_id: ORDER_A, status: 'draft', supplier_invoice: null })
    expect(result.data.next.sign_in_app).toBe(paymentsPageUrl([ORDER_A]))
    expect(result.data.next.sign_in_app).toContain(`/payments?orders=${ORDER_A}`)
    const [args] = db.findCall('rpc:create_payment_orders', 'rpc') as [{ p_orders: unknown[] }]
    expect(args.p_orders).toHaveLength(1)
  })

  it('refuses when no provider serves the company, before any read', async () => {
    resetPaymentInitiationProviders()
    const result = await run(paymentOrdersPrepare, input)
    expect(result).toMatchObject({ ok: false, code: 'PAYMENTS_UNAVAILABLE' })
    expect(db.findCall('rpc:create_payment_orders', 'rpc')).toBeUndefined()
  })
})

describe('payment-orders.prepare with skattekonto', () => {
  const TAX_ROW = orderRow(ORDER_A, {
    supplier_invoice_id: null,
    supplier_invoice: undefined,
    amount: 77404,
    payee_name: 'Skatteverket',
    payee_source: 'skatteverket',
    reference: '1655446688087',
    requested_execution_date: '2026-11-11',
  })

  beforeEach(() => {
    db.setTable('companies', { data: { org_number: '554466-8808', entity_type: 'aktiebolag' } })
    db.setTable('skattekonto_transactions', { data: [] })
    db.setTable('agi_declarations', { data: { status: 'submitted', total_tax: 18000, total_avgifter: 12568, tax_paid_at: null } })
    db.setTable('deadlines', { data: [] })
    db.setTable('rpc:create_skattekonto_payment_order', { data: { ok: true, order: TAX_ROW } })
  })

  it('refuses supplier invoices and skattekonto together, or neither, and a declaration without its period', () => {
    const parse = (input: unknown) => paymentOrdersPrepare.input.safeParse(input).success
    expect(parse({ cash_account_id: ACCOUNT })).toBe(false)
    expect(parse({ cash_account_id: ACCOUNT, supplier_invoice_ids: [INVOICE_A], skattekonto: {} })).toBe(false)
    expect(parse({ cash_account_id: ACCOUNT, skattekonto: { source: 'agi', year: 2026 } })).toBe(false)
    expect(parse({ cash_account_id: ACCOUNT, skattekonto: { amount: 0 } })).toBe(false)
    expect(parse({ cash_account_id: ACCOUNT, skattekonto: {} })).toBe(true)
    expect(parse({ cash_account_id: ACCOUNT, skattekonto: { source: 'agi', year: 2026, month: 10 } })).toBe(true)
  })

  it('dry run: answers the payment to Skatteverket from the AGI and writes nothing', async () => {
    const result = await run(paymentOrdersPrepare, { cash_account_id: ACCOUNT, skattekonto: { source: 'agi', year: 2026, month: 10 } }, true)
    if (!result.ok || !result.dryRun) throw new Error('expected a preview')
    expect(result.preview).toMatchObject({
      amount: 30568,
      payee: { type: 'bankgiro', label: 'BG 5050-1055', name: 'Skatteverket' },
      source: { kind: 'agi', tax_period: '2026-10', declared: 30568 },
    })
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()
    expect(db.calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
  })

  it('creates the draft and answers it with what it pays and the Betalningar link', async () => {
    const result = await run(paymentOrdersPrepare, {
      cash_account_id: ACCOUNT,
      skattekonto: { source: 'agi', year: 2026, month: 10, amount: 77404 },
    })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.created).toBe(true)
    expect(result.data.payment_orders).toEqual([
      expect.objectContaining({
        payment_order_id: ORDER_A,
        supplier_invoice_id: null,
        amount: 77404,
        payee: expect.objectContaining({ label: 'BG 5050-1055', name: 'Skatteverket', source: 'skatteverket' }),
        reference: { type: 'ocr', value: '1655446688087' },
      }),
    ])
    expect(result.data.skattekonto).toMatchObject({
      source: { kind: 'agi', tax_period: '2026-10', declared: 30568, filed: true },
      replaced_draft_ids: [],
    })
    expect(result.data.next.sign_in_app).toBe(paymentsPageUrl([ORDER_A]))
    const [args] = db.findCall('rpc:create_skattekonto_payment_order', 'rpc') as [Record<string, unknown>]
    expect(args).toMatchObject({ p_amount: 77404, p_cash_account_id: ACCOUNT })
    expect(db.findCall('rpc:create_payment_orders', 'rpc')).toBeUndefined()
  })

  it('answers what a bank row says is paid already beside the draft it creates', async () => {
    db.setTable('transactions', {
      data: [{
        id: 'tx-1', date: '2026-11-06', value_date: '2026-11-06', amount: -30568, currency: 'SEK', cash_account_id: ACCOUNT, description: null, original_description: null,
        reference: generateSkattekontoOcr('5566778899', 'aktiebolag'), counterparty_iban: null, journal_entry_id: null, potential_journal_entry_id: null, is_ignored: false, transaction_voucher_links: [],
      }],
    })
    const result = await run(paymentOrdersPrepare, { cash_account_id: ACCOUNT, skattekonto: { source: 'agi', year: 2026, month: 10 } })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.skattekonto).toMatchObject({ looks_paid: [{ amount: 30568, signs: [{ code: 'same_ocr_bank_row', date: '2026-11-06' }] }] })
    expect(paymentOrdersPrepare.output.safeParse(result.data).success).toBe(true)
  })

  it('takes skattekonto.source due_date with a real day, and answers what the payment consists of (crm#1260)', async () => {
    const parse = (input: unknown) => paymentOrdersPrepare.input.safeParse(input).success
    expect(parse({ cash_account_id: ACCOUNT, skattekonto: { source: 'due_date', due_date: '2026-11-12' } })).toBe(true)
    expect(parse({ cash_account_id: ACCOUNT, skattekonto: { source: 'due_date', due_date: '2026-11-31' } })).toBe(false)
    expect(parse({ cash_account_id: ACCOUNT, skattekonto: { source: 'due_date' } })).toBe(false)
    expect(paymentOrdersPrepare.mcp?.stage?.title?.({ skattekonto: { source: 'due_date', due_date: '2026-11-12' } })?.text).toBe(
      'Förbered bankbetalning till Skatteverket: allt som förfaller 2026-11-12',
    )

    // The company reports no moms here: the October AGI is all that is due on the 12th.
    const result = await run(paymentOrdersPrepare, {
      cash_account_id: ACCOUNT,
      skattekonto: { source: 'due_date', due_date: '2026-11-12' },
    })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.skattekonto).toMatchObject({
      source: { kind: 'agi', tax_period: '2026-10', declared: 30568 },
      combined: { due_date: '2026-11-12', total: 30568, components: [{ source: 'agi', period: '2026-10', amount: 30568 }], excluded: [] },
    })
    expect(paymentOrdersPrepare.output.safeParse(result.data).success).toBe(true)
  })

  it('answers the refusal of a declaration that asks for nothing', async () => {
    db.setTable('agi_declarations', { data: { status: 'submitted', total_tax: 18000, total_avgifter: 12568, tax_paid_at: '2026-11-12T00:00:00Z' } })
    const result = await run(paymentOrdersPrepare, { cash_account_id: ACCOUNT, skattekonto: { source: 'agi', year: 2026, month: 10 } })
    expect(result).toMatchObject({ ok: false, code: 'SKATTEKONTO_PAYMENT_NOTHING_DUE', details: { reason: 'already_paid' } })
  })
})

describe('a payment to an employee, as a key reads it', () => {
  const KEY = ['suppliers:read', 'suppliers:write', 'payroll:write']
  const READERS = [[...KEY, 'payroll:read'], null, undefined]
  const SALARY = {
    payee_source: 'employee',
    payee_check: 'unchecked',
    payee_type: 'bank_account',
    payee_bankgiro: null,
    payee_clearing: '8327',
    payee_account: '1234567890',
    payee_name: 'Anna Andersson',
    supplier_invoice_id: null,
    supplier_invoice: null,
    amount: '24500.00',
    reference_type: 'message',
    reference: 'Lön oktober',
    debtor_snapshot: { name: 'Företagskonto', bank_name: 'SEB', iban: 'SE4550000000058398257466', bic: 'ESSESESS', bban: null, currency: 'SEK' },
  }
  const TOLD = { payment_order_id: ORDER_B, payee: { type: 'bank_account', name: 'Anställd', label: '****', source: 'employee' }, amount: 24500, requested_execution_date: '2026-10-20', reference: { value: 'Lön oktober' } }
  const PAID = /Anna|7890/
  const asKey = (keyScopes: readonly string[] | null | undefined) => {
    ctx = { ...ctx, keyScopes: keyScopes as never }
  }

  it('lists and gets it without who is paid, and to which account, for a key without payroll:read', async () => {
    asKey(KEY)
    db.setTable('payment_orders', { data: [orderRow(ORDER_A), orderRow(ORDER_B, SALARY)] })
    const listed = await run(paymentOrdersList, { status: 'open', limit: 50 })
    if (!listed.ok || listed.dryRun) throw new Error('unexpected')
    expect(listed.data.payment_orders).toMatchObject([{ payee: { name: 'Derome Bygg AB', label: 'BG 5050-1055' } }, TOLD])
    db.setTable('payment_orders', { data: orderRow(ORDER_B, SALARY) })
    const got = await run(paymentOrdersGet, { payment_order_id: ORDER_B })
    if (!got.ok || got.dryRun) throw new Error('unexpected')
    expect(got.data).toMatchObject(TOLD)
    expect(JSON.stringify([listed, got])).not.toMatch(PAID)
  })

  it('names them, with the account masked, to a key with payroll:read and to a person in the app', async () => {
    for (const reader of READERS) {
      asKey(reader)
      db.setTable('payment_orders', { data: orderRow(ORDER_B, SALARY) })
      const got = await run(paymentOrdersGet, { payment_order_id: ORDER_B })
      expect(got.ok && !got.dryRun && got.data.payee).toMatchObject({ name: 'Anna Andersson', label: '8327-****7890' })
    }
  })

  it('refuses an approval without naming them to that key, and says all it said to the others', async () => {
    const refusals = async () => {
      db.setTable('payment_orders', { data: [orderRow(ORDER_A, { payee_check: 'new', debtor_snapshot: SALARY.debtor_snapshot }), orderRow(ORDER_B, SALARY)] })
      return [
        await run(paymentOrdersAttest, { payment_order_ids: [ORDER_A, ORDER_B] }, true),
        await run(paymentOrdersRequestApproval, { payment_order_ids: [ORDER_A, ORDER_B] }, true),
      ]
    }
    const accounts = (payee_name: string, payee_account: string) => [
      { payee_account: 'BG 5050-1055', payee_name: 'Derome Bygg AB', payee_source: 'supplier', payment_order_ids: [ORDER_A] },
      { payee_account, payee_name, payee_source: 'employee', payment_order_ids: [ORDER_B] },
    ]
    asKey(KEY)
    const held = await refusals()
    expect(held.map((refusal) => !refusal.ok && [refusal.code, refusal.details?.accounts])).toEqual([
      ['PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED', accounts('Anställd', '****')],
      ['PAYMENT_ORDERS_ONE_ACCOUNT_PER_APPROVAL', accounts('Anställd', '****')],
    ])
    expect(JSON.stringify(held)).not.toMatch(PAID)
    for (const reader of READERS) {
      asKey(reader)
      for (const refusal of await refusals()) expect(!refusal.ok && refusal.details?.accounts).toEqual(accounts('Anna Andersson', '8327-****7890'))
    }
  })

  // A proposal is stored whole, for the person who approves it, and cut where it is read
  // (lib/pending-operations/readable-proposal.ts): that goes by what these two previews hold.
  it('is named in the preview a proposal stores, where whoever reads it can tell that it is an employee', async () => {
    asKey(KEY)
    db.setTable('payment_orders', { data: [orderRow(ORDER_B, { ...SALARY, payee_check: 'known' })] })
    const agents = await run(paymentOrdersAttest, { payment_order_ids: [ORDER_B] }, true)
    db.setTable('payment_orders', { data: [orderRow(ORDER_B, SALARY)] })
    const persons = await run(paymentOrdersRequestApproval, { payment_order_ids: [ORDER_B] }, true)
    for (const [op, staged] of [[paymentOrdersAttest, agents], [paymentOrdersRequestApproval, persons]] as const) {
      if (!staged.ok || !staged.dryRun) throw new Error('expected a preview')
      const preview = staged.preview as { payment_orders: unknown }
      expect(JSON.stringify(preview)).toContain('Anna Andersson')
      const row = { operation_type: op.mcp!.stage!.pendingType, title: 'x', preview_data: preview }
      expect(JSON.stringify(proposalAsReadBy(KEY, row))).not.toMatch(PAID)
      // A listing reads the payments alone, by this name.
      expect(namesPay({ operation_type: row.operation_type, payment_orders: preview.payment_orders })).toBe(true)
      expect(proposalAsReadBy([...KEY, 'payroll:read'], row)).toEqual(row)
    }
  })
})

describe('payment-orders.approve / unapprove', () => {
  it('dry run previews the orders and who needs a payee confirmation, without writing', async () => {
    db.setTable('payment_orders', { data: [orderRow(ORDER_A, { payee_check: 'new' })] })
    const result = await run(paymentOrdersApprove, { payment_order_ids: [ORDER_A, ORDER_B] }, true)
    if (!result.ok || !result.dryRun) throw new Error('expected a preview')
    expect(result.preview).toMatchObject({ missing: [ORDER_B], needs_payee_confirmation: [INVOICE_A] })
    expect(db.calls.filter((c) => c.method === 'update')).toEqual([])
  })

  it('approve answers the approved ids and the signing link', async () => {
    db.setTable('payment_orders', { data: [orderRow(ORDER_A)] })
    const result = await run(paymentOrdersApprove, { payment_order_ids: [ORDER_A] })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.approved_payment_order_ids).toEqual([ORDER_A])
    expect(result.data.sign_in_app).toContain('/payments?orders=')
    expect(db.findCall('payment_orders', 'update')).toEqual([expect.objectContaining({ status: 'approved' })])
  })

  it('unapprove answers what went back to draft', async () => {
    db.setTable('payment_orders', { data: [{ id: ORDER_A }] })
    const result = await run(paymentOrdersUnapprove, { payment_order_ids: [ORDER_A] })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.unapproved_payment_order_ids).toEqual([ORDER_A])
    expect(db.findCall('payment_orders', 'update')).toEqual([expect.objectContaining({ status: 'draft' })])
  })
})

/** ORDER_A as orderRow states it, pinned as the approver of a staged approval saw it. */
const PIN_A = { payment_order_id: ORDER_A, amount: 737.5, currency: 'SEK', cash_account_id: ACCOUNT, requested_execution_date: '2026-10-20', execution_date: '2026-10-20' }

describe('payment-orders.attest (an agent\'s approval, MCP only)', () => {
  it('is staged over MCP only, as approve_payment_orders, at high risk', () => {
    expect(paymentOrdersAttest.http).toBeUndefined()
    expect(paymentOrdersAttest.mcp?.name).toBe('gnubok_approve_payment_orders')
    expect(paymentOrdersAttest.mcp?.stage?.pendingType).toBe('approve_payment_orders')
    expect(paymentOrdersAttest.risk).toBe('high')
    // The agent's door never confirms an account.
    expect(Object.keys((paymentOrdersAttest.input as unknown as { shape: Record<string, unknown> }).shape).sort()).toEqual([
      'approval_note',
      'expected_orders',
      'payment_order_ids',
    ])
  })

  it('dry run previews each payment, its payee and the total, and writes nothing', async () => {
    db.setTable('payment_orders', {
      data: [orderRow(ORDER_A), orderRow(ORDER_B, { supplier_invoice_id: null, payee_source: 'skatteverket', payee_check: 'known', payee_name: 'Skatteverket', amount: '1200.25', supplier_invoice: null })],
    })
    const result = await run(paymentOrdersAttest, { payment_order_ids: [ORDER_A, ORDER_B], approval_note: 'Anna Berg i vår app' }, true)
    if (!result.ok || !result.dryRun) throw new Error('expected a preview')
    expect(result.preview).toMatchObject({
      order_count: 2,
      total_amount: 1937.75,
      currency: 'SEK',
      approval_note: 'Anna Berg i vår app',
      payment_orders: [
        { payment_order_id: ORDER_A, invoice_number: 'CD3014794407', payee: { name: 'Derome Bygg AB', label: 'BG 5050-1055', check: 'known' }, amount: 737.5 },
        { payment_order_id: ORDER_B, invoice_number: null, payee: { name: 'Skatteverket', source: 'skatteverket', check: 'known' }, amount: 1200.25 },
      ],
    })
    expect(db.calls.filter((c) => c.method === 'update' || c.method === 'insert')).toEqual([])
  })

  it('pins each payment as the approver saw it, in params that are themselves a valid input', async () => {
    db.setTable('payment_orders', { data: [orderRow(ORDER_A)] })
    const input = { payment_order_ids: [ORDER_A], approval_note: 'Anna Berg i vår app' }
    const result = await run(paymentOrdersAttest, input, true)
    if (!result.ok || !result.dryRun) throw new Error('expected a preview')
    const pinned = paymentOrdersAttest.mcp!.stage!.pinParams!(input, result.preview as Record<string, unknown>)
    expect(pinned).toEqual({ ...input, expected_orders: [PIN_A] })
    expect(paymentOrdersAttest.input.safeParse(pinned).success).toBe(true)
  })

  it('refuses on staging any payment whose account no person has confirmed, naming each and where a person approves it', async () => {
    for (const unchecked of [
      { payee_check: 'new' },
      { payee_check: 'changed', payee_source: 'invoice' },
      { payee_check: 'unchecked', payee_source: 'employee', supplier_invoice_id: null },
    ]) {
      db.setTable('payment_orders', { data: [orderRow(ORDER_A), orderRow(ORDER_B, unchecked)] })
      const result = await run(paymentOrdersAttest, { payment_order_ids: [ORDER_A, ORDER_B] }, true)
      expect(result).toMatchObject({
        ok: false,
        code: 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED',
        details: { orders: [{ payment_order_id: ORDER_B, payee_check: unchecked.payee_check }] },
      })
      if (result.ok) throw new Error('unexpected')
      expect(result.details?.approve_in_app).toContain(`/payments?orders=${ORDER_B}`)
      expect(result.messageSv).toContain('Betalningar')
      expect(result.messageEn).toContain('accounts paid before')
      // The next step: the proposal only a person approves, for exactly these payments.
      expect(result.remediation).toMatchObject({ tool: 'gnubok_request_payment_approval', args: { payment_order_ids: [ORDER_B] } })
    }
    expect(db.calls.filter((c) => c.method === 'update' || c.method === 'insert')).toEqual([])
  })

  it('hands the person\'s proposal at most as many payments as one holds, and says to stage the rest in further proposals', async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `d0000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    db.setTable('payment_orders', { data: ids.map((id) => orderRow(id, { payee_check: 'new' })) })
    const result = await run(paymentOrdersAttest, { payment_order_ids: ids }, true)
    if (result.ok) throw new Error('expected a refusal')
    expect(result.details?.orders).toHaveLength(25)
    expect(result.remediation?.args).toEqual({ payment_order_ids: ids.slice(0, 20) })
    expect(result.remediation?.description).toContain('once per account')
    expect(result.remediation?.description).toContain('further proposals')
  })

  it('groups the refused payments by account and hands the person\'s proposal the first account\'s, one approval per account', async () => {
    const employee = { payee_check: 'unchecked', payee_source: 'employee', payee_type: 'bank_account', payee_bankgiro: null, payee_clearing: '8327', payee_account: '1234567890', payee_name: 'Anställd Ett', supplier_invoice_id: null, supplier_invoice: null }
    const ORDER_C = 'c0000000-0000-4000-8000-00000000000c'
    db.setTable('payment_orders', { data: [orderRow(ORDER_A, { payee_check: 'new' }), orderRow(ORDER_B, employee), orderRow(ORDER_C, { payee_check: 'new' })] })
    const result = await run(paymentOrdersAttest, { payment_order_ids: [ORDER_A, ORDER_B, ORDER_C] }, true)
    if (result.ok) throw new Error('expected a refusal')
    expect(result.details?.accounts).toEqual([
      { payee_account: 'BG 5050-1055', payee_name: 'Derome Bygg AB', payee_source: 'supplier', payment_order_ids: [ORDER_A, ORDER_C] },
      // Agents read the refusal: an employee's account stays masked in it.
      { payee_account: '8327-****7890', payee_name: 'Anställd Ett', payee_source: 'employee', payment_order_ids: [ORDER_B] },
    ])
    expect(JSON.stringify(result)).not.toContain('1234567890')
    expect(result.remediation).toMatchObject({ tool: 'gnubok_request_payment_approval', args: { payment_order_ids: [ORDER_A, ORDER_C] } })
  })

  it('refuses on staging an order that is gone or no longer a draft', async () => {
    db.setTable('payment_orders', { data: [orderRow(ORDER_A)] })
    expect(await run(paymentOrdersAttest, { payment_order_ids: [ORDER_A, ORDER_B] }, true)).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDER_NOT_FOUND',
      details: { missing: [ORDER_B] },
    })
    db.setTable('payment_orders', { data: [orderRow(ORDER_A, { status: 'approved' })] })
    expect(await run(paymentOrdersAttest, { payment_order_ids: [ORDER_A] }, true)).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_WRONG_STATUS',
      details: { orders: [{ id: ORDER_A, status: 'approved' }] },
    })
  })

  it('the approval approves as the connection\'s person, keeps the note and the proposal in the history, and confirms no account', async () => {
    db.setTable('payment_orders', [{ data: [orderRow(ORDER_A)] }, { data: [{ id: ORDER_A }] }])
    const result = await paymentOrdersAttest.run(
      { ...ctx, pendingOperationId: 'pending-1' },
      { payment_order_ids: [ORDER_A], approval_note: 'Anna Berg i vår app', expected_orders: [PIN_A] },
      { dryRun: false },
    )
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data).toEqual({ approved_payment_order_ids: [ORDER_A], sign_in_app: paymentsPageUrl([ORDER_A]) })
    expect(db.findCall('payment_orders', 'update')).toEqual([expect.objectContaining({ status: 'approved', approved_by: 'user-1' })])
    const [events] = db.findCall('payment_order_events', 'insert') as [Array<Record<string, unknown>>]
    expect(events[0]).toMatchObject({ event_type: 'approved', detail: { approval_note: 'Anna Berg i vår app', pending_operation_id: 'pending-1' } })
    expect(events[0].detail).not.toHaveProperty('confirmed_payee')
  })

  it('the approval refuses a payment that changed after staging, such as a skattekonto payment another due amount joined, and writes nothing', async () => {
    const skattekonto = { supplier_invoice_id: null, payee_source: 'skatteverket', payee_name: 'Skatteverket', purpose: 'skattekonto', supplier_invoice: null }
    for (const change of [
      { ...skattekonto, amount: '52000.00' },
      { currency: 'EUR' },
      { cash_account_id: 'ac000000-0000-4000-8000-000000000002' },
      { requested_execution_date: '2026-10-21' },
    ]) {
      db.setTable('payment_orders', { data: [orderRow(ORDER_A, change)] })
      const result = await run(paymentOrdersAttest, { payment_order_ids: [ORDER_A], expected_orders: [PIN_A] })
      expect(result).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_CHANGED_SINCE_STAGED', details: { orders: [{ id: ORDER_A }] } })
    }
    expect(db.findCalls('payment_orders', 'update')).toEqual([])
    expect(db.findCalls('payment_order_events', 'insert')).toEqual([])
  })

  it('the approval refuses an order whose account changed to one nobody confirmed after staging, with the agent\'s sentence', async () => {
    db.setTable('payment_orders', { data: [orderRow(ORDER_A, { payee_check: 'changed' })] })
    const result = await run(paymentOrdersAttest, { payment_order_ids: [ORDER_A] })
    expect(result).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_PAYEE_CONFIRMATION_REQUIRED',
      details: {
        orders: [{ payment_order_id: ORDER_A, supplier_invoice_id: INVOICE_A, payee_check: 'changed' }],
        accounts: [{ payee_account: 'BG 5050-1055', payment_order_ids: [ORDER_A] }],
      },
      remediation: { tool: 'gnubok_request_payment_approval', args: { payment_order_ids: [ORDER_A] } },
    })
    expect(db.findCalls('payment_orders', 'update')).toEqual([])
  })
})

describe('payment-orders.request-approval (a person\'s approval of payments to an account nobody confirmed)', () => {
  const SNAPSHOT = { name: 'Företagskonto', bank_name: 'SEB', iban: 'SE4550000000058398257466', bic: 'ESSESESS', bban: null, currency: 'SEK' }
  const NEW_A = { payee_check: 'new', debtor_snapshot: SNAPSHOT }
  // An employee's first salary: no invoice, an account no salary went to yet.
  const SALARY_B = {
    payee_check: 'unchecked',
    payee_source: 'employee',
    payee_type: 'bank_account',
    payee_bankgiro: null,
    payee_clearing: '8327',
    payee_account: '1234567890',
    payee_name: 'Anställd Ett',
    supplier_invoice_id: null,
    supplier_invoice: null,
    amount: '24500.00',
    debtor_snapshot: SNAPSHOT,
  }
  // A second invoice paid to ORDER_A's new account: one approval confirms one account, its payments may share it.
  const INVOICE_B = '10000000-0000-4000-8000-000000000002'
  const SAME_ACCOUNT_B = {
    payee_check: 'new',
    debtor_snapshot: SNAPSHOT,
    supplier_invoice_id: INVOICE_B,
    supplier_invoice: { supplier_invoice_number: 'CD3014794408', due_date: '2026-10-20', supplier: { name: 'Derome Bygg AB' } },
    amount: '1200.00',
  }
  const PERSON_PIN_A = { ...PIN_A, supplier_invoice_id: INVOICE_A, payee_name: 'Derome Bygg AB', payee_account: 'BG 5050-1055' }
  const PERSON_PIN_B = {
    payment_order_id: ORDER_B,
    amount: 1200,
    currency: 'SEK',
    cash_account_id: ACCOUNT,
    requested_execution_date: '2026-10-20',
    execution_date: '2026-10-20',
    supplier_invoice_id: INVOICE_B,
    payee_name: 'Derome Bygg AB',
    payee_account: 'BG 5050-1055',
  }
  const PERSON_PIN_SALARY_B = {
    payment_order_id: ORDER_B,
    amount: 24500,
    currency: 'SEK',
    cash_account_id: ACCOUNT,
    requested_execution_date: '2026-10-20',
    execution_date: '2026-10-20',
    supplier_invoice_id: null,
    payee_name: 'Anställd Ett',
    payee_account: '8327-****7890',
  }

  const stagedPreview = async (rows: Array<Record<string, unknown>>) => {
    db.setTable('payment_orders', { data: rows })
    const result = await run(paymentOrdersRequestApproval, { payment_order_ids: rows.map((row) => row.id as string) }, true)
    if (!result.ok || !result.dryRun) throw new Error(`expected a preview: ${JSON.stringify(result)}`)
    return result.preview as Record<string, unknown>
  }

  it('is staged over MCP only, as approve_payment_orders_new_payee, at high risk, with at most 20 payments', () => {
    expect(paymentOrdersRequestApproval.http).toBeUndefined()
    expect(paymentOrdersRequestApproval.mcp?.name).toBe('gnubok_request_payment_approval')
    expect(paymentOrdersRequestApproval.mcp?.stage?.pendingType).toBe('approve_payment_orders_new_payee')
    expect(paymentOrdersRequestApproval.scope).toBe('suppliers:write')
    expect(paymentOrdersRequestApproval.risk).toBe('high')
    expect(Object.keys((paymentOrdersRequestApproval.input as unknown as { shape: Record<string, unknown> }).shape).sort()).toEqual([
      'expected_orders',
      'payment_order_ids',
    ])
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `d0000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    expect(paymentOrdersRequestApproval.input.safeParse({ payment_order_ids: ids(20) }).success).toBe(true)
    expect(paymentOrdersRequestApproval.input.safeParse({ payment_order_ids: ids(21) }).success).toBe(false)
    expect(paymentOrdersRequestApproval.input.safeParse({ payment_order_ids: [] }).success).toBe(false)
  })

  it('dry run shows each payment to the one account with why a person approves it, its day and paying account, and writes nothing', async () => {
    const preview = await stagedPreview([orderRow(ORDER_A, NEW_A), orderRow(ORDER_B, SAME_ACCOUNT_B)])
    expect(preview).toEqual({
      payment_orders: [
        {
          payment_order_id: ORDER_A,
          supplier_invoice_id: INVOICE_A,
          invoice_number: 'CD3014794407',
          payee_name: 'Derome Bygg AB',
          payee_account: 'BG 5050-1055',
          reason: 'new_account',
          amount: 737.5,
          currency: 'SEK',
          requested_execution_date: '2026-10-20',
          execution_date: '2026-10-20',
          cash_account_id: ACCOUNT,
          paying_account: { name: 'Företagskonto', bank_name: 'SEB', iban: 'SE45 **** 7466' },
        },
        expect.objectContaining({ payment_order_id: ORDER_B, supplier_invoice_id: INVOICE_B, invoice_number: 'CD3014794408', payee_account: 'BG 5050-1055', amount: 1200 }),
      ],
      order_count: 2,
      total_amount: 1937.5,
      currency: 'SEK',
    })
    expect(db.calls.filter((c) => c.method === 'update' || c.method === 'insert')).toEqual([])
  })

  it('keeps an employee\'s account masked in the preview agents read', async () => {
    const preview = await stagedPreview([orderRow(ORDER_B, SALARY_B)])
    expect(preview.payment_orders).toEqual([
      expect.objectContaining({ payment_order_id: ORDER_B, supplier_invoice_id: null, payee_name: 'Anställd Ett', payee_account: '8327-****7890', reason: 'first_salary' }),
    ])
    expect(JSON.stringify(preview)).not.toContain('1234567890')
  })

  it('names a changed account as the reason, and totals nothing across currencies', async () => {
    const iban = { payee_type: 'iban', payee_bankgiro: null, payee_iban: 'DE89370400440532013000' }
    const preview = await stagedPreview([
      orderRow(ORDER_A, { ...iban, payee_check: 'changed', payee_source: 'invoice' }),
      orderRow(ORDER_B, { ...iban, payee_check: 'new', currency: 'EUR' }),
    ])
    expect(preview.payment_orders).toMatchObject([
      { reason: 'changed_account', payee_account: 'IBAN DE89 3704 0044 0532 0130 00' },
      { reason: 'new_account', payee_account: 'IBAN DE89 3704 0044 0532 0130 00', currency: 'EUR' },
    ])
    expect(preview).toMatchObject({ total_amount: null, currency: null })
  })

  it('refuses on staging payments to more than one account, grouping them so each account gets a proposal of its own', async () => {
    const ORDER_C = 'c0000000-0000-4000-8000-00000000000c'
    db.setTable('payment_orders', { data: [orderRow(ORDER_A, NEW_A), orderRow(ORDER_B, SALARY_B), orderRow(ORDER_C, { ...SAME_ACCOUNT_B, supplier_invoice_id: null, supplier_invoice: null })] })
    const result = await run(paymentOrdersRequestApproval, { payment_order_ids: [ORDER_A, ORDER_B, ORDER_C] }, true)
    expect(result).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_ONE_ACCOUNT_PER_APPROVAL',
      details: {
        accounts: [
          { payee_account: 'BG 5050-1055', payee_name: 'Derome Bygg AB', payee_source: 'supplier', payment_order_ids: [ORDER_A, ORDER_C] },
          { payee_account: '8327-****7890', payee_name: 'Anställd Ett', payee_source: 'employee', payment_order_ids: [ORDER_B] },
        ],
      },
      remediation: { tool: 'gnubok_request_payment_approval', args: { payment_order_ids: [ORDER_A, ORDER_C] } },
    })
    // Agents read the refusal: an employee's account stays masked in it.
    expect(JSON.stringify(result)).not.toContain('1234567890')
    expect(db.calls.filter((c) => c.method === 'update' || c.method === 'insert')).toEqual([])
  })

  it('refuses on staging a payment an agent may approve itself, pointing at gnubok_approve_payment_orders', async () => {
    db.setTable('payment_orders', { data: [orderRow(ORDER_A, NEW_A), orderRow(ORDER_B)] })
    const result = await run(paymentOrdersRequestApproval, { payment_order_ids: [ORDER_A, ORDER_B] }, true)
    expect(result).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_NO_PERSON_NEEDED',
      details: { orders: [{ payment_order_id: ORDER_B, supplier_invoice_id: INVOICE_A }] },
      remediation: { tool: 'gnubok_approve_payment_orders', args: { payment_order_ids: [ORDER_B] } },
    })
    expect(db.calls.filter((c) => c.method === 'update' || c.method === 'insert')).toEqual([])
  })

  it('refuses on staging an order that is gone or no longer a draft', async () => {
    db.setTable('payment_orders', { data: [orderRow(ORDER_A, NEW_A)] })
    expect(await run(paymentOrdersRequestApproval, { payment_order_ids: [ORDER_A, ORDER_B] }, true)).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDER_NOT_FOUND',
      details: { missing: [ORDER_B] },
    })
    db.setTable('payment_orders', { data: [orderRow(ORDER_A, { ...NEW_A, status: 'approved' })] })
    expect(await run(paymentOrdersRequestApproval, { payment_order_ids: [ORDER_A] }, true)).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_WRONG_STATUS',
      details: { orders: [{ id: ORDER_A, status: 'approved' }] },
    })
  })

  it('pins each payment as the person saw it, the invoice, payee and account included, in params that are a valid input', async () => {
    const input = { payment_order_ids: [ORDER_A, ORDER_B] }
    const preview = await stagedPreview([orderRow(ORDER_A, NEW_A), orderRow(ORDER_B, SAME_ACCOUNT_B)])
    const pinned = paymentOrdersRequestApproval.mcp!.stage!.pinParams!(input, preview)
    expect(pinned).toEqual({ ...input, expected_orders: [PERSON_PIN_A, PERSON_PIN_B] })
    expect(paymentOrdersRequestApproval.input.safeParse(pinned).success).toBe(true)
    // An employee's account is pinned as the preview shows it, masked.
    const salary = await stagedPreview([orderRow(ORDER_B, SALARY_B)])
    expect(paymentOrdersRequestApproval.mcp!.stage!.pinParams!({ payment_order_ids: [ORDER_B] }, salary)).toEqual({
      payment_order_ids: [ORDER_B],
      expected_orders: [PERSON_PIN_SALARY_B],
    })
  })

  it('titles one payment by its payee and several by their count, in both languages', async () => {
    const title = paymentOrdersRequestApproval.mcp!.stage!.title as (i: Record<string, unknown>, p: Record<string, unknown>) => { text: string; message: unknown }
    const one = title({ payment_order_ids: [ORDER_A] }, await stagedPreview([orderRow(ORDER_A, NEW_A)]))
    expect(one.text).toBe('Godkänn betalning till obekräftat konto: Derome Bygg AB')
    expect(one.message).toEqual({ key: 'approve_payment_orders_new_payee_one', values: ['Derome Bygg AB'] })
    const several = title({ payment_order_ids: [ORDER_A, ORDER_B] }, await stagedPreview([orderRow(ORDER_A, NEW_A), orderRow(ORDER_B, SAME_ACCOUNT_B)]))
    expect(several.text).toBe('Godkänn betalningar till obekräftat konto: 2 betalningar')
    expect(several.message).toEqual({ key: 'approve_payment_orders_new_payee', values: ['2'] })
  })

  it('the approval approves as the person who decides, confirming the account of exactly the staged payments', async () => {
    db.setTable('payment_orders', [{ data: [orderRow(ORDER_A, NEW_A), orderRow(ORDER_B, SAME_ACCOUNT_B)] }, { data: [{ id: ORDER_A }, { id: ORDER_B }] }])
    const result = await paymentOrdersRequestApproval.run(
      { ...ctx, userId: 'person-1', pendingOperationId: 'pending-1' },
      { payment_order_ids: [ORDER_A, ORDER_B], expected_orders: [PERSON_PIN_A, PERSON_PIN_B] },
      { dryRun: false },
    )
    if (!result.ok || result.dryRun) throw new Error(`unexpected: ${JSON.stringify(result)}`)
    expect(result.data).toEqual({ approved_payment_order_ids: [ORDER_A, ORDER_B], sign_in_app: paymentsPageUrl([ORDER_A, ORDER_B]) })
    expect(db.findCall('payment_orders', 'update')).toEqual([expect.objectContaining({ status: 'approved', approved_by: 'person-1' })])
    const [events] = db.findCall('payment_order_events', 'insert') as [Array<Record<string, unknown>>]
    expect(events).toEqual([
      expect.objectContaining({ payment_order_id: ORDER_A, event_type: 'approved', actor_user_id: 'person-1', detail: expect.objectContaining({ confirmed_payee: 'new', pending_operation_id: 'pending-1' }) }),
      expect.objectContaining({ payment_order_id: ORDER_B, event_type: 'approved', actor_user_id: 'person-1', detail: expect.objectContaining({ confirmed_payee: 'new', pending_operation_id: 'pending-1' }) }),
    ])
  })

  it('the approval confirms a payment without an invoice by its own id, and approves an employee\'s first salary', async () => {
    const manual = { ...NEW_A, payee_source: 'manual', supplier_invoice_id: null, supplier_invoice: null }
    const manualPin = { ...PERSON_PIN_A, supplier_invoice_id: null }
    db.setTable('payment_orders', [{ data: [orderRow(ORDER_A, manual)] }, { data: [{ id: ORDER_A }] }])
    const result = await paymentOrdersRequestApproval.run({ ...ctx, userId: 'person-1' }, { payment_order_ids: [ORDER_A], expected_orders: [manualPin] }, { dryRun: false })
    expect(result).toMatchObject({ ok: true, data: { approved_payment_order_ids: [ORDER_A] } })
    db.setTable('payment_orders', [{ data: [orderRow(ORDER_B, SALARY_B)] }, { data: [{ id: ORDER_B }] }])
    const salary = await paymentOrdersRequestApproval.run(
      { ...ctx, userId: 'person-1' },
      { payment_order_ids: [ORDER_B], expected_orders: [PERSON_PIN_SALARY_B] },
      { dryRun: false },
    )
    expect(salary).toMatchObject({ ok: true, data: { approved_payment_order_ids: [ORDER_B] } })
  })

  it('the approval refuses a staged proposal whose payments go to more than one account, and writes nothing', async () => {
    db.setTable('payment_orders', { data: [orderRow(ORDER_A, NEW_A), orderRow(ORDER_B, SALARY_B)] })
    const result = await run(paymentOrdersRequestApproval, { payment_order_ids: [ORDER_A, ORDER_B], expected_orders: [PERSON_PIN_A, PERSON_PIN_SALARY_B] })
    expect(result).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_ONE_ACCOUNT_PER_APPROVAL',
      details: { accounts: [{ payment_order_ids: [ORDER_A] }, { payment_order_ids: [ORDER_B] }] },
    })
    expect(db.findCalls('payment_orders', 'update')).toEqual([])
    expect(db.findCalls('payment_order_events', 'insert')).toEqual([])
  })

  it('the approval refuses a payment that changed after staging, or one it holds no pin for, and writes nothing', async () => {
    for (const change of [
      { amount: '7375.00' },
      { cash_account_id: 'ac000000-0000-4000-8000-000000000002' },
      { requested_execution_date: '2026-10-21' },
      { supplier_invoice_id: '10000000-0000-4000-8000-000000000002' },
      { payee_name: 'Derome Bygg Aktiebolag' },
      { payee_bankgiro: '9020-0007' },
      { payee_type: 'bank_account', payee_clearing: '3300', payee_account: '1234567' },
    ]) {
      db.setTable('payment_orders', { data: [orderRow(ORDER_A, { ...NEW_A, ...change })] })
      const result = await run(paymentOrdersRequestApproval, { payment_order_ids: [ORDER_A], expected_orders: [PERSON_PIN_A] })
      expect(result).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_CHANGED_SINCE_STAGED', details: { orders: [{ id: ORDER_A }] } })
    }
    db.setTable('payment_orders', { data: [orderRow(ORDER_A, NEW_A), orderRow(ORDER_B, SAME_ACCOUNT_B)] })
    expect(await run(paymentOrdersRequestApproval, { payment_order_ids: [ORDER_A, ORDER_B], expected_orders: [PERSON_PIN_A] })).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_CHANGED_SINCE_STAGED',
    })
    // Without pins nothing says what the person approved, so nothing is.
    expect(await run(paymentOrdersRequestApproval, { payment_order_ids: [ORDER_A] })).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_CHANGED_SINCE_STAGED' })
    expect(db.findCalls('payment_orders', 'update')).toEqual([])
    expect(db.findCalls('payment_order_events', 'insert')).toEqual([])
  })
})

describe('the banking day a staged approval showed', () => {
  // Thursday 2026-12-10: an order for Friday the 11th gets the 11th when approved that Thursday, and Monday the 14th
  // when approved on the Friday (the earliest day the bank takes is the first banking day after the approval).
  const THURSDAY = new Date('2026-12-10T10:00:00Z')
  const FRIDAY = new Date('2026-12-11T10:00:00Z')
  const SNAPSHOT = { name: 'Företagskonto', bank_name: 'SEB', iban: 'SE4550000000058398257466', bic: 'ESSESESS', bban: null, currency: 'SEK' }
  const skattekonto = { supplier_invoice_id: null, payee_source: 'skatteverket', payee_name: 'Skatteverket', purpose: 'skattekonto', supplier_invoice: null }
  // Each staged approval type with an order it stages: an agent's for a skattekonto payment, where a later day can
  // mean paying after the due date, and a person's for a new account.
  const TYPES = [
    { tool: 'gnubok_approve_payment_orders', operation: paymentOrdersAttest, order: skattekonto },
    { tool: 'gnubok_request_payment_approval', operation: paymentOrdersRequestApproval, order: { payee_check: 'new', debtor_snapshot: SNAPSHOT } },
  ]
  type StagedApproval = (typeof TYPES)[number]['operation']

  // The order as every read answers it, and the approved id as the approval's update answers it.
  const ordersAnswer = (row: Record<string, unknown>) => (chain: Array<{ method: string }>) =>
    chain.some((c) => c.method === 'update') ? { data: chain.some((c) => c.method === 'select') ? [{ id: ORDER_A }] : null } : { data: [row] }

  const stageOn = async (operation: StagedApproval, row: Record<string, unknown>, day: Date) => {
    vi.setSystemTime(day)
    db.setTable('payment_orders', { data: [row] })
    const input = { payment_order_ids: [ORDER_A] }
    const result = await operation.run(ctx, input as never, { dryRun: true })
    if (!result.ok || !result.dryRun) throw new Error(`expected a preview: ${JSON.stringify(result)}`)
    return operation.mcp!.stage!.pinParams!(input, result.preview as Record<string, unknown>) as { expected_orders: Array<Record<string, unknown>> }
  }

  const commitOn = (operation: StagedApproval, row: Record<string, unknown>, params: Record<string, unknown>, day: Date) => {
    vi.setSystemTime(day)
    db.setTable('payment_orders', ordersAnswer(row))
    return operation.run({ ...ctx, userId: 'person-1' }, params as never, { dryRun: false })
  }

  it('a skattekonto payment: refuses an approval a banking day after staging, which may pay after its due date, before any write', async () => {
    const operation = paymentOrdersAttest
    const row = orderRow(ORDER_A, { ...skattekonto, requested_execution_date: '2026-12-11' })
    const params = await stageOn(operation, row, THURSDAY)
    expect(params.expected_orders).toEqual([expect.objectContaining({ requested_execution_date: '2026-12-11', execution_date: '2026-12-11' })])
    expect(await commitOn(operation, row, params, FRIDAY)).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_CHANGED_SINCE_STAGED',
      details: { orders: [{ id: ORDER_A, requested_execution_date: '2026-12-11', execution_date: '2026-12-14', staged_execution_date: '2026-12-11' }] },
    })
    expect(db.findCalls('payment_orders', 'update')).toEqual([])
    expect(db.findCalls('payment_order_events', 'insert')).toEqual([])
  })

  for (const { tool, operation } of TYPES) {
    it(`${tool}: a payment to a supplier approved a banking day after staging gets the next banking day, and its history says so`, async () => {
      const row = orderRow(ORDER_A, {
        ...(operation === paymentOrdersRequestApproval ? { payee_check: 'new', debtor_snapshot: SNAPSHOT } : {}),
        requested_execution_date: '2026-12-11',
      })
      const params = await stageOn(operation, row, THURSDAY)
      expect(params.expected_orders).toEqual([expect.objectContaining({ execution_date: '2026-12-11' })])
      expect(await commitOn(operation, row, params, FRIDAY)).toMatchObject({ ok: true, data: { approved_payment_order_ids: [ORDER_A] } })
      expect(db.findCalls('payment_orders', 'update')).toEqual([[{ requested_execution_date: '2026-12-14' }], [expect.objectContaining({ status: 'approved' })]])
      const [events] = db.findCall('payment_order_events', 'insert') as [Array<Record<string, unknown>>]
      expect(events[0]).toMatchObject({ detail: { date_moved_from: '2026-12-11', date_moved_to: '2026-12-14' } })
    })
  }

  for (const { tool, operation, order } of TYPES) {
    it(`${tool}: approves on the day it was staged, for the day shown`, async () => {
      const row = orderRow(ORDER_A, { ...order, requested_execution_date: '2026-12-11' })
      const params = await stageOn(operation, row, THURSDAY)
      expect(await commitOn(operation, row, params, THURSDAY)).toMatchObject({ ok: true, data: { approved_payment_order_ids: [ORDER_A] } })
      expect(db.findCalls('payment_orders', 'update')).toEqual([[expect.objectContaining({ status: 'approved' })]])
    })

    it(`${tool}: approves a weekend day a day later when it still moves to the banking day shown, and moves it`, async () => {
      // Saturday the 12th: shown as Monday the 14th on Thursday, and still the 14th when approved on Friday.
      const row = orderRow(ORDER_A, { ...order, requested_execution_date: '2026-12-12' })
      const params = await stageOn(operation, row, THURSDAY)
      expect(params.expected_orders).toEqual([expect.objectContaining({ requested_execution_date: '2026-12-12', execution_date: '2026-12-14' })])
      expect(await commitOn(operation, row, params, FRIDAY)).toMatchObject({ ok: true, data: { approved_payment_order_ids: [ORDER_A] } })
      expect(db.findCalls('payment_orders', 'update')).toEqual([[{ requested_execution_date: '2026-12-14' }], [expect.objectContaining({ status: 'approved' })]])
    })

    it(`${tool}: does not check the day of a proposal staged before the day was pinned`, async () => {
      const row = orderRow(ORDER_A, { ...order, requested_execution_date: '2026-12-11' })
      const params = await stageOn(operation, row, THURSDAY)
      const old = { ...params, expected_orders: params.expected_orders.map(({ execution_date: _shown, ...pin }) => pin) }
      expect(operation.input.safeParse(old).success).toBe(true)
      expect(await commitOn(operation, row, old, FRIDAY)).toMatchObject({ ok: true, data: { approved_payment_order_ids: [ORDER_A] } })
      // As before the day was pinned: the approval moves it to the first banking day it can have.
      expect(db.findCalls('payment_orders', 'update')[0]).toEqual([{ requested_execution_date: '2026-12-14' }])
    })
  }
})

describe('payment-orders.cancel', () => {
  it('dry run on a draft says the bank is not asked, and writes nothing', async () => {
    db.setTable('payment_orders', { data: [orderRow(ORDER_A)] })
    const result = await run(paymentOrdersCancel, { payment_order_id: ORDER_A }, true)
    expect(result).toMatchObject({ ok: true, dryRun: true, preview: { payment_order_id: ORDER_A, status: 'draft', at_bank: false, bank_asked: false } })
    expect(db.calls.filter((c) => c.method === 'update')).toEqual([])
  })

  it('dry run on a payment the bank holds says the bank will be asked, and asks nothing yet', async () => {
    db.setTable('payment_orders', { data: [orderRow(ORDER_A, { status: 'accepted', provider_payment_id: 'pay-1', provider_payment_product: 'swedish-giro' })] })
    const result = await run(paymentOrdersCancel, { payment_order_id: ORDER_A }, true)
    expect(result).toMatchObject({ ok: true, dryRun: true, preview: { at_bank: true, bank_asked: true } })
  })

  it('cancels a draft here and answers the new status', async () => {
    db.setTable('payment_orders', { data: [orderRow(ORDER_A)] })
    const result = await run(paymentOrdersCancel, { payment_order_id: ORDER_A })
    expect(result).toMatchObject({ ok: true, data: { payment_order_id: ORDER_A, cancelled: true, status: 'cancelled' } })
  })

  it('answers PAYMENT_ORDER_NOT_FOUND for an unknown order', async () => {
    db.setTable('payment_orders', { data: [] })
    expect(await run(paymentOrdersCancel, { payment_order_id: ORDER_B })).toMatchObject({ ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' })
  })
})

describe('payments.availability', () => {
  it('masks the IBAN and names the account by cash_account_id', async () => {
    db.setTable('cash_accounts', { data: [ACCOUNT_ROW] })
    const result = await run(paymentsAvailability, {})
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data).toMatchObject({ available: true, provider: 'open_payments', signer_known: false })
    expect(result.data.accounts[0]).toMatchObject({ cash_account_id: ACCOUNT, iban: 'SE35 **** 0003', payable: true, reason: null, pays_giro: true })
    expect(result.data.accounts[0]).not.toHaveProperty('id')
  })

  it('answers everything its schema promises: a client that checks the answer refuses one that lacks a key', async () => {
    db.setTable('cash_accounts', { data: [ACCOUNT_ROW] })
    const result = await run(paymentsAvailability, {})
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(paymentsAvailability.output.safeParse(result.data).error?.issues ?? []).toEqual([])
  })

  it("says which accounts pay a bankgiro or plusgiro number: at Nordea the company's PlusGiro account, not its ordinary one", async () => {
    const nordea = { bank_name: 'Nordea', bic: 'NDEASESS', psu_type: 'business' }
    db.setTable('cash_accounts', {
      data: [
        { ...ACCOUNT_ROW, id: 'plusgiro', iban: makeSwedishIban('950'), bank_connection: nordea },
        { ...ACCOUNT_ROW, id: 'ordinary', iban: makeSwedishIban('300'), bank_connection: nordea },
        { ...ACCOUNT_ROW, id: 'private', iban: makeSwedishIban('300'), bank_connection: { ...nordea, psu_type: 'personal' } },
        { ...ACCOUNT_ROW, id: 'disabled', enabled: false },
      ],
    })
    const result = await run(paymentsAvailability, {})
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.accounts.map((a) => [a.cash_account_id, a.payable, a.pays_giro])).toEqual([
      ['plusgiro', true, true],
      ['ordinary', true, false],
      ['private', true, true],
      ['disabled', false, false],
    ])
  })
})

describe('payments.usage', () => {
  it('counts the month against the cap and names what remains', async () => {
    db.setTable('payment_orders', { data: [{ cash_account_id: ACCOUNT }, { cash_account_id: ACCOUNT }] })
    const result = await run(paymentsUsage, { period: '2026-10' })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data).toEqual({
      period: '2026-10',
      payments_sent: 2,
      accounts_used: 1,
      included_payments: 10,
      included_accounts: 2,
      cap_payments: 10,
      extra_offered: false,
      billed_above_included: false,
      subscription_required: false,
      subscription_starting: false,
      unit_price_ore: 200,
      remaining_payments: 8,
      payments_waiting: 0,
      extra_payments: 0,
      extra_accounts: 0,
    })
  })
})

const VERIFIED_ROW = {
  company_id: COMPANY,
  status: 'valid',
  valid_until: '2027-10-03',
  // Fresh at test time: a stored answer under six hours old is served as is.
  checked_at: new Date().toISOString(),
  link_created_at: null,
  link_expires_at: null,
  handed_off_at: null,
  started_by: null,
  updated_at: '2026-10-13T10:00:00.000Z',
}

describe('payments.verification', () => {
  it('answers the stored verification with its state and link expiry, asking the provider only when the record is stale', async () => {
    db.setTable('company_payment_verifications', { data: VERIFIED_ROW })
    const getCompanyVerification = vi.fn()
    registerPaymentInitiationProvider({ ...provider, getCompanyVerification } as PaymentInitiationProvider)
    const result = await run(paymentsVerification, {})
    expect(result).toMatchObject({ ok: true, data: { status: 'valid', valid_until: '2027-10-03', state: 'valid', link_expires_at: null } })
    expect(getCompanyVerification).not.toHaveBeenCalled()
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(paymentsVerification.output.parse(result.data)).toBeTruthy()
  })

  it('starts a form link, with the hand-off to a signatory when asked, and a dry run touches no bank', async () => {
    const startCompanyVerification = vi.fn().mockResolvedValue({ url: 'https://kyc.openbankingplatform.com/?instanceId=abc' })
    registerPaymentInitiationProvider({ ...provider, startCompanyVerification } as PaymentInitiationProvider)
    // What was on file before: an earlier, expired form. The new link decides the state, not this row.
    const earlier = { ...VERIFIED_ROW, status: 'invalid', valid_until: null, link_created_at: '2020-01-01T10:00:00.000Z', link_expires_at: '2020-01-02T10:00:00.000Z', handed_off_at: null }
    db.setTable('company_payment_verifications', [{ data: earlier }, { data: null }])

    expect(await run(paymentsVerificationStart, { handoff: true }, true)).toEqual({ ok: true, dryRun: true, preview: { action: 'start_company_verification', handoff: true } })
    expect(startCompanyVerification).not.toHaveBeenCalled()

    const result = await run(paymentsVerificationStart, { handoff: true })
    expect(result).toMatchObject({ ok: true, data: { url: 'https://kyc.openbankingplatform.com/?instanceId=abc', state: 'awaiting_signatory' } })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data.expires_at).toMatch(/Z$/)
    expect(paymentsVerificationStart.output.parse(result.data)).toBeTruthy()
    expect(db.findCall('company_payment_verifications', 'upsert')![0]).toMatchObject({ link_url: 'https://kyc.openbankingplatform.com/?instanceId=abc', handed_off_at: expect.any(String) })
  })
})

describe('payments.signing-link', () => {
  it('counts what waits, reads the verification best-effort and builds the page link', async () => {
    db.setTable('payment_orders', {
      data: [
        { id: ORDER_A, status: 'draft', outcome_unknown_at: null },
        { id: ORDER_B, status: 'approved', outcome_unknown_at: null },
        { id: 'x', status: 'submitted', outcome_unknown_at: '2026-10-10T10:00:00Z' },
      ],
    })
    db.setTable('company_payment_verifications', { data: VERIFIED_ROW })
    const result = await run(paymentsSigningLink, { payment_order_ids: `${ORDER_A},${ORDER_B}` })
    if (!result.ok || result.dryRun) throw new Error('unexpected')
    expect(result.data).toMatchObject({
      awaiting_approval: 1,
      awaiting_signature: 1,
      at_bank: 1,
      outcome_unknown: 1,
      verification: { status: 'valid', valid_until: '2027-10-03', state: 'valid', link_expires_at: null },
    })
    expect(result.data.url).toBe(paymentsPageUrl([ORDER_A, ORDER_B]))
    expect(result.data.note).toMatch(/person/)
  })

  it('refuses an id that is not a uuid', async () => {
    expect(await run(paymentsSigningLink, { payment_order_ids: 'nope' })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
  })
})
