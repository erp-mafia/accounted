import { describe, expect, it } from 'vitest'
import { northmillReconnectAvailable, paymentOrderProviderAvailable, northmillFailureCode, PaymentsClientError } from '../payments-client'

describe('payment actions use the order provider', () => {
  it('extracts native and common provider refusal codes for translated messages', () => {
    expect(northmillFailureCode(new PaymentsClientError({ error: 'SAVINGS_WITHDRAWAL_ACCOUNT_MISMATCH' }, 409))).toBe('SAVINGS_WITHDRAWAL_ACCOUNT_MISMATCH')
    expect(northmillFailureCode(new PaymentsClientError({ error: { code: 'PAYMENT_PROVIDER_UNAVAILABLE', details: { provider_code: 'SAVINGS_IMMEDIATE_ONLY' } } }, 503))).toBe('SAVINGS_IMMEDIATE_ONLY')
    expect(northmillFailureCode(new Error('private technical detail'))).toBeNull()
  })
  it('offers reconnection only for existing native payments, without a new instruction', () => {
    expect(northmillReconnectAvailable({ provider: 'northmill', status: 'submitted' })).toBe(true)
    expect(northmillReconnectAvailable({ provider: 'northmill', status: 'accepted' })).toBe(true)
    expect(northmillReconnectAvailable({ provider: 'open_payments', status: 'accepted' })).toBe(false)
    expect(northmillReconnectAvailable({ provider: 'northmill', status: 'approved' })).toBe(false)
  })
  it('does not offer Northmill signing because Open Payments is available', () => {
    expect(paymentOrderProviderAvailable({ provider: 'northmill' }, { available: true, provider: 'open_payments' })).toBe(false)
    expect(paymentOrderProviderAvailable({ provider: 'open_payments' }, { available: true, provider: 'northmill' })).toBe(false)
  })
  it('offers an unclaimed draft or the matching provider only when available', () => {
    expect(paymentOrderProviderAvailable({ provider: null }, { available: true, provider: 'open_payments' })).toBe(true)
    expect(paymentOrderProviderAvailable({ provider: 'northmill' }, { available: true, provider: 'northmill' })).toBe(true)
    expect(paymentOrderProviderAvailable({ provider: 'northmill' }, { available: false, provider: 'northmill' })).toBe(false)
    expect(paymentOrderProviderAvailable({ provider: 'northmill' }, null)).toBe(false)
  })
})
