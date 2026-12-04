import { describe, expect, it } from 'vitest'
import { selfBilledFromReading } from '../self-billed-reading'

/**
 * A självfaktura the customer issued in the company's name, as the Inkorg
 * reads it: the company is the seller, so the seller block is emptied and
 * the reading says sellerIsOwnCompany (lib/documents/inbox-extraction).
 */
function reading(overrides: Record<string, unknown> = {}) {
  return {
    documentKind: 'other',
    sellerIsOwnCompany: true,
    supplier: { name: null, orgNumber: null, vatNumber: null, address: null, bankgiro: null, plusgiro: null, iban: null, bic: null },
    invoice: { invoiceNumber: 'SF-2026-0412', invoiceDate: '2026-11-20', dueDate: '2026-12-20', paymentReference: null, currency: 'SEK' },
    lineItems: [
      { description: 'Konsulttjänster november, 10 timmar', quantity: 10, unitPrice: 100, lineTotal: 1000, vatRate: 25, accountSuggestion: null },
    ],
    totals: { subtotal: 1000, vatAmount: 250, total: 1250 },
    vatBreakdown: [{ rate: 25, base: 1000, amount: 250 }],
    ...overrides,
  }
}

const UPLOADED = '2026-11-23T10:15:00Z'
const REGISTERED = { vatRegistered: true }

describe('selfBilledFromReading', () => {
  it('opens on the number, dates, currency and one row per moms sats read off the document', () => {
    expect(selfBilledFromReading({ extracted_data: reading(), created_at: UPLOADED }, REGISTERED)).toEqual({
      external_invoice_number: 'SF-2026-0412',
      invoice_date: '2026-11-20',
      due_date: '2026-12-20',
      received_date: '2026-11-23',
      currency: 'SEK',
      rows: [{ description: 'Konsulttjänster november, 10 timmar', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 25 }],
    })
  })

  it('gives a row per sats, never a row per read line, on the net the document states', () => {
    const values = selfBilledFromReading({
      extracted_data: reading({
        lineItems: [
          { description: 'Konsulttjänster', quantity: 8, unitPrice: 100, lineTotal: 800, vatRate: 25, accountSuggestion: null },
          { description: 'Resor', quantity: 1, unitPrice: 200, lineTotal: 200, vatRate: 25, accountSuggestion: null },
          { description: 'Kursmaterial', quantity: 1, unitPrice: 100, lineTotal: 100, vatRate: 6, accountSuggestion: null },
        ],
        totals: { subtotal: 1100, vatAmount: 256, total: 1356 },
        vatBreakdown: [{ rate: 25, base: 1000, amount: 250 }, { rate: 6, base: 100, amount: 6 }],
      }),
      created_at: UPLOADED,
    }, REGISTERED)
    expect(values.rows).toEqual([
      { description: 'Konsulttjänster', quantity: 1, unit: 'st', unit_price: 1000, vat_rate: 25 },
      { description: 'Kursmaterial', quantity: 1, unit: 'st', unit_price: 100, vat_rate: 6 },
    ])
  })

  it('takes the day the document came in as the Stockholm day, a mailed one by its mail', () => {
    // 23:30 UTC on 23 November is 00:30 on the 24th in Stockholm.
    expect(selfBilledFromReading({ extracted_data: reading(), created_at: '2026-11-23T23:30:00Z' }, REGISTERED).received_date).toBe('2026-11-24')
    expect(
      selfBilledFromReading({ extracted_data: reading(), email_received_at: '2026-11-21T08:00:00Z', created_at: UPLOADED }, REGISTERED).received_date,
    ).toBe('2026-11-21')
  })

  it('reads a date written the Swedish way, and leaves one it cannot read to the form', () => {
    const values = selfBilledFromReading({
      extracted_data: reading({ invoice: { invoiceNumber: ' SF-7 ', invoiceDate: '20.11.2026', dueDate: 'snarast', paymentReference: null, currency: 'SEK' } }),
      created_at: UPLOADED,
    }, REGISTERED)
    expect(values.external_invoice_number).toBe('SF-7')
    expect(values.invoice_date).toBe('2026-11-20')
    expect(values.due_date).toBeNull()
  })

  it('keeps a currency the invoices take, and falls back to SEK for one they do not', () => {
    const inEuro = (currency: string) =>
      selfBilledFromReading({
        extracted_data: reading({ invoice: { invoiceNumber: '1', invoiceDate: '2026-11-20', dueDate: null, paymentReference: null, currency } }),
        created_at: UPLOADED,
      }, REGISTERED).currency
    expect(inEuro('eur')).toBe('EUR')
    expect(inEuro('XBT')).toBe('SEK')
  })

  it('a company that is not momsregistrerad charges no moms: the row is the gross at 0 %', () => {
    const values = selfBilledFromReading({ extracted_data: reading(), created_at: UPLOADED }, { vatRegistered: false })
    expect(values.rows).toEqual([{ description: 'Konsulttjänster november, 10 timmar', quantity: 1, unit: 'st', unit_price: 1250, vat_rate: 0 }])
  })

  it('opens empty where nothing was read, with the arrival day and SEK', () => {
    expect(selfBilledFromReading({ extracted_data: null, created_at: UPLOADED }, REGISTERED)).toEqual({
      external_invoice_number: '',
      invoice_date: null,
      due_date: null,
      received_date: '2026-11-23',
      currency: 'SEK',
      rows: [],
    })
  })
})
