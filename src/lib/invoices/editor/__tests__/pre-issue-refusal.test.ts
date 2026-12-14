import { describe, it, expect } from 'vitest'
import { preIssueRefusal, type PreIssueInput } from '@/lib/invoices/editor/pre-issue-refusal'
import { sellerAndPartiesRefusal } from '@/lib/invoices/issuable'

function input(overrides: Partial<PreIssueInput> = {}): PreIssueInput {
  return { documentType: 'invoice', dateLock: null, settingsUnknown: false, refusalCode: null, ...overrides }
}

describe('preIssueRefusal: what stops a send before a number is spent', () => {
  it('lets a send through when nothing refuses it', () => {
    expect(preIssueRefusal(input())).toBeNull()
  })

  it('names the date lock first, whatever else refuses', () => {
    expect(
      preIssueRefusal(input({ dateLock: 'locked_period', settingsUnknown: true, refusalCode: 'INVOICE_SEND_VAT_NUMBER_MISSING' })),
    ).toEqual({ kind: 'date_lock', lock: 'locked_period' })
    expect(preIssueRefusal(input({ dateLock: 'company_lock' }))).toEqual({ kind: 'date_lock', lock: 'company_lock' })
    expect(preIssueRefusal(input({ dateLock: 'closed_period' }))).toEqual({ kind: 'date_lock', lock: 'closed_period' })
  })

  it('reads the date lock of a faktura only: nothing else books at its send', () => {
    expect(preIssueRefusal(input({ documentType: 'proforma', dateLock: 'locked_period' }))).toBeNull()
  })

  it('waits for the settings before it can read the issue rules', () => {
    expect(preIssueRefusal(input({ settingsUnknown: true, refusalCode: 'INVOICE_SEND_VAT_NUMBER_MISSING' }))).toEqual({
      kind: 'settings_unknown',
    })
  })

  it('then the issue step refusal', () => {
    expect(preIssueRefusal(input({ refusalCode: 'INVOICE_SEND_BUYER_ADDRESS_MISSING' }))).toEqual({
      kind: 'refused',
      code: 'INVOICE_SEND_BUYER_ADDRESS_MISSING',
    })
  })
})

describe('sellerAndPartiesRefusal: the issue step codes, VAT number first', () => {
  it('names the missing VAT number before a missing address', () => {
    expect(sellerAndPartiesRefusal(false, 'buyer_missing')).toEqual({ code: 'INVOICE_SEND_VAT_NUMBER_MISSING' })
  })

  it('names the party without a name or address', () => {
    expect(sellerAndPartiesRefusal(true, 'seller_missing')).toEqual({ code: 'INVOICE_SEND_SELLER_ADDRESS_MISSING' })
    expect(sellerAndPartiesRefusal(true, 'buyer_missing')).toEqual({ code: 'INVOICE_SEND_BUYER_ADDRESS_MISSING' })
  })

  it('refuses nothing otherwise', () => {
    expect(sellerAndPartiesRefusal(true, 'ok')).toBeNull()
  })
})
