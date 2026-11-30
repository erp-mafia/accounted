import { describe, expect, it } from 'vitest'
import { bulkSendFailureLines, bulkSendIds, summarizeBulkSend } from '../bulk-send'

const format = {
  amount: (total: number, currency: string) => `${total} ${currency}`,
  reason: (error: string) => `[${error}]`,
}

describe('bulkSendIds', () => {
  it('keeps strings once each, in the order given', () => {
    expect(bulkSendIds(['b', 'a', 'b', 3, '', null, 'c'])).toEqual(['b', 'a', 'c'])
    expect(bulkSendIds('a')).toEqual([])
  })
})

describe('summarizeBulkSend', () => {
  it('counts sent and failed rows', () => {
    expect(
      summarizeBulkSend([
        { invoice_id: 'a', status: 'sent' },
        { invoice_id: 'b', status: 'failed' },
        { invoice_id: 'c', status: 'sent' },
      ]),
    ).toEqual({ total: 3, sent: 2, failed: 1 })
  })
})

describe('bulkSendFailureLines', () => {
  const preview = {
    invoices: [
      { invoice_id: 'a', customer_name: 'Kund AB', total: 500, currency: 'SEK' },
      { invoice_id: 'b', customer_name: 'Annan AB', total: 1000, currency: 'EUR' },
    ],
  }

  it('names each failed draft by the customer and amount the approver saw, with the reason', () => {
    const lines = bulkSendFailureLines(
      preview,
      [
        { invoice_id: 'a', status: 'sent' },
        { invoice_id: 'b', status: 'failed', error: 'Kunden saknar e-postadress.' },
      ],
      format,
    )
    expect(lines).toEqual(['Annan AB, 1000 EUR: [Kunden saknar e-postadress.]'])
  })

  it('names at most three, and still says the reason for a row the preview lacks', () => {
    const results = ['x', 'y', 'z', 'w'].map((id) => ({ invoice_id: id, status: 'failed', error: 'fel' }))
    expect(bulkSendFailureLines(preview, results, format)).toEqual(['[fel]', '[fel]', '[fel]'])
  })

  it('reads nothing from a missing preview or result list', () => {
    expect(bulkSendFailureLines(null, undefined, format)).toEqual([])
  })
})
