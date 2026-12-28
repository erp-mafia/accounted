import { describe, expect, it, vi } from 'vitest'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { linkPaymentToInvoiceStep, paymentUnderlagOnInvoices } from '../voucher-open-invoice-warning'

const COMPANY = 'company-1'
const log = { warn: vi.fn() } as never

const line = (account_number: string, debit_amount: number, credit_amount: number) => ({
  account_number,
  debit_amount,
  credit_amount,
})
const twoRows = [line('2440', 480, 0), line('2893', 0, 480)]

const covers = (kind: 'customer' | 'supplier', ...ids: string[]): VoucherWarning[] => [
  { code: 'OPEN_INVOICE_COVERS_POSTING', message_sv: '', message_en: '', details: { invoices: ids.map((id) => ({ kind, id })) } },
]

const invoice = (
  id: string,
  registration: string | null,
  own: { document_id: string; anchor: string | null } | null = null,
  company = COMPANY,
) => ({
  id,
  company_id: company,
  document_id: own?.document_id ?? null,
  document: own ? { journal_entry_id: own.anchor } : null,
  registration_journal_entry_id: registration,
})

const file = (id: string, entry: string, more: Record<string, unknown> = {}) => ({
  id,
  company_id: COMPANY,
  journal_entry_id: entry,
  is_current_version: true,
  link_struck_at: null,
  created_at: '2026-12-01T08:00:00Z',
  ...more,
})

const ask = (rows: Record<string, Record<string, unknown>[]>, warnings: VoucherWarning[], lines: unknown[] = twoRows) => {
  const { supabase } = createRowsMockSupabase(rows)
  return paymentUnderlagOnInvoices(supabase as never, COMPANY, { lines, warnings }, log)
}

describe('paymentUnderlagOnInvoices', () => {
  it("finds the underlag in the supplier invoice's own file and on its registration verifikat", async () => {
    const rows = {
      supplier_invoices: [invoice('own', null, { document_id: 'd-1', anchor: 'je-1' }), invoice('on-registration', 'je-2')],
      document_attachments: [file('d-2', 'je-2')],
    }

    expect(await ask(rows, covers('supplier', 'own'))).toEqual({ kind: 'supplier', invoice_ids: ['own'] })
    expect(await ask(rows, covers('supplier', 'on-registration'))).toEqual({ kind: 'supplier', invoice_ids: ['on-registration'] })
    expect(await ask(rows, covers('supplier', 'own', 'on-registration'))).toEqual({
      kind: 'supplier',
      invoice_ids: ['own', 'on-registration'],
    })
  })

  it.each([
    ['has no file', invoice('si', 'je-1'), []],
    ['has a file that no verifikat holds', invoice('si', null, { document_id: 'd-1', anchor: null }), []],
    [
      'has only a struck document on its registration',
      invoice('si', 'je-1'),
      [file('d-1', 'je-1', { link_struck_at: '2026-12-02T08:00:00Z' })],
    ],
    ["is another company's", invoice('si', null, { document_id: 'd-1', anchor: 'je-1' }, 'company-2'), []],
  ])('keeps the warning when the invoice %s', async (_what, row, documents) => {
    expect(await ask({ supplier_invoices: [row], document_attachments: documents }, covers('supplier', 'si'))).toBeNull()
  })

  it('keeps the warning when one of several invoices with the same amount left has no file', async () => {
    const rows = {
      supplier_invoices: [invoice('own', null, { document_id: 'd-1', anchor: 'je-1' }), invoice('bare', 'je-2')],
      document_attachments: [],
    }

    expect(await ask(rows, covers('supplier', 'own', 'bare'))).toBeNull()
  })

  it('takes an owed customer invoice as the underlag of its payment', async () => {
    expect(await ask({}, covers('customer', 'inv-1'))).toEqual({ kind: 'customer', invoice_ids: ['inv-1'] })
  })

  it('keeps the warning for a verifikat with a row of its own, and for one that settles no invoice', async () => {
    const rows = { supplier_invoices: [invoice('own', null, { document_id: 'd-1', anchor: 'je-1' })], document_attachments: [] }
    const withFee = [line('2440', 480, 0), line('6570', 20, 0), line('1930', 0, 500)]

    expect(await ask(rows, covers('supplier', 'own'), withFee)).toBeNull()
    expect(await ask(rows, [])).toBeNull()
  })

  it('keeps the warning when the invoice cannot be read', async () => {
    const { supabase } = createTableMockSupabase({ supplier_invoices: { data: null, error: { message: 'timeout' } } })

    expect(
      await paymentUnderlagOnInvoices(supabase as never, COMPANY, { lines: twoRows, warnings: covers('supplier', 'own') }, log),
    ).toBeNull()
  })
})

describe('linkPaymentToInvoiceStep', () => {
  it('names the link tool of the invoice, with its id when there is only one', () => {
    expect(linkPaymentToInvoiceStep({ kind: 'supplier', invoice_ids: ['si-1'] })).toMatchObject({
      tool: 'gnubok_link_supplier_invoice_to_voucher',
      args: { supplier_invoice_id: 'si-1' },
    })
    expect(linkPaymentToInvoiceStep({ kind: 'customer', invoice_ids: ['inv-1'] })).toMatchObject({
      tool: 'gnubok_link_invoice_to_voucher',
      args: { invoice_id: 'inv-1' },
    })
    expect(linkPaymentToInvoiceStep({ kind: 'supplier', invoice_ids: ['a', 'b'] })).not.toHaveProperty('args')
  })
})
