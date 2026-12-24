/**
 * Unit tests for findInvoiceMatchSuggestion, the invoice-match intercept
 * shared by the dashboard categorize route and the v1 :categorize /
 * batch-categorize routes. The currency-band behaviour is covered end to end
 * through the dashboard route in
 * app/api/transactions/[id]/categorize/__tests__/suggestion-band-currency.test.ts;
 * this pins the gates (which mappings are intercepted, the override) and the
 * returned code + candidate shape.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import { findInvoiceMatchSuggestion } from '../invoice-match-suggestion'

const log: Logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => log,
}

const supplierPayment = {
  date: '2026-05-12',
  amount: -1250,
  currency: 'SEK',
  amount_sek: null,
  exchange_rate: null,
  merchant_name: 'Kontorsbolaget',
  description: 'Kontorsbolaget',
}
const openSupplierInvoice = {
  id: 'si-1',
  supplier_invoice_number: 'F-100',
  invoice_date: '2026-04-30',
  remaining_amount: 1250,
  total: 1250,
  currency: 'SEK',
  total_sek: 1250,
  exchange_rate: null,
  supplier: { name: 'Kontorsbolaget AB' },
}

let mock: ReturnType<typeof createTableMockSupabase>

beforeEach(() => {
  vi.clearAllMocks()
  mock = createTableMockSupabase()
  mock.setTable('suppliers', { data: [{ id: 'sup-1' }] })
  mock.setTable('supplier_invoices', { data: [openSupplierInvoice] })
})

const supabase = () => mock.supabase as unknown as SupabaseClient

describe('findInvoiceMatchSuggestion', () => {
  it('returns TX_CATEGORIZE_SUGGEST_SI_MATCH with the open supplier invoice for a plain 244x payment', async () => {
    const suggestion = await findInvoiceMatchSuggestion(
      supabase(),
      'company-1',
      { transaction: supplierPayment, debitAccount: '2440', creditAccount: '1930', isBusiness: true },
      log,
    )

    expect(suggestion).toEqual({
      code: 'TX_CATEGORIZE_SUGGEST_SI_MATCH',
      details: {
        candidates: [
          {
            supplier_invoice_id: 'si-1',
            invoice_number: 'F-100',
            invoice_date: '2026-04-30',
            remaining_amount: 1250,
            currency: 'SEK',
            supplier_name: 'Kontorsbolaget AB',
          },
        ],
      },
    })
  })

  it('returns null and queries nothing when confirm_no_match overrides the intercept', async () => {
    const suggestion = await findInvoiceMatchSuggestion(
      supabase(),
      'company-1',
      {
        transaction: supplierPayment,
        debitAccount: '2440',
        creditAccount: '1930',
        isBusiness: true,
        confirmNoMatch: true,
      },
      log,
    )

    expect(suggestion).toBeNull()
    expect(mock.supabase.from).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith('supplier-invoice match suggestion bypassed', expect.anything())
  })

  it.each([
    ['an ordinary expense account', { debitAccount: '6110', creditAccount: '1930', isBusiness: true }],
    ['a 244x debit against a non-cash credit', { debitAccount: '2440', creditAccount: '2893', isBusiness: true }],
    ['a private marking', { debitAccount: '2440', creditAccount: '1930', isBusiness: false }],
  ])('does not intercept %s', async (_label, mapping) => {
    const suggestion = await findInvoiceMatchSuggestion(
      supabase(),
      'company-1',
      { transaction: supplierPayment, ...mapping },
      log,
    )

    expect(suggestion).toBeNull()
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('returns null when no open supplier invoice matches the amount', async () => {
    mock.setTable('supplier_invoices', { data: [{ ...openSupplierInvoice, remaining_amount: 9000, total: 9000, total_sek: 9000 }] })

    const suggestion = await findInvoiceMatchSuggestion(
      supabase(),
      'company-1',
      { transaction: supplierPayment, debitAccount: '2440', creditAccount: '1930', isBusiness: true },
      log,
    )

    expect(suggestion).toBeNull()
  })

  it('returns TX_CATEGORIZE_SUGGEST_CI_MATCH for a plain 151x receipt an unpaid customer invoice covers', async () => {
    mock.setTable('customers', { data: [{ id: 'cust-1' }] })
    mock.setTable('invoices', {
      data: [
        {
          id: 'inv-1',
          invoice_number: '1001',
          invoice_date: '2026-04-12',
          due_date: '2026-05-12',
          remaining_amount: 5000,
          total: 5000,
          currency: 'SEK',
          total_sek: 5000,
          exchange_rate: null,
          customer: { name: 'Kund AB' },
        },
      ],
    })

    const suggestion = await findInvoiceMatchSuggestion(
      supabase(),
      'company-1',
      {
        transaction: { ...supplierPayment, amount: 5000, merchant_name: 'Kund AB', description: 'Kund AB' },
        debitAccount: '1930',
        creditAccount: '1510',
        isBusiness: true,
      },
      log,
    )

    expect(suggestion).toEqual({
      code: 'TX_CATEGORIZE_SUGGEST_CI_MATCH',
      details: {
        candidates: [
          {
            invoice_id: 'inv-1',
            invoice_number: '1001',
            invoice_date: '2026-04-12',
            remaining_amount: 5000,
            currency: 'SEK',
            customer_name: 'Kund AB',
            match_reason: 'name_amount_fuzzy',
          },
        ],
      },
    })
  })

  it("names a self-billed invoice by the customer's number", async () => {
    mock.setTable('customers', { data: [{ id: 'cust-1' }] })
    mock.setTable('invoices', {
      data: [{
        id: 'inv-1', invoice_number: null, external_invoice_number: 'S2263', invoice_date: '2026-04-12', due_date: '2026-05-12',
        remaining_amount: 5000, total: 5000, currency: 'SEK', total_sek: 5000, exchange_rate: null, customer: { name: 'Kund AB' },
      }],
    })

    const suggestion = await findInvoiceMatchSuggestion(
      supabase(),
      'company-1',
      {
        transaction: { ...supplierPayment, amount: 5000, merchant_name: 'Kund AB', description: 'Kund AB' },
        debitAccount: '1930',
        creditAccount: '1510',
        isBusiness: true,
      },
      log,
    )

    expect(suggestion).toMatchObject({ details: { candidates: [{ invoice_id: 'inv-1', invoice_number: 'S2263' }] } })
  })

  it("names an invoice by Bankgirot's length-digit OCR, but never over an invoice the reference names by its number", async () => {
    mock.setTable('customers', { data: [] })
    const openInvoice = (id: string, invoice_number: string) => ({
      id,
      invoice_number,
      invoice_date: '2026-04-12',
      due_date: '2026-05-12',
      remaining_amount: 5000,
      total: 5000,
      currency: 'SEK',
      total_sek: 5000,
      exchange_rate: null,
      customer: { name: 'Kund AB' },
    })
    const receipt = {
      transaction: { ...supplierPayment, amount: 5000, merchant_name: null, description: 'Bankgiro inbetalning', reference: '31658' },
      debitAccount: '1930',
      creditAccount: '1510',
      isBusiness: true,
    }
    const reasons = async () => {
      const suggestion = await findInvoiceMatchSuggestion(supabase(), 'company-1', receipt, log)
      const candidates = (suggestion?.details as { candidates: { invoice_id: string; match_reason: string }[] }).candidates
      return candidates.map((c) => [c.invoice_id, c.match_reason])
    }

    // 316 + length digit 5 + check digit 8.
    mock.setTable('invoices', { data: [openInvoice('inv-316', '316')] })
    expect(await reasons()).toEqual([['inv-316', 'ocr_exact']])

    // 31658 is also invoice 31658's own number: that reading stands alone.
    mock.setTable('invoices', { data: [openInvoice('inv-316', '316'), openInvoice('inv-31658', '31658')] })
    expect(await reasons()).toEqual([['inv-31658', 'ocr_exact']])
  })

  describe('a read that fails is no "nothing matches": the plain booking is not let through', () => {
    const timeout = { error: { code: '57014', message: 'canceling statement due to statement timeout' } }
    const plainSupplierPayment = { transaction: supplierPayment, debitAccount: '2440', creditAccount: '1930', isBusiness: true }

    it('throws when the suppliers cannot be read', async () => {
      mock.setTable('suppliers', timeout)
      await expect(findInvoiceMatchSuggestion(supabase(), 'company-1', plainSupplierPayment, log)).rejects.toThrow(/statement timeout/)
    })

    it('throws when the open supplier invoices cannot be read', async () => {
      mock.setTable('supplier_invoices', timeout)
      await expect(findInvoiceMatchSuggestion(supabase(), 'company-1', plainSupplierPayment, log)).rejects.toThrow(/statement timeout/)
    })

    it('throws when the open customer invoices cannot be read', async () => {
      mock.setTable('customers', { data: [{ id: 'cust-1' }] })
      mock.setTable('invoices', timeout)
      const receipt = {
        transaction: { ...supplierPayment, amount: 5000, reference: '31658' },
        debitAccount: '1930',
        creditAccount: '1510',
        isBusiness: true,
      }
      await expect(findInvoiceMatchSuggestion(supabase(), 'company-1', receipt, log)).rejects.toThrow(/statement timeout/)
    })
  })
})
