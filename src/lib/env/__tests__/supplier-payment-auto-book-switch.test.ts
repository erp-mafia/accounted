import { describe, expect, it } from 'vitest'
import { isSupplierPaymentAutoBookEnabled, supplierPaymentAutoBookRollout } from '../supplier-payment-auto-book-switch'

const A = 'AAAAAAAA-0000-4000-8000-000000000001'
const KEY = 'SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS'

describe(`supplier payment auto-book switch (${KEY})`, () => {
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
})
