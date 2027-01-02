import { describe, expect, it } from 'vitest'
import { paymentOrderEntry, paymentOrderEntryHref } from '../payment-order-entry'
import type { PaymentOrder, PaymentsAvailability } from '../payments-client'
const row = (id: string, patch: Partial<PaymentOrder> = {}): PaymentOrder => ({ id, status: 'approved', provider: 'northmill', batch_id: null,
  outcome_unknown_at: null, create_started_at: null, ...patch }) as PaymentOrder
const op = { available: true, provider: 'open_payments' } as PaymentsAvailability
const native = { available: true, provider: 'northmill' } as PaymentsAvailability

describe('invoice links open the existing payment', () => {
  it('encodes an order ID without adding redirect or result parameters', () => {
    expect(paymentOrderEntryHref('order-1')).toBe('/payments?payment_order=order-1')
    const url = new URL(paymentOrderEntryHref('order&result=ok'), 'https://app.example.test')
    expect(url.searchParams.get('payment_order')).toBe('order&result=ok')
    expect(url.searchParams.has('result')).toBe(false)
  })
  it('opens approval for a draft and signing for the exact approved order, without preparing another', () => {
    const draft = row('draft', { status: 'draft' }), approved = row('approved')
    expect(paymentOrderEntry('draft', [draft, approved], native, true)).toEqual({ kind: 'approve', orders: [draft] })
    expect(paymentOrderEntry('approved', [draft, approved], native, true)).toEqual({ kind: 'sign', orders: [approved] })
  })
  it('follows the same pending BankID batch, including other invoices in that signing', () => {
    const first = row('first', { provider: 'open_payments', status: 'awaiting_signature', batch_id: 'existing' })
    const second = row('second', { provider: 'open_payments', status: 'awaiting_signature', batch_id: 'existing' })
    expect(paymentOrderEntry('first', [first, second, row('unrelated')], op, false))
      .toEqual({ kind: 'follow', orders: [first, second], batchId: 'existing' })
    expect(paymentOrderEntry('first', [first, second], { ...op, available: false }, false)?.kind).toBe('follow')
  })
  it('uses the existing restart and countersigning groups, and holds unknown outcomes for review', () => {
    const restart = row('restart', { status: 'submitted', batch_id: 'old', sign_again: true })
    expect(paymentOrderEntry('restart', [restart], native, true)).toEqual({ kind: 'restart', orders: [restart], batchId: 'old' })
    const second = row('second', { status: 'awaiting_second_signer', batch_id: 'second-batch', sign_second: true })
    expect(paymentOrderEntry('second', [second], native, true)).toEqual({ kind: 'second', orders: [second], batchId: 'second-batch' })
    const held = row('held', { status: 'submitted', outcome_unknown_at: '2026-12-10T00:00:00Z' })
    expect(paymentOrderEntry('held', [held], native, true)).toEqual({ kind: 'resolve', order: held })
  })
  it('never signs a missing/foreign order, an unavailable provider or a completed payment', () => {
    expect(paymentOrderEntry('foreign', [row('own')], native, true)).toBeNull()
    expect(paymentOrderEntry('own', [row('own')], op, false)).toBeNull()
    expect(paymentOrderEntry('own', [row('own', { status: 'executed' })], native, true)).toBeNull()
    expect(paymentOrderEntry('own', [row('own', { status: 'accepted' })], native, true)).toBeNull()
  })
})
