import { describe, expect, it } from 'vitest'
import { CreateInvoiceSchema, InvoicePreviewSchema, UpdateInvoiceSchema } from '@/lib/api/schemas'
import { buildInvoiceWritePayload } from '@/lib/invoices/editor-payload'
import { buildEditorPreviewRequest } from '@/lib/invoices/editor/preview-request'
import { dropsOwnDeduction, ownDeductionField, ownDeductionPayload, typedOwnDeduction } from '@/lib/invoices/own-deduction-form'

/** The editor's field for a lower ROT or RUT: what it reads, sends and opens with. */
const item = {
  description: 'Takarbete',
  quantity: 10,
  unit: 'tim',
  unit_price: 1000,
  vat_rate: 25,
  deduction_type: 'rot' as const,
  work_type: 'BYGG',
  labor_hours: 10,
}
const form = {
  customer_id: '11111111-1111-4111-8111-111111111111',
  document_type: 'invoice',
  invoice_date: '2026-12-01',
  due_date: '2026-12-31',
  currency: 'SEK',
  items: [item],
  deduction_personnummer: '199001012385',
}
const options = { oreRounding: true, defaultDims: {} }
const sent = (over: object) => JSON.parse(JSON.stringify(buildInvoiceWritePayload({ ...form, ...over }, options)))

describe('typedOwnDeduction', () => {
  it.each([
    ['1200', 1200],
    [' 12 000 ', 12000],
    ['12\u00a0000', 12000],
    ['12,000', 12000],
    ['12.000', 12000],
    ['12 000 kr', 12000],
    ['12000,00', 12000],
    ['1 234 567', 1234567],
  ])('reads %j as whole kronor', (text, kronor) => {
    expect(typedOwnDeduction(text)).toBe(kronor)
  })

  it.each(['12,50', '1200,5', '12 00', 'abc', '-5', '12e3', '1,2,3'])('is no amount for %j', (text) => {
    expect(typedOwnDeduction(text)).toBeNaN()
  })

  it('is the full deduction for an empty field', () => {
    for (const text of ['', '   ', null, undefined]) expect(typedOwnDeduction(text)).toBeNull()
  })
})

describe('the amount in the editor payload', () => {
  it('passes the schema the server saves by, as a number', () => {
    const body = sent({ deduction_amount: '1 200' })
    expect(CreateInvoiceSchema.parse(body).deduction_amount).toBe(1200)
  })

  it('is null for an emptied field, which puts a draft back on the full deduction', () => {
    const body = sent({ deduction_amount: '' })
    expect(body.deduction_amount).toBeNull()
    expect(UpdateInvoiceSchema.parse(body).deduction_amount).toBeNull()
  })

  // Null is the full deduction: a mistyped amount must never become a larger claim.
  it('is refused by the server when it is not whole kronor, not read as the full deduction', () => {
    expect(ownDeductionPayload('12,50')).toBe(0)
    const body = sent({ deduction_amount: '12,50' })
    expect(CreateInvoiceSchema.safeParse(body).success).toBe(false)
    expect(UpdateInvoiceSchema.safeParse(body).success).toBe(false)
  })

  it('stays out when no line has a deduction', () => {
    expect(sent({ deduction_amount: '1200', items: [{ ...item, deduction_type: null }] })).not.toHaveProperty('deduction_amount')
  })

  it('previews half-typed: an amount the save refuses is no reason to refuse the preview', () => {
    for (const [typed, previewed] of [['1200', 1200], ['12,5', 0], ['99999999', 99999999]] as const) {
      const request = buildEditorPreviewRequest({ ...form, deduction_amount: typed }, { ...options, invoiceNumber: null })
      const parsed = InvoicePreviewSchema.safeParse(JSON.parse(JSON.stringify(request)))
      expect(parsed.success && parsed.data.deduction_amount).toBe(previewed)
    }
  })
})

describe('ownDeductionField', () => {
  it('opens a draft with the amount stated for it, and empty with the full deduction', () => {
    expect(ownDeductionField({ deduction_own_amount: 1200 })).toBe('1200')
    expect(ownDeductionField({ deduction_own_amount: null })).toBe('')
    expect(ownDeductionField({})).toBe('')
  })
})

describe('dropsOwnDeduction', () => {
  it('drops the amount with the customer it was about', () => {
    expect(dropsOwnDeduction('cust-a', 'cust-b')).toBe(true)
    // Taken off first and another one picked after.
    expect(dropsOwnDeduction('cust-a', '')).toBe(true)
  })

  it('keeps it for the same customer, and for the first one picked', () => {
    expect(dropsOwnDeduction('cust-a', 'cust-a')).toBe(false)
    expect(dropsOwnDeduction(null, 'cust-a')).toBe(false)
    expect(dropsOwnDeduction(null, '')).toBe(false)
  })
})
