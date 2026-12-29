import { describe, expect, it } from 'vitest'
import { opensPaymentSigning, paymentsToSignOf } from '../payments-to-sign'

describe('paymentsToSignOf: what an approval leaves to sign', () => {
  it('reads the drafts of a prepared payment, by their payment order id', () => {
    const data = { payment_orders: [{ payment_order_id: 'o1' }, { payment_order_id: 'o2' }], skipped: [], warnings: [] }
    expect(paymentsToSignOf('prepare_payment_orders', data)).toEqual({ orderIds: ['o1', 'o2'], reviewFirst: false })
    expect(paymentsToSignOf('prepare_salary_payment_orders', { payment_orders: [{ payment_order_id: 'o1' }] })).toEqual({
      orderIds: ['o1'],
      reviewFirst: false,
    })
  })

  it('reads the ids an approval of payments answers', () => {
    for (const type of ['approve_payment_orders', 'approve_payment_orders_new_payee']) {
      expect(paymentsToSignOf(type, { approved_payment_order_ids: ['o1', 'o1', 'o2'] })).toEqual({ orderIds: ['o1', 'o2'], reviewFirst: false })
    }
  })

  it('lists the payments first when the answer holds what the proposal did not show', () => {
    const orders = [{ payment_order_id: 'o1' }]
    const clean = { warnings: [], merged_into: undefined }
    expect(paymentsToSignOf('prepare_payment_orders', { payment_orders: orders, skattekonto: clean })?.reviewFirst).toBe(false)
    for (const extra of [
      { skipped: [{ supplier_invoice_id: 'i1', reason: 'nothing_remaining' }] },
      { warnings: [{ supplier_invoice_id: 'i1', code: 'date_moved' }] },
      { skattekonto: { ...clean, warnings: [{ code: 'possible_duplicate' }] } },
      { skattekonto: { ...clean, merged_into: { payment_order_id: 'o1' } } },
    ]) {
      expect(paymentsToSignOf('prepare_payment_orders', { payment_orders: orders, ...extra })?.reviewFirst, JSON.stringify(extra)).toBe(true)
    }
  })

  it('asks for nothing after any other proposal, or an answer that names no payment', () => {
    expect(paymentsToSignOf('categorize_transaction', { payment_orders: [{ payment_order_id: 'o1' }] })).toBeNull()
    expect(paymentsToSignOf('cancel_payment_order', { approved_payment_order_ids: ['o1'] })).toBeNull()
    expect(paymentsToSignOf('prepare_payment_orders', { payment_orders: [] })).toBeNull()
    expect(paymentsToSignOf('prepare_payment_orders', { payment_orders: [null, { id: 'o1' }] })).toBeNull()
    expect(paymentsToSignOf('prepare_payment_orders', null)).toBeNull()
    expect(paymentsToSignOf('prepare_payment_orders', undefined)).toBeNull()
  })

  it('names the button for the same proposals', () => {
    expect(opensPaymentSigning('prepare_payment_orders')).toBe(true)
    expect(opensPaymentSigning('approve_payment_orders_new_payee')).toBe(true)
    expect(opensPaymentSigning('submit_agi')).toBe(false)
    expect(opensPaymentSigning('create_supplier_payment_batch')).toBe(false)
  })
})
