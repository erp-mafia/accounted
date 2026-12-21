import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * withInvoiceReadFields: the amount to pay, the payment reference and the
 * reminders of each invoice, read side by side and merged into the row in
 * the order the three used to be applied one after another.
 */

const order: string[] = []
let release: Array<() => void> = []
const held = (name: string) =>
  new Promise<void>((resolve) => {
    order.push(`start:${name}`)
    release.push(() => {
      order.push(`end:${name}`)
      resolve()
    })
  })

vi.mock('@/lib/invoices/amount-to-pay-fields', () => ({
  withAmountToPay: async (_s: unknown, _c: string, rows: Array<{ total: number }>) => {
    await held('amount')
    return rows.map((row) => ({ ...row, amount_to_pay: row.total, ore_rounding_amount: 0 }))
  },
}))
vi.mock('@/lib/invoices/payment-reference-fields', () => ({
  withPaymentReference: async (_s: unknown, _c: string, rows: Array<{ invoice_number: string }>) => {
    await held('reference')
    return rows.map((row) => ({ ...row, payment_reference: `OCR${row.invoice_number}`, payment_reference_type: 'ocr' }))
  },
}))
vi.mock('@/lib/invoices/reminder-fields', () => ({
  withInvoiceReminders: async (_s: unknown, _c: string, rows: Array<{ id: string }>) => {
    await held('reminders')
    return rows.map((row) => ({ ...row, reminder_level: null, reminder_sent_at: null, reminder_count: row.id === 'a' ? 0 : 1 }))
  },
}))

const { withInvoiceReadFields } = await import('../read-fields')

beforeEach(() => {
  order.length = 0
  release = []
})

const rows = [
  { id: 'a', invoice_number: '101', total: 100, currency: 'SEK', status: 'sent' },
  { id: 'b', invoice_number: '102', total: 250, currency: 'SEK', status: 'paid' },
]

describe('withInvoiceReadFields', () => {
  it('starts the three reads before any of them answers', async () => {
    const read = withInvoiceReadFields({} as never, 'company-1', rows)
    await vi.waitFor(() => expect(release).toHaveLength(3))
    expect(order).toEqual(['start:amount', 'start:reference', 'start:reminders'])
    for (const r of release.reverse()) r()
    await read
  })

  it('merges the fields in the order they were applied one after another', async () => {
    const read = withInvoiceReadFields({} as never, 'company-1', rows)
    await vi.waitFor(() => expect(release).toHaveLength(3))
    for (const r of release) r()
    const out = await read
    expect(out).toEqual([
      { ...rows[0], amount_to_pay: 100, ore_rounding_amount: 0, payment_reference: 'OCR101', payment_reference_type: 'ocr', reminder_level: null, reminder_sent_at: null, reminder_count: 0 },
      { ...rows[1], amount_to_pay: 250, ore_rounding_amount: 0, payment_reference: 'OCR102', payment_reference_type: 'ocr', reminder_level: null, reminder_sent_at: null, reminder_count: 1 },
    ])
    expect(Object.keys(out[0])).toEqual([
      'id', 'invoice_number', 'total', 'currency', 'status',
      'amount_to_pay', 'ore_rounding_amount', 'payment_reference', 'payment_reference_type',
      'reminder_level', 'reminder_sent_at', 'reminder_count',
    ])
  })
})
