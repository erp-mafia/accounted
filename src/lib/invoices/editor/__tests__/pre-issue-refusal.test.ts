import { describe, it, expect } from 'vitest'
import {
  preIssueRefusal,
  preIssueRefusalText,
  savedDraftPreIssueRefusal,
  type PreIssueInput,
} from '@/lib/invoices/editor/pre-issue-refusal'
import { sellerAndPartiesRefusal } from '@/lib/invoices/issuable'
import { makeCompanySettings, makeFiscalPeriod, makeInvoice } from '@/tests/helpers'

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

describe('savedDraftPreIssueRefusal: the checks off a saved draft, before any number is taken', () => {
  const settings = makeCompanySettings({ bankgiro: '123-4567', vat_registered: true, vat_number: 'SE556677889901' })
  const draft = makeInvoice({ status: 'draft', invoice_number: null, invoice_date: '2024-06-15', total: 1250 })
  const open = [makeFiscalPeriod({ period_start: '2024-01-01', period_end: '2024-12-31' })]

  it('lets an ordinary draft through', () => {
    expect(savedDraftPreIssueRefusal({ invoice: draft, settings, periods: open })).toBeNull()
  })

  it('refuses a date in a locked period or before the lock date, where the send books', () => {
    const locked = [makeFiscalPeriod({ period_start: '2024-01-01', period_end: '2024-12-31', locked_at: '2025-01-10T00:00:00Z' })]
    expect(savedDraftPreIssueRefusal({ invoice: draft, settings, periods: locked })).toEqual({ kind: 'date_lock', lock: 'locked_period' })
    const lockDate = makeCompanySettings({ ...settings, bookkeeping_locked_through: '2024-06-30' })
    expect(savedDraftPreIssueRefusal({ invoice: draft, settings: lockDate, periods: open })).toEqual({ kind: 'date_lock', lock: 'company_lock' })
  })

  it('reads no date lock where nothing books at the send (kontantmetoden, deferred booking)', () => {
    const locked = [makeFiscalPeriod({ period_start: '2024-01-01', period_end: '2024-12-31', locked_at: '2025-01-10T00:00:00Z' })]
    const cash = makeCompanySettings({ ...settings, accounting_method: 'cash' })
    const deferred = makeCompanySettings({ ...settings, defer_invoice_booking: true })
    expect(savedDraftPreIssueRefusal({ invoice: draft, settings: cash, periods: locked })).toBeNull()
    expect(savedDraftPreIssueRefusal({ invoice: draft, settings: deferred, periods: locked })).toBeNull()
  })

  it('waits for the settings', () => {
    expect(savedDraftPreIssueRefusal({ invoice: draft, settings: null, periods: open })).toEqual({ kind: 'settings_unknown' })
  })

  it('gives the issue step its say: a missing VAT number, a missing payment account', () => {
    const noVatNumber = makeCompanySettings({ ...settings, vat_number: null })
    expect(savedDraftPreIssueRefusal({ invoice: draft, settings: noVatNumber, periods: open })).toEqual({
      kind: 'refused',
      code: 'INVOICE_SEND_VAT_NUMBER_MISSING',
    })
    const noAccount = makeCompanySettings({
      ...settings,
      bankgiro: null,
      plusgiro: null,
      iban: null,
      bank_name: null,
      clearing_number: null,
      account_number: null,
    })
    expect(savedDraftPreIssueRefusal({ invoice: draft, settings: noAccount, periods: open })).toEqual({
      kind: 'refused',
      code: 'INVOICE_SEND_PAYMENT_ACCOUNT_MISSING',
    })
  })
})

describe('preIssueRefusalText: the editor sentences', () => {
  const words = {
    shell: (key: string) => `shell:${key}`,
    editor: (key: string) => `editor:${key}`,
    code: (code: string) => `code:${code}`,
  }

  it('says a date lock as the editor status line does', () => {
    expect(preIssueRefusalText({ kind: 'date_lock', lock: 'closed_period' }, words)).toEqual({
      title: 'shell:toast_cannot_send_title',
      message: 'shell:status_date_closed_period',
    })
  })

  it('says unloaded settings as the editor toast does', () => {
    expect(preIssueRefusalText({ kind: 'settings_unknown' }, words)).toEqual({
      title: 'editor:review_company_missing_title',
      message: 'editor:review_company_missing_description',
    })
  })

  it('says an issue refusal by its code', () => {
    expect(preIssueRefusalText({ kind: 'refused', code: 'INVOICE_SEND_BUYER_ADDRESS_MISSING' }, words)).toEqual({
      title: 'shell:toast_cannot_send_title',
      message: 'code:INVOICE_SEND_BUYER_ADDRESS_MISSING',
    })
  })

  it('with a fix asked for, names it: the date, and the VAT number in the status line sentence', () => {
    expect(preIssueRefusalText({ kind: 'date_lock', lock: 'locked_period' }, words, { withFix: true })).toEqual({
      title: 'shell:toast_cannot_send_title',
      message: 'shell:status_date_locked_period',
      fix: 'date',
    })
    expect(preIssueRefusalText({ kind: 'refused', code: 'INVOICE_SEND_VAT_NUMBER_MISSING' }, words, { withFix: true })).toEqual({
      title: 'shell:toast_cannot_send_title',
      message: 'shell:status_seller_vat_missing',
      fix: 'seller_vat',
    })
    // Without a place for a link the VAT refusal keeps its full sentence, which names where to add it.
    expect(preIssueRefusalText({ kind: 'refused', code: 'INVOICE_SEND_VAT_NUMBER_MISSING' }, words)).toEqual({
      title: 'shell:toast_cannot_send_title',
      message: 'code:INVOICE_SEND_VAT_NUMBER_MISSING',
    })
  })
})
