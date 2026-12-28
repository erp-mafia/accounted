import { describe, expect, it } from 'vitest'
import { makeInvoice } from '@/tests/helpers'
import { buildInvoiceCopyInitial } from '@/lib/invoices/copy-invoice'
import { buildInvoiceWritePayload } from '@/lib/invoices/editor-payload'
import { buildEditorPreviewRequest } from '@/lib/invoices/editor/preview-request'
import { CreateInvoiceSchema, InvoicePreviewSchema } from '@/lib/api/schemas'

/** What the editor sends and copies of the buyers who share a skattereduktion. */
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
const rows = [
  { name: 'Kim', personnummer: '19900101-2385', share: '33,33' },
  { name: 'Alex', personnummer: '199604102393', share: '66,67' },
]
const form = {
  customer_id: '11111111-1111-4111-8111-111111111111',
  document_type: 'invoice',
  invoice_date: '2026-12-01',
  due_date: '2026-12-31',
  currency: 'SEK',
  items: [item],
  deduction_personnummer: '198406012388',
  deduction_buyers: rows,
}
const options = { oreRounding: true, defaultDims: {} }

describe('the buyers in the editor payload', () => {
  it('replace the one number, and pass the schema the server saves by', () => {
    const body = JSON.parse(JSON.stringify(buildInvoiceWritePayload(form, options)))
    expect(body).not.toHaveProperty('deduction_personnummer')
    expect(CreateInvoiceSchema.parse(body).deduction_buyers).toEqual([
      { name: 'Kim', personnummer: '19900101-2385', share_percent: 33.33 },
      { name: 'Alex', personnummer: '199604102393', share_percent: 66.67 },
    ])
  })

  it('stay out when nobody shares or no line has a deduction', () => {
    const single: Record<string, unknown> = buildInvoiceWritePayload({ ...form, deduction_buyers: [] }, options)
    expect(single.deduction_buyers).toBeUndefined()
    expect(single.deduction_personnummer).toBe('198406012388')
    const plain: Record<string, unknown> = buildInvoiceWritePayload({ ...form, items: [{ ...item, deduction_type: null }] }, options)
    expect(plain.deduction_buyers).toBeUndefined()
  })

  it('preview half-filled: an empty row is no reason to refuse the preview', () => {
    const request = buildEditorPreviewRequest(
      { ...form, deduction_buyers: [rows[0], { name: '', personnummer: '', share: '' }] },
      { ...options, invoiceNumber: null },
    )
    const parsed = InvoicePreviewSchema.safeParse(JSON.parse(JSON.stringify(request)))
    expect(parsed.success && parsed.data.deduction_buyers).toHaveLength(2)
  })

  it('refuse a field the list does not have, rather than dropping it', () => {
    const body = JSON.parse(JSON.stringify(buildInvoiceWritePayload(form, options)))
    const parsed = CreateInvoiceSchema.safeParse({ ...body, deduction_buyers: [{ ...body.deduction_buyers[0], share: 50 }] })
    expect(parsed.success).toBe(false)
  })
})

describe('the buyers on a copied invoice', () => {
  it('keep who and how much, and no number', () => {
    const stored = [
      { id: 'b1', name: 'Kim', personnummer_encrypted: 'sealed', personnummer_last4: '2385', share_bp: 6000 },
      { id: 'b2', name: 'Alex', personnummer_encrypted: 'sealed', personnummer_last4: '2393', share_bp: 4000 },
    ]
    const copy = buildInvoiceCopyInitial(makeInvoice({ status: 'paid', deduction_buyers: stored, items: [] }) as never)
    expect(copy.deduction_buyers).toEqual([
      { name: 'Kim', personnummer: '', share: '60' },
      { name: 'Alex', personnummer: '', share: '40' },
    ])
  })
})
