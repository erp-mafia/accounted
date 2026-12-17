import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('@/lib/initialized', () => ({ whenInitialized: vi.fn().mockResolvedValue(undefined) }))
import { getPaymentInitiationProvider, getRecordedPaymentProvider, registerPaymentInitiationProvider, resetPaymentInitiationProviders, type PaymentInitiationProvider } from '../provider'
const provider = (id: PaymentInitiationProvider['id'], available = true) => ({ id, isAvailableFor: () => available }) as unknown as PaymentInitiationProvider
beforeEach(resetPaymentInitiationProviders)

describe('payment provider routing', () => {
  it('uses Northmill only when explicitly selected, regardless of registration order', async () => {
    const northmill = provider('northmill'), openPayments = provider('open_payments')
    registerPaymentInitiationProvider(northmill)
    expect(await getPaymentInitiationProvider('company')).toBeNull()
    registerPaymentInitiationProvider(openPayments)
    expect(await getPaymentInitiationProvider('company')).toBe(openPayments)
    expect(await getPaymentInitiationProvider('company', 'northmill')).toBe(northmill)
  })
  it('never falls back from an unavailable or removed selected provider', async () => {
    registerPaymentInitiationProvider(provider('open_payments'))
    expect(await getPaymentInitiationProvider('company', 'northmill')).toBeNull()
    registerPaymentInitiationProvider(provider('northmill', false))
    expect(await getPaymentInitiationProvider('company', 'northmill')).toBeNull()
  })
  it('uses only the recorded adapter and respects its company allowlist', async () => {
    const northmill = provider('northmill')
    registerPaymentInitiationProvider(provider('open_payments'))
    registerPaymentInitiationProvider(northmill)
    expect(await getRecordedPaymentProvider({ provider: 'northmill', company_id: 'company' })).toBe(northmill)
    expect(await getRecordedPaymentProvider({ provider: null, company_id: 'company' })).toBeNull()
    registerPaymentInitiationProvider(provider('northmill', false))
    expect(await getRecordedPaymentProvider({ provider: 'northmill', company_id: 'company' })).toBeNull()
    resetPaymentInitiationProviders()
    registerPaymentInitiationProvider(provider('open_payments'))
    expect(await getRecordedPaymentProvider({ provider: 'northmill', company_id: 'company' })).toBeNull()
  })
})
