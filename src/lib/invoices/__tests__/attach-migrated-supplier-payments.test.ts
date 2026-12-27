/**
 * A migrated supplier invoice that arrived paid is tied to the verifikat that
 * paid it: the one that ends with the invoice's own Fortnox number and debits
 * its total. The books are rows here, so every read is the code's own; the
 * RPC that writes the row has a pg-real suite of its own.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'

vi.mock('../attach-settlement-voucher', () => ({ attachSupplierInvoiceSettlementVoucher: vi.fn() }))

import { attachSupplierInvoiceSettlementVoucher } from '../attach-settlement-voucher'
import { attachMigratedSupplierPayments } from '../attach-migrated-supplier-payments'

const COMPANY = 'company-1'
const attach = vi.mocked(attachSupplierInvoiceSettlementVoucher)

type Row = Record<string, unknown>
const invoice = (over: Row = {}): Row => ({
  id: 'si-1', company_id: COMPANY, status: 'paid', currency: 'SEK', is_credit_note: false,
  fortnox_number: '487', total: 1000, invoice_date: '2026-03-01', registration_journal_entry_id: 'je-reg', ...over,
})
const entry = (id: string, description: string, over: Row = {}): Row => ({
  id, description, company_id: COMPANY, mailed_file: false, status: 'posted', entry_date: '2026-03-30', ...over,
})
let seq = 0
const line = (entryId: string, account: string, debit: number, credit = 0): Row => ({
  id: `line-${++seq}`, journal_entry_id: entryId, account_number: account, debit_amount: debit, credit_amount: credit,
})
const registration = [entry('je-reg', 'Levfakt Leverantör AB (487)')]
const registrationLines = [line('je-reg', '2440', 0, 1000), line('je-reg', '5410', 1000)]
const payment = [entry('je-pay', 'Levbet Leverantör AB (487)')]
const paymentLines = [line('je-pay', '2440', 1000), line('je-pay', '1930', 0, 1000)]

const books = (tables: Record<string, Row[]> = {}) => {
  const db = createRowsMockSupabase({
    supplier_invoices: [invoice()],
    supplier_invoice_payments: [],
    imported_entries: [...registration, ...payment],
    transactions: [],
    transaction_voucher_links: [],
    payment_match_log: [],
    journal_entry_lines: [...registrationLines, ...paymentLines],
    ...tables,
  })
  return db.supabase
}

const run = (supabase: unknown, options: { invoiceIds?: string[]; dryRun?: boolean } = {}) =>
  attachMigratedSupplierPayments({ supabase: supabase as never, companyId: COMPANY, userId: 'user-1', ...options })

describe('attachMigratedSupplierPayments', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    attach.mockResolvedValue({ ok: true } as never)
  })

  it('ties a paid invoice to the verifikat that ends with its number and debits its total', async () => {
    const result = await run(books())

    expect(result).toMatchObject({ scanned: 1, attached: 1, unmatched: 0,
      links: [{ supplier_invoice_id: 'si-1', journal_entry_id: 'je-pay', amount: 1000 }] })
    expect(attach).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      companyId: COMPANY, userId: 'user-1', supplierInvoiceId: 'si-1', journalEntryId: 'je-pay',
      dryRun: false, linkBasis: 'import_carried_over',
    }))
  })

  it('ties a payment the owner made privately: 2440 against 2893, no bank account', async () => {
    const result = await run(books({ journal_entry_lines: [...registrationLines, line('je-pay', '2440', 1000), line('je-pay', '2893', 0, 1000)] }))
    expect(result.attached).toBe(1)
  })

  it('ties a payment with a bank fee and öresavrundning on the same verifikat', async () => {
    const result = await run(books({ journal_entry_lines: [...registrationLines, line('je-pay', '2440', 1000), line('je-pay', '6570', 5),
      line('je-pay', '3740', 0, 0.4), line('je-pay', '1930', 0, 1004.6)] }))
    expect(result.attached).toBe(1)
  })

  it('judges the pair by the same rules in a dry run', async () => {
    await run(books(), { dryRun: true })
    expect(attach).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ dryRun: true }))
  })

  it('leaves out a customer payment that ends with the same number', async () => {
    const result = await run(books({
      imported_entries: [...registration, ...payment, entry('je-customer', 'Kundbet Kund AB (487)')],
      journal_entry_lines: [...registrationLines, ...paymentLines, line('je-customer', '1930', 1000), line('je-customer', '1510', 0, 1000)],
    }))
    expect(result.links).toMatchObject([{ journal_entry_id: 'je-pay' }])
  })

  it.each([
    ['the amount is another', { journal_entry_lines: [...registrationLines, line('je-pay', '2440', 600), line('je-pay', '1930', 0, 600)] }],
    ['it is dated before the invoice, from a number series that started over', { imported_entries: [...registration, entry('je-pay', 'Levbet Leverantör AB (487)', { entry_date: '2022-05-30' })] }],
    ['it takes the purchase back and pays nothing', { imported_entries: [...registration, entry('je-pay', 'Kreditering (487)')],
      journal_entry_lines: [...registrationLines, line('je-pay', '2440', 1000), line('je-pay', '5410', 0, 800), line('je-pay', '2641', 0, 200)] }],
    ['it writes the debt off and no money left', { journal_entry_lines: [...registrationLines, line('je-pay', '2440', 1000), line('je-pay', '3740', 0, 1000)] }],
    ['two verifikat pay it', {
      imported_entries: [...registration, ...payment, entry('je-pay-2', 'Levbet Leverantör AB (487)')],
      journal_entry_lines: [...registrationLines, ...paymentLines, line('je-pay-2', '2440', 1000)],
    }],
    ['the payment was taken back by another verifikat', {
      imported_entries: [...registration, ...payment, entry('je-back', 'Levbet Leverantör AB (487)')],
      journal_entry_lines: [...registrationLines, ...paymentLines, line('je-back', '2440', 0, 1000)],
    }],
    ['the verifikat names a longer number', { imported_entries: [...registration, entry('je-pay', 'Levbet Leverantör AB (1487)')] }],
    ['the number stands inside the text, not last', { imported_entries: [...registration, entry('je-pay', 'Levbet (487) Leverantör AB')] }],
    ['the verifikat is reversed', { imported_entries: [...registration, entry('je-pay', 'Levbet Leverantör AB (487)', { status: 'reversed' })] }],
    ['the verifikat came in a mailed SIE file, not from the previous system', { imported_entries: [...registration, entry('je-pay', 'Levbet Leverantör AB (487)', { mailed_file: true })] }],
    ["the verifikat is another company's", { imported_entries: [...registration, entry('je-pay', 'Levbet Leverantör AB (487)', { company_id: 'company-2' })] }],
  ] as [string, Record<string, Row[]>][])('writes nothing when %s', async (_case, tables) => {
    const result = await run(books(tables))
    expect(attach).not.toHaveBeenCalled()
    expect(result).toMatchObject({ scanned: 1, attached: 0, unmatched: 1, links: [] })
  })

  it.each([
    ['is open', { status: 'overdue' }],
    ['is a credit note', { is_credit_note: true }],
    ['is in another currency', { currency: 'EUR' }],
    ['has no Fortnox number', { fortnox_number: null }],
    ['has a number that is not digits', { fortnox_number: '4%7' }],
    ['is for nothing', { total: 0 }],
    ['has no linked registration, so nothing tells its verifikat apart', { registration_journal_entry_id: null }],
    ["is another company's", { company_id: 'company-2' }],
  ] as [string, Row][])('does not read an invoice that %s', async (_case, over) => {
    const result = await run(books({ supplier_invoices: [invoice(over)] }))
    expect(result.scanned).toBe(0)
    expect(attach).not.toHaveBeenCalled()
  })

  it('leaves an invoice that already has a payment row alone, so a second run writes nothing', async () => {
    const result = await run(books({ supplier_invoice_payments: [{ id: 'p-1', company_id: COMPANY, supplier_invoice_id: 'si-1' }] }))
    expect(result.scanned).toBe(0)
    expect(attach).not.toHaveBeenCalled()
  })

  it('reads only the invoices of the batch it is given', async () => {
    const result = await run(books({ supplier_invoices: [invoice(), invoice({ id: 'si-2', fortnox_number: '488' })] }), { invoiceIds: ['si-2'] })
    expect(result).toMatchObject({ scanned: 1, unmatched: 1 })
  })

  it('leaves a pair a person has dismissed for the bank row of the verifikat', async () => {
    const result = await run(books({
      transactions: [{ id: 'tx-1', company_id: COMPANY, journal_entry_id: 'je-pay' }],
      payment_match_log: [{ id: 'log-1', company_id: COMPANY, transaction_id: 'tx-1', supplier_invoice_id: 'si-1',
        action: 'suggestion_cleared', previous_state: { potential_supplier_invoice_id: 'si-1' } }],
    }))
    expect(attach).not.toHaveBeenCalled()
    expect(result).toMatchObject({ attached: 0, dismissed: 1 })
  })

  it('counts a refusal by its code and goes on with the next invoice', async () => {
    attach.mockResolvedValueOnce({ ok: false, code: 'ATTACH_SI_SETTLEMENT_CUTOFF_ALREADY_POSTED' } as never)
    const result = await run(books({
      supplier_invoices: [invoice(), invoice({ id: 'si-2', fortnox_number: '488', registration_journal_entry_id: 'je-reg-2' })],
      imported_entries: [...registration, ...payment, entry('je-pay-2', 'Levbet Annan AB (488)')],
      journal_entry_lines: [...registrationLines, ...paymentLines, line('je-pay-2', '2440', 1000), line('je-pay-2', '1930', 0, 1000)],
    }))
    expect(result).toMatchObject({ scanned: 2, attached: 1, refused: { ATTACH_SI_SETTLEMENT_CUTOFF_ALREADY_POSTED: 1 },
      links: [{ supplier_invoice_id: 'si-2', journal_entry_id: 'je-pay-2' }] })
  })

  it('fails when the database does not answer a write, so the caller tries again, once the other pairs are tied', async () => {
    attach.mockResolvedValueOnce({ ok: false, code: 'ATTACH_SI_SETTLEMENT_DB_ERROR', details: { reason: 'statement timeout' } } as never)
    await expect(run(books({
      supplier_invoices: [invoice(), invoice({ id: 'si-2', fortnox_number: '488', registration_journal_entry_id: 'je-reg-2' })],
      imported_entries: [...registration, ...payment, entry('je-pay-2', 'Levbet Annan AB (488)')],
      journal_entry_lines: [...registrationLines, ...paymentLines, line('je-pay-2', '2440', 1000), line('je-pay-2', '1930', 0, 1000)],
    }))).rejects.toThrow('statement timeout')
    expect(attach.mock.calls.map(([, pair]) => pair.supplierInvoiceId)).toEqual(['si-1', 'si-2'])
  })
})
