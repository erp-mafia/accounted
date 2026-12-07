import { afterEach, describe, expect, it } from 'vitest'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import {
  inboxSupplierInvoiceProposalsRollout,
  isInboxSupplierInvoiceProposalsEnabled,
} from '../inbox-supplier-invoice-proposals-switch'

const A = 'AAAAAAAA-0000-4000-8000-000000000001'
const KEY = 'INBOX_SUPPLIER_INVOICE_PROPOSALS_COMPANY_IDS'

describe(`inbox supplier invoice proposals switch (${KEY})`, () => {
  afterEach(() => resetCompanyFeatureSnapshot())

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

  it('opens for a company with an enabled company_features row, beside the variable', () => {
    setCompanyFeatureRows([{ company_id: A, feature_key: 'inbox_supplier_invoice_proposals' }])
    expect(isInboxSupplierInvoiceProposalsEnabled(A, {})).toBe(true)
    expect(isInboxSupplierInvoiceProposalsEnabled('third', {})).toBe(false)
    expect(inboxSupplierInvoiceProposalsRollout({ [KEY]: 'other' })).toEqual(['other', A.toLowerCase()])
  })
})
