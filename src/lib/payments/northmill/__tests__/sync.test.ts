import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { order } from '@/lib/payments/orders/__tests__/fixtures'
vi.mock('../debtor', () => ({ loadNorthmillDebtor: async () => ({ ok: true, debtor: { name: 'Business' } }) }))
import { applyNorthmillPaymentList, bankMadePayment, requestPayee, type NorthmillPaymentList } from '../sync'
import { MADE_AT_BANK_PRODUCT } from '../transfer-capabilities'

type Row = Record<string, unknown>
const id = (n: number) => `1111111${n}-1111-4111-8111-111111111111`, account = '33333333-3333-4333-8333-333333333333'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
const own = (n: number, extra: Row = {}) => ({ ...order(id(n), { provider: 'northmill', status: 'accepted', provider_payment_id: id(n), provider_payment_product: 'northmill-native', amount: 10, requested_execution_date: '2031-10-21' }), ...extra })
const imported = (n: number, transaction: string, extra: Row = {}) => own(n, { provider_payment_id: transaction, provider_payment_product: MADE_AT_BANK_PRODUCT, supplier_invoice_id: null, purpose: 'bank_payment', ...extra })
const request = (extra: Row = {}) => ({ transactionId: 'tx', cashAccountId: account, orderId: null, status: 'Scheduled', amount: 10, currency: 'SEK', executionDate: '2031-10-21', message: null,
  reference: '4400112233', method: 'BankGiro', recipient: { name: 'Leverantör AB', number: '5050-1055', numberType: 'BankGiroNumber' }, ...extra })
let writes: { table: string; method: string; row: unknown }[]
const run = (orders: Row[], list: { requests?: unknown[]; checked?: unknown[] }, invoices: Row[] = [], refuseFirst = false) => {
  writes = []
  const db = createRowsMockSupabase({ payment_orders: orders, supplier_invoices: invoices, payment_order_events: [] }, writes, {
    answerWrite: write => refuseFirst && write.method === 'insert' && (write.row as Row).purpose === 'supplier_invoice' ? { data: null, error: { code: '23505' } }
      : write.table === 'payment_orders' && write.method === 'update' ? { data: [{ id: 'x' }] } : undefined,
  })
  return applyNorthmillPaymentList((db as { supabase?: unknown }).supabase as never ?? db as never, { companyId: 'company-1', userId: 'user-1', log: log as never },
    { requests: [], checked: [], ...list } as NorthmillPaymentList)
}
const inserted = () => writes.filter(w => w.table === 'payment_orders' && w.method === 'insert').map(w => w.row as Row)
const statuses = () => writes.filter(w => w.table === 'payment_orders' && w.method === 'update').map(w => (w.row as Row).status).filter(Boolean)
const none = { added: 0, cancelled: 0, changed: 0, refused: 0, missing: 0, skipped: 0 }
beforeEach(() => vi.clearAllMocks())

describe('Northmill payment sync', () => {
  it('adds a payment made at the bank: scheduled as planned, unsigned as sent', async () => {
    expect(await run([], { requests: [request(), request({ transactionId: 'tx2', status: 'Pending', method: 'SwedishBankAccount', message: 'Hej', recipient: { name: 'Person', number: '1234-1234567', numberType: 'SwedishAccountNumber' } })] })).toEqual({ ...none, added: 2 })
    expect(inserted()).toEqual([
      expect.objectContaining({ purpose: 'bank_payment', status: 'accepted', payee_type: 'bankgiro', payee_bankgiro: '50501055', amount: 10, reference_type: 'ocr', reference: '4400112233', payee_source: 'bank', provider_payment_id: 'tx', provider_payment_product: MADE_AT_BANK_PRODUCT, company_id: 'company-1' }),
      expect.objectContaining({ status: 'submitted', payee_type: 'bank_account', payee_clearing: '1234', payee_account: '1234567', reference_type: 'message', reference: 'Hej', signed_at: null }),
    ])
  })
  it('covers the one unpaid invoice a payment pays, and shows it alone when that invoice is already in a payment', async () => {
    const invoice = { id: 'inv', company_id: 'company-1', currency: 'SEK', is_credit_note: false, status: 'approved', remaining_amount: 10, payment_reference: '4400112233', supplier_invoice_number: '9', payee_bankgiro: null, payee_plusgiro: null, supplier: { bankgiro: '5050-1055', plusgiro: null } }
    await run([], { requests: [request()] }, [invoice])
    expect(inserted()).toEqual([expect.objectContaining({ purpose: 'supplier_invoice', supplier_invoice_id: 'inv', payee_source: 'invoice' })])
    await run([], { requests: [request()] }, [invoice], true)
    expect(inserted().map(row => row.purpose)).toEqual(['supplier_invoice', 'bank_payment'])
    await run([], { requests: [request()] }, [{ ...invoice, supplier: { bankgiro: '1111-1111', plusgiro: null } }])
    expect(inserted()[0]).toMatchObject({ purpose: 'bank_payment', supplier_invoice_id: null })
  })
  it('cancels what the bank cancelled, only while the bank held it', async () => {
    const checked = [1, 2, 3].map(n => ({ transactionId: `t${n}`, orderId: id(n), outcome: 'cancelled' }))
    expect(await run([own(1), own(2, { status: 'executed' }), own(3, { status: 'approved', provider_payment_id: null })], { checked })).toEqual({ ...none, cancelled: 1 })
    expect(statuses()).toEqual(['cancelled'])
    expect(await run([own(1)], { checked: [{ transactionId: 't1', orderId: id(1), outcome: 'missing' }] })).toEqual({ ...none, missing: 1 })
    expect(statuses()).toEqual([])
  })
  it('shows a payment the bank has completed as paid, signed first when that was never confirmed', async () => {
    const checked = [1, 2].map(n => ({ transactionId: `t${n}`, orderId: id(n), outcome: 'completed' }))
    expect(await run([own(1, { status: 'awaiting_signature' }), own(2)], { checked })).toEqual(none)
    expect(statuses()).toEqual(['accepted', 'executed', 'executed'])
  })
  it('finds for a cancel only a payment made at the bank that it still holds', async () => {
    const find = (row: Row) => bankMadePayment((createRowsMockSupabase({ payment_orders: [{ company_id: 'company-1', ...row }] }, []) as unknown as { supabase: never }).supabase, String(row.company_id ?? 'company-1'), id(1))
    expect(await find(imported(1, 'tx'))).toMatchObject({ provider_payment_id: 'tx' })
    expect(await find(own(1))).toBeNull()
    expect(await find(imported(1, 'tx', { status: 'executed' }))).toBeNull()
    expect(await find(imported(2, 'tx'))).toBeNull()
  })
  it('never adds our own payments again, and says when they were changed or refused', async () => {
    expect(await run([own(1)], { requests: [request({ orderId: id(1) })] })).toEqual(none)
    expect(await run([own(1)], { requests: [request({ orderId: id(1), amount: 11 })] })).toEqual({ ...none, changed: 1 })
    expect(await run([own(1)], { requests: [request({ orderId: id(1), status: 'Failed' })] })).toEqual({ ...none, refused: 1 })
    expect(inserted()).toEqual([])
    // Cancelled here, but the bank still holds it: it must not disappear from the list.
    expect(await run([own(1, { status: 'cancelled' })], { requests: [request({ orderId: id(1) })] })).toEqual({ ...none, added: 1 })
  })
  it('repeats without effect and replaces an added payment that changed at the bank', async () => {
    await run([], { requests: [request()] })
    const key = inserted()[0].idempotency_key
    expect(await run([imported(1, 'tx', { idempotency_key: key })], { requests: [request()] })).toEqual(none)
    expect(await run([imported(1, 'tx', { idempotency_key: key })], { requests: [request({ executionDate: '2031-11-01' })] })).toEqual({ ...none, changed: 1 })
    expect(statuses()).toEqual(['cancelled']); expect(inserted()).toHaveLength(1)
    // Changed back: the first version is cancelled here, so it gets a key of its own.
    await run([imported(1, 'tx', { idempotency_key: key, status: 'cancelled' })], { requests: [request()] })
    expect(inserted()[0].idempotency_key).not.toBe(key)
  })
  it('leaves out what it cannot read and what the bank refused', async () => {
    expect(await run([], { requests: [request({ currency: 'EUR' }), request({ transactionId: 'b', amount: null }), request({ transactionId: 'c', status: 'Failed' })] })).toEqual({ ...none, skipped: 2 })
    expect(requestPayee({ method: 'Internal', recipient: { name: 'Spar', number: null, numberType: null } })?.payee_type).toBe('own_account')
    expect(requestPayee({ method: 'RixInst', recipient: { name: 'x', number: '+4670', numberType: 'Phone' } })).toBeNull()
  })
})
