/** The approval card's note when a proposal goes past a duplicate warning. */
import { describe, expect, it } from 'vitest'
import type { BookedDuplicateCandidate } from '@/lib/transactions/booking-duplicate-detection'
import type { DuplicatePaymentCandidate } from '@/lib/invoices/duplicate-payment-candidates'
import {
  skippedBookingDuplicateNote,
  skippedBulkDuplicateNote,
  skippedPaymentDuplicateNote,
  skippedRefundDuplicateNote,
} from '../skipped-duplicate-note'

const booked = (over: Partial<BookedDuplicateCandidate> = {}) => ({
  transaction_id: null, journal_entry_id: 'je-1', voucher_label: 'A142', entry_date: '2026-06-01', description: null,
  amount: -11500, account_number: '1930', currency: null, amount_in_currency: null, amount_verified: true, unverified_reason: null,
  ...over,
}) as BookedDuplicateCandidate
const bankRow = (over: Partial<DuplicatePaymentCandidate> = {}) => ({
  id: 'tx-1', date: '2026-06-01', amount: 12500, currency: 'SEK', description: null, merchant_name: null, reference: null,
  journal_entry_id: null, match_reason: 'ocr_exact', match_confidence: 0.99, ...over,
}) as DuplicatePaymentCandidate
/** Intl writes no-break spaces between thousands. */
const plain = (text: string) => text.replace(/\u00a0/g, ' ')

describe('skipped duplicate notes', () => {
  it('names the verifikat a booking goes past', () => {
    expect(plain(skippedBookingDuplicateNote({ found: [booked()], unread: false }, 'SEK'))).toBe(
      'Varningen för dubbel bokföring hoppas över: verifikat A142 (2026-06-01) bokför redan 11 500,00 kr på bankkontot. ' +
        'Godkänn bara om transaktionen är en annan affärshändelse.',
    )
  })

  it('names the tax the skattekonto already books', () => {
    const tax = { ...booked({ amount: 3000 }), skattekonto: { tax_account: '2710', skattekonto_account: '1630' } }
    expect(plain(skippedBookingDuplicateNote({ found: [tax], unread: false }, 'SEK'))).toContain(
      'verifikat A142 (2026-06-01) bokför redan 3 000,00 kr på 2710 mot skattekontot samma månad',
    )
  })

  it('says the check is skipped when it found nothing, and when it could not be made', () => {
    expect(skippedBookingDuplicateNote({ found: [], unread: false }, 'SEK')).toBe(
      'Kontrollen mot dubbel bokföring görs inte när du godkänner. Den hittade inget när förslaget skapades.',
    )
    expect(skippedPaymentDuplicateNote({ found: [], unread: true })).toBe(
      'Kontrollen mot dubbel betalning görs inte när du godkänner, och den kunde inte göras när förslaget skapades. ' +
        'Kontrollera att betalningen inte redan är bokförd.',
    )
  })

  it('counts the rows of a bulk booking and names at most three verifikat', () => {
    const found = ['A1', 'A2', 'A3', 'A4', 'A5'].map((label) => booked({ voucher_label: label }))
    expect(skippedBulkDuplicateNote({ found, unread: true }, 12)).toBe(
      'Varningen för dubbel bokföring hoppas över för 5 av 12 transaktioner, som redan kan vara bokförda på ' +
        'verifikat A1 (2026-06-01), verifikat A2 (2026-06-01), verifikat A3 (2026-06-01) och 2 till. ' +
        'Alla transaktioner kunde inte kontrolleras. Godkänn bara om de är andra affärshändelser.',
    )
  })

  it('names the bank row a payment goes past, in its own currency', () => {
    expect(plain(skippedPaymentDuplicateNote({ found: [bankRow(), bankRow({ amount: 100, currency: 'EUR', journal_entry_id: 'je-2' })], unread: false }))).toBe(
      'Varningen för dubbel betalning hoppas över: banktransaktionerna 2026-06-01 på 12 500 kr (inte bokförd) och ' +
        '2026-06-01 på 100 € (redan bokförd) ser ut att vara samma betalning. Godkänn bara om det här är en annan betalning.',
    )
  })

  it('says why the amount of a bank row that paid several invoices differs', () => {
    expect(plain(skippedPaymentDuplicateNote({ found: [bankRow({ amount: 45000, match_reason: 'aggregate_exact', aggregate_invoice_numbers: ['064', '065'] })], unread: false }))).toBe(
      'Varningen för dubbel betalning hoppas över: banktransaktionen 2026-06-01 på 45 000 kr (inte bokförd) ' +
        'täcker exakt den här fakturan tillsammans med fakturorna 064 och 065. Godkänn bara om det här är en annan betalning.',
    )
    // Each bank row with its own other invoices, never the rows' invoices together.
    const two = [
      bankRow({ amount: 300, match_reason: 'aggregate_exact', aggregate_invoice_numbers: ['064'] }),
      bankRow({ amount: 400, match_reason: 'aggregate_exact', aggregate_invoice_numbers: ['065'] }),
    ]
    expect(plain(skippedPaymentDuplicateNote({ found: two, unread: false }))).toBe(
      'Varningen för dubbel betalning hoppas över: banktransaktionen 2026-06-01 på 300 kr (inte bokförd) täcker exakt den här fakturan tillsammans med faktura 064 och ' +
        '2026-06-01 på 400 kr (inte bokförd) täcker exakt den här fakturan tillsammans med faktura 065. Godkänn bara om det här är en annan betalning.',
    )
  })

  it('names the verifikat a refund goes past', () => {
    expect(
      skippedRefundDuplicateNote({ found: [{ journal_entry_id: 'je-1', entry_date: '2026-10-19', voucher: 'A1077', source_type: 'bank_transaction' }], unread: false }),
    ).toBe(
      'Varningen för dubbel återbetalning hoppas över: verifikat A1077 (2026-10-19) ser redan ut att bokföra återbetalningen. ' +
        'Godkänn bara om det här är en annan återbetalning.',
    )
  })
})
