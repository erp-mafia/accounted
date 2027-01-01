import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { paymentUnderlagByEntry, supplierInvoiceUnderlagDocument } from '../payment-underlag'

const COMPANY = 'company-1'

/** A current, unstruck document on a verifikat. */
const doc = (id: string, journalEntryId: string, createdAt: string, companyId = COMPANY) => ({
  id,
  company_id: companyId,
  journal_entry_id: journalEntryId,
  is_current_version: true,
  link_struck_at: null,
  created_at: createdAt,
})

describe('paymentUnderlagByEntry', () => {
  it('hands each payment verifikat the underlag of the invoices it pays, through both payment links', async () => {
    const { supabase } = createRowsMockSupabase({
      document_attachments: [
        doc('contract', 'je-reg-1', '2026-12-03T08:00:00Z'),
        doc('later-page', 'je-reg-1', '2026-12-04T08:00:00Z'),
        doc('own-file', 'je-reg-2', '2026-12-03T08:00:00Z'),
        doc('floating-reg-doc', 'je-reg-3', '2026-12-03T08:00:00Z'),
      ],
      supplier_invoices: [
        // No file of its own: the first document on its registration verifikat.
        { id: 'si-1', company_id: COMPANY, document_id: null, document: null, registration_journal_entry_id: 'je-reg-1', payment_journal_entry_id: 'je-pay-1' },
        // Its own anchored file, whatever else the registration holds.
        { id: 'si-2', company_id: COMPANY, document_id: 'own-file', document: { journal_entry_id: 'je-reg-2' }, registration_journal_entry_id: 'je-reg-2', payment_journal_entry_id: 'je-pay-1' },
        // Its own file floats (no verifikat): the registration's document instead.
        { id: 'si-3', company_id: COMPANY, document_id: 'floating', document: { journal_entry_id: null }, registration_journal_entry_id: 'je-reg-3', payment_journal_entry_id: null },
        // Another company's invoice on the same verifikat id is never read.
        { id: 'si-x', company_id: 'company-2', document_id: null, document: null, registration_journal_entry_id: 'je-reg-1', payment_journal_entry_id: 'je-pay-3' },
      ],
      supplier_invoice_payments: [
        {
          id: 'sip-1',
          company_id: COMPANY,
          journal_entry_id: 'je-pay-2',
          supplier_invoice: { id: 'si-3', document_id: 'floating', document: { journal_entry_id: null }, registration_journal_entry_id: 'je-reg-3' },
        },
      ],
    })

    const byEntry = await paymentUnderlagByEntry(supabase as unknown as SupabaseClient, COMPANY, [
      'je-pay-1',
      'je-pay-2',
      'je-pay-3',
      'je-pays-nothing',
      'je-pay-1',
    ])

    expect(byEntry.get('je-pay-1')).toEqual(new Set(['contract', 'own-file']))
    expect(byEntry.get('je-pay-2')).toEqual(new Set(['floating-reg-doc']))
    expect(byEntry.has('je-pay-3')).toBe(false)
    expect(byEntry.has('je-pays-nothing')).toBe(false)
  })

  it('leaves out a payment whose invoice has no underlag anywhere', async () => {
    const { supabase } = createRowsMockSupabase({
      document_attachments: [],
      supplier_invoices: [
        { id: 'si-1', company_id: COMPANY, document_id: null, document: null, registration_journal_entry_id: null, payment_journal_entry_id: 'je-pay-1' },
      ],
      supplier_invoice_payments: [],
    })

    const byEntry = await paymentUnderlagByEntry(supabase as unknown as SupabaseClient, COMPANY, ['je-pay-1'])

    expect(byEntry.size).toBe(0)
  })

  it('reads nothing for no ids', async () => {
    const { supabase, calls } = createTableMockSupabase({})
    const byEntry = await paymentUnderlagByEntry(supabase as unknown as SupabaseClient, COMPANY, [])
    expect(byEntry.size).toBe(0)
    expect(calls).toEqual([])
  })

  it('throws the first read error', async () => {
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: null, error: { message: 'boom' } },
      supplier_invoice_payments: { data: [] },
    })
    await expect(
      paymentUnderlagByEntry(supabase as unknown as SupabaseClient, COMPANY, ['je-pay-1']),
    ).rejects.toThrow('boom')
  })
})

describe('supplierInvoiceUnderlagDocument', () => {
  const documents = [
    doc('later-page', 'je-reg', '2026-12-04T08:00:00Z'),
    doc('invoice-file', 'je-reg', '2026-12-03T08:00:00Z'),
    { ...doc('replaced', 'je-reg', '2026-12-01T08:00:00Z'), is_current_version: false },
    { ...doc('struck', 'je-reg', '2026-12-02T08:00:00Z'), link_struck_at: '2026-12-05T08:00:00Z' },
    { ...doc('empty', 'je-reg', '2026-12-02T09:00:00Z'), file_size_bytes: 0 },
    doc('foreign', 'je-other', '2026-12-01T08:00:00Z', 'company-2'),
  ]

  it.each([
    ['its own file, whatever the verifikat holds', { document_id: 'own', registration_journal_entry_id: 'je-reg' }, 'own'],
    ['the first current file on its registration verifikat when it has none', { document_id: null, registration_journal_entry_id: 'je-reg' }, 'invoice-file'],
    ['nothing when neither has one', { document_id: null, registration_journal_entry_id: 'je-empty' }, null],
    ["nothing from another company's verifikat", { document_id: null, registration_journal_entry_id: 'je-other' }, null],
    ['nothing before it is booked', { document_id: null, registration_journal_entry_id: null }, null],
  ])('is %s', async (_case, invoice, expected) => {
    const { supabase } = createRowsMockSupabase({ document_attachments: documents })
    expect(await supplierInvoiceUnderlagDocument(supabase as unknown as SupabaseClient, COMPANY, invoice)).toBe(expected)
  })

  it('keeps showing the invoice when its file is replaced after an attachment came', async () => {
    const { supabase } = createRowsMockSupabase({
      document_attachments: [
        { ...doc('invoice-v1', 'je-reg', '2026-12-01T08:00:00Z'), is_current_version: false },
        doc('attachment', 'je-reg', '2026-12-02T08:00:00Z'),
        { ...doc('invoice-v2', 'je-reg', '2026-12-05T08:00:00Z'), original_id: 'invoice-v1' },
      ],
    })
    const invoice = { document_id: null, registration_journal_entry_id: 'je-reg' }
    expect(await supplierInvoiceUnderlagDocument(supabase as unknown as SupabaseClient, COMPANY, invoice)).toBe('invoice-v2')
  })

  it('reads nothing for an invoice with its own file', async () => {
    const { supabase, calls } = createTableMockSupabase({})
    await supplierInvoiceUnderlagDocument(supabase as unknown as SupabaseClient, COMPANY, { document_id: 'own', registration_journal_entry_id: 'je-reg' })
    expect(calls).toEqual([])
  })
})
