import { describe, expect, it } from 'vitest'
import {
  inboxSupplierInvoiceProposalsRollout,
  isInboxSupplierInvoiceProposalsEnabled,
} from '../inbox-supplier-invoice-proposals-switch'

const A = 'AAAAAAAA-0000-4000-8000-000000000001'
const KEY = 'INBOX_SUPPLIER_INVOICE_PROPOSALS_COMPANY_IDS'

describe(`inbox supplier invoice proposals switch (${KEY})`, () => {
  it('is off for everybody while unset or blank', () => {
    expect(inboxSupplierInvoiceProposalsRollout({})).toEqual([])
    expect(isInboxSupplierInvoiceProposalsEnabled(A, {})).toBe(false)
    expect(isInboxSupplierInvoiceProposalsEnabled(A, { [KEY]: '  ' })).toBe(false)
  })

  it('opens for the listed companies only, whatever the case', () => {
    const env = { [KEY]: `${A.toLowerCase()}, other , other` }
    expect(inboxSupplierInvoiceProposalsRollout(env)).toEqual([A.toLowerCase(), 'other'])
    expect(isInboxSupplierInvoiceProposalsEnabled(A, env)).toBe(true)
    expect(isInboxSupplierInvoiceProposalsEnabled('third', env)).toBe(false)
    expect(isInboxSupplierInvoiceProposalsEnabled(null, env)).toBe(false)
    expect(isInboxSupplierInvoiceProposalsEnabled(undefined, env)).toBe(false)
  })

  it('opens for everyone with *', () => {
    expect(inboxSupplierInvoiceProposalsRollout({ [KEY]: '*' })).toBe('all')
    expect(isInboxSupplierInvoiceProposalsEnabled(A, { [KEY]: '*' })).toBe(true)
    expect(isInboxSupplierInvoiceProposalsEnabled('', { [KEY]: '*' })).toBe(false)
  })
})
