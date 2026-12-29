/**
 * The payment-not-found-at-bank guard catches the bank asked about a payment
 * outside the one place that remembers "not found", and the state read by hand
 * from its column, and leaves the callers that ask the definition.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/payment-not-found-at-bank.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('payment-not-found-at-bank', () => {
  it.each([
    'const state = await provider.getPaymentState(party.ctx, order.provider_payment_id, product)',
    'const lost = row.provider_not_found_at !== null',
    'if (order.provider_not_found_at && !order.provider_status_at) return true',
    'const lost = Boolean(order.provider_not_found_at)',
    'return order.provider_status_at < order.provider_not_found_at',
    'lost: Date.parse(row.provider_not_found_at) > Date.parse(row.provider_status_at),',
    'if (!row.provider_not_found_at) continue',
    "status: row.provider_not_found_at ? 'lost' : row.status,",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const state = await readPaymentAtBank(writer, provider, party.ctx, order, log)',
    'not_found_at_bank: isNotFoundAtBank(row),',
    '  provider_not_found_at: string | null',
    "    | 'provider_not_found_at'",
    "'id, status, provider_payment_id, provider_status_at, provider_not_found_at, outcome_unknown_at',",
    'const { provider_payment_id: _bankPaymentId, provider_not_found_at: _notFoundAt, ...r } = row',
    'getPaymentState(ctx: PaymentPartyContext, providerPaymentId: string, product: string): Promise<ProviderPaymentState>',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
