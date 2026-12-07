import { afterEach, describe, expect, it } from 'vitest'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { isSupplierPaymentAutoBookEnabled, supplierPaymentAutoBookRollout } from '../supplier-payment-auto-book-switch'

const A = 'AAAAAAAA-0000-4000-8000-000000000001'
const KEY = 'SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS'

describe(`supplier payment auto-book switch (${KEY})`, () => {
  afterEach(() => resetCompanyFeatureSnapshot())

  it('is off for everybody while unset or blank', () => {
    expect(supplierPaymentAutoBookRollout({})).toEqual([])
    expect(isSupplierPaymentAutoBookEnabled(A, {})).toBe(false)
    expect(isSupplierPaymentAutoBookEnabled(A, { [KEY]: '  ' })).toBe(false)
  })

  it('opens for the listed companies only, whatever the case', () => {
    const env = { [KEY]: `${A.toLowerCase()}, other , other` }
    expect(supplierPaymentAutoBookRollout(env)).toEqual([A.toLowerCase(), 'other'])
    expect(isSupplierPaymentAutoBookEnabled(A, env)).toBe(true)
    expect(isSupplierPaymentAutoBookEnabled('third', env)).toBe(false)
    expect(isSupplierPaymentAutoBookEnabled(null, env)).toBe(false)
  })

  it('opens for everyone with *', () => {
    expect(supplierPaymentAutoBookRollout({ [KEY]: '*' })).toBe('all')
    expect(isSupplierPaymentAutoBookEnabled(A, { [KEY]: '*' })).toBe(true)
    expect(isSupplierPaymentAutoBookEnabled('', { [KEY]: '*' })).toBe(false)
  })

  it('opens for a company with an enabled company_features row, beside the variable', () => {
    setCompanyFeatureRows([{ company_id: A, feature_key: 'supplier_payment_auto_book' }])
    expect(isSupplierPaymentAutoBookEnabled(A, {})).toBe(true)
    expect(isSupplierPaymentAutoBookEnabled('third', {})).toBe(false)
    expect(supplierPaymentAutoBookRollout({ [KEY]: 'other' })).toEqual(['other', A.toLowerCase()])
  })
})
