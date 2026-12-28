/**
 * The one invoice render entry point (lib/invoices/render-invoice-pdf.ts):
 * the payee is applied before the QR is resolved, the resolved code reaches
 * the template as ONE image (PNG with a 4-module quiet zone, or a vector
 * path for the bank-app code), and a document that asks for no payment gets
 * none.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import QRCode from 'qrcode'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { encryptPersonnummer } from '@/lib/salary/personnummer'
import type { CompanySettings, Currency, Invoice, InvoicePaymentAccount } from '@/types'

const mocks = vi.hoisted(() => ({
  renderToBuffer: vi.fn(),
  InvoicePDF: vi.fn(),
  prepare: vi.fn(),
}))

vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: (...args: unknown[]) => mocks.renderToBuffer(...args),
}))

vi.mock('@/lib/invoices/pdf-template', () => ({
  InvoicePDF: (...args: unknown[]) => mocks.InvoicePDF(...args),
}))

// The real payee resolution, without the logo fetch and font registration.
vi.mock('@/lib/invoices/pdf-render-helpers', async () => {
  const { companyWithInvoicePaymentAccount, assertInvoicePaymentAccountForRender } = await import(
    '@/lib/cash-accounts/invoice-payment-accounts'
  )
  return {
    prepareInvoicePdfRender: (
      company: CompanySettings,
      currency: Currency,
      options: { paymentAccountRequired?: boolean; payee?: Partial<InvoicePaymentAccount> | null },
    ) => {
      mocks.prepare(company, currency, options)
      if (options.paymentAccountRequired !== false) {
        assertInvoicePaymentAccountForRender(company, currency, options.payee ?? null)
      }
      return Promise.resolve({
        branding: { fontFamily: 'Helvetica' },
        company: companyWithInvoicePaymentAccount(company, currency, options.payee ?? null),
      })
    },
  }
})

import { buildInvoicePaymentQrImage, countPdfPages, renderInvoiceDocument, renderInvoicePdfBuffer } from '@/lib/invoices/render-invoice-pdf'

const queued = createQueuedMockSupabase()
const db = queued.supabase as unknown as SupabaseClient

const company = (overrides: Partial<CompanySettings> = {}) =>
  makeCompanySettings({
    company_name: 'Testbolaget AB',
    org_number: '5566778899',
    bankgiro: '5050-1055',
    swish: '1234567890',
    invoice_show_swish: true,
    invoice_qr_mode: 'auto',
    ...overrides,
  })

const sentInvoice = (overrides: Parameters<typeof makeInvoice>[0] = {}) =>
  makeInvoice({ status: 'sent', invoice_number: '10234', ...overrides })

function templateProps(): Record<string, unknown> {
  const call = mocks.InvoicePDF.mock.calls.at(-1)
  if (!call) throw new Error('InvoicePDF was not called')
  return call[0] as Record<string, unknown>
}

beforeEach(() => {
  vi.clearAllMocks()
  queued.reset()
  mocks.renderToBuffer.mockResolvedValue(Buffer.from('%PDF-'))
  mocks.InvoicePDF.mockReturnValue('pdf-element')
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('renderInvoicePdfBuffer', () => {
  it('renders through InvoicePDF with the payee-applied company and returns the buffer', async () => {
    const result = await renderInvoicePdfBuffer({
      supabase: db,
      companyId: 'company-1',
      invoice: sentInvoice(),
      customer: makeCustomer(),
      items: [],
      company: company(),
    })
    expect(result.buffer.toString()).toBe('%PDF-')
    expect(mocks.renderToBuffer).toHaveBeenCalledWith('pdf-element')
    expect(templateProps()).toMatchObject({
      company: expect.objectContaining({ bankgiro: '5050-1055' }),
      branding: { fontFamily: 'Helvetica' },
    })
  })

  it('draws the bank-app code as a vector path with its caption for a business customer', async () => {
    const result = await renderInvoicePdfBuffer({
      supabase: db,
      companyId: 'company-1',
      invoice: sentInvoice(),
      customer: makeCustomer({ customer_type: 'swedish_business' }),
      items: [],
      company: company(),
    })
    expect(result.paymentQr.kind).toBe('bank_app')
    const qr = templateProps().paymentQr as { kind: string; caption: string; vector?: { path: string; size: number } }
    expect(qr.kind).toBe('bank_app')
    expect(qr.caption).toBe('Skanna med din bankapp')
    expect(qr.vector?.path).toMatch(/^M\d+ \d+h\d+v1h-\d+z/)
    expect(qr.vector?.size).toBeGreaterThan(21)
  })

  it('draws Swish for a private customer as a PNG with a 4-module quiet zone', async () => {
    const toDataURL = vi.spyOn(QRCode, 'toDataURL')
    const result = await renderInvoicePdfBuffer({
      supabase: db,
      companyId: 'company-1',
      invoice: sentInvoice(),
      customer: makeCustomer({ customer_type: 'individual' }),
      items: [],
      company: company(),
    })
    expect(result.paymentQr).toMatchObject({ kind: 'swish', payload: 'C1234567890;12500.00;10234;0' })
    expect(toDataURL).toHaveBeenCalledWith('C1234567890;12500.00;10234;0', expect.objectContaining({ margin: 4 }))
    expect(templateProps().paymentQr).toMatchObject({
      kind: 'swish',
      caption: 'Skanna för att betala med Swish',
      imageDataUrl: expect.stringMatching(/^data:image\/png;base64,/),
    })
  })

  it('resolves the code from the invoice\'s own frozen payee, not the company default', async () => {
    const payee: InvoicePaymentAccount = {
      bank_name: null,
      clearing_number: null,
      account_number: null,
      bankgiro: null,
      plusgiro: null,
      swish: null,
      iban: 'SE4550000000058398257466',
      bic: 'ESSESESS',
      bank_code: null,
      foreign_account_number: null,
    }
    const result = await renderInvoicePdfBuffer({
      supabase: db,
      companyId: 'company-1',
      invoice: sentInvoice({ payment_details: payee }),
      customer: makeCustomer(),
      items: [],
      company: company(),
    })
    expect(mocks.prepare).toHaveBeenCalledWith(expect.anything(), 'SEK', expect.objectContaining({ payee }))
    // The printed payee has no giro and no Swish: no code, whatever the company default holds.
    expect(result.paymentQr).toEqual({ kind: null, mode: 'auto', reason: 'no_printed_giro' })
    expect(templateProps().paymentQr).toBeNull()
  })

  it('draws no code for a frozen payee that is only a bank account, never the company\'s bankgiro (crm#1191)', async () => {
    const payee: InvoicePaymentAccount = {
      bank_name: 'Handelsbanken',
      clearing_number: '6000',
      account_number: '658159712',
      bankgiro: null,
      plusgiro: null,
      swish: null,
      iban: null,
      bic: null,
      bank_code: null,
      foreign_account_number: null,
    }
    const result = await renderInvoicePdfBuffer({
      supabase: db,
      companyId: 'company-1',
      invoice: sentInvoice({ payment_details: payee }),
      customer: makeCustomer({ customer_type: 'swedish_business' }),
      items: [],
      company: company(),
    })
    // The payee's account decides, not the company's bankgiro: a code must pay where the page says.
    expect(result.paymentQr).toEqual({ kind: null, mode: 'auto', reason: 'bank_account_only' })
    expect(templateProps().paymentQr).toBeNull()
  })

  it('honours the invoice QR mode', async () => {
    const result = await renderInvoicePdfBuffer({
      supabase: db,
      companyId: 'company-1',
      invoice: sentInvoice({ qr_mode: 'none' }),
      customer: makeCustomer(),
      items: [],
      company: company(),
    })
    expect(result.paymentQr).toEqual({ kind: null, mode: 'none', reason: 'mode_none' })
    expect(templateProps().paymentQr).toBeNull()
  })

  it('passes no pay-again code on a paid re-render (the betalningsbekräftelse)', async () => {
    const result = await renderInvoicePdfBuffer({
      supabase: db,
      companyId: 'company-1',
      invoice: sentInvoice({ status: 'paid', paid_amount: 12500, remaining_amount: 0, payment_link_url: 'https://pay.example.test/x' }),
      customer: makeCustomer({ customer_type: 'individual' }),
      items: [],
      company: company(),
    })
    expect(result.paymentQr).toMatchObject({ kind: null, reason: 'not_payable' })
    expect(templateProps().paymentQr).toBeNull()
  })

  it('requires a payee for a real invoice and not for a credit note by default', async () => {
    await renderInvoicePdfBuffer({ supabase: db, companyId: 'company-1', invoice: sentInvoice(), customer: makeCustomer(), items: [], company: company() })
    expect(mocks.prepare).toHaveBeenLastCalledWith(
      expect.anything(),
      'SEK',
      expect.objectContaining({ paymentAccountRequired: true }),
    )
    await renderInvoicePdfBuffer({
      supabase: db,
      companyId: 'company-1',
      invoice: sentInvoice({ credited_invoice_id: 'inv-orig' }),
      customer: makeCustomer(),
      items: [],
      company: company(),
    })
    expect(mocks.prepare).toHaveBeenLastCalledWith(
      expect.anything(),
      'SEK',
      expect.objectContaining({ paymentAccountRequired: false }),
    )
  })

  it('forwards preview mode, language and the credit reference to the template', async () => {
    await renderInvoicePdfBuffer({
      supabase: db,
      companyId: 'company-1',
      invoice: sentInvoice(),
      customer: makeCustomer({ language: 'sv' }),
      items: [],
      company: company(),
      isPreview: true,
      language: 'en',
      originalInvoiceNumber: 'F-1001',
    })
    expect(templateProps()).toMatchObject({ isPreview: true, language: 'en', originalInvoiceNumber: 'F-1001' })
    expect((templateProps().paymentQr as { caption: string }).caption).toBe('Scan with your banking app')
  })

  it('hands the template the invoice\'s project, its name read from the register, when the company prints it', async () => {
    queued.enqueue({ data: { id: 'dim-6' } })
    queued.enqueue({ data: { name: 'Villa Ekbacken' } })
    // Read through the v1 column lists, which leave company_id out: the
    // register is read in the company the caller names.
    const { company_id: _omitted, ...withoutCompany } = sentInvoice({ default_dimensions: { '6': 'P-100' } })
    await renderInvoicePdfBuffer({
      supabase: db,
      companyId: 'company-7',
      invoice: withoutCompany as Invoice,
      customer: makeCustomer(),
      items: [],
      company: company({ invoice_show_project: true }),
    })
    expect(templateProps().project).toEqual({ code: 'P-100', name: 'Villa Ekbacken' })
    expect(queued.findCall('dimensions', 'eq')).toEqual(['company_id', 'company-7'])
    expect(queued.findCall('dimension_values', 'eq')).toEqual(['company_id', 'company-7'])
  })

  it('reads no register and hands no project while the setting is off', async () => {
    await renderInvoicePdfBuffer({
      supabase: db,
      companyId: 'company-1',
      invoice: sentInvoice({ default_dimensions: { '6': 'P-100' } }),
      customer: makeCustomer(),
      items: [],
      company: company(),
    })
    expect(templateProps().project).toBeNull()
    expect(queued.supabase.from).not.toHaveBeenCalled()
  })
})

describe('buildInvoicePaymentQrImage', () => {
  it('renders no code when the payload cannot be encoded', async () => {
    vi.spyOn(QRCode, 'toDataURL').mockRejectedValueOnce(new Error('too long'))
    const image = await buildInvoicePaymentQrImage({
      kind: 'payment_link',
      mode: 'payment_link',
      caption: 'Skanna för att betala online',
      payload: 'https://pay.example.test/x',
      amount: 100,
    })
    expect(image).toBeNull()
  })

  it('is null when the resolver chose none', async () => {
    expect(await buildInvoicePaymentQrImage({ kind: null, mode: 'auto', reason: 'nothing_due' })).toBeNull()
  })
})

describe('countPdfPages', () => {
  it('counts the page objects, not the page tree root', () => {
    const pdf = Buffer.from(
      '%PDF-1.3\n1 0 obj\n<<\n/Type /Pages\n/Count 3\n>>\nendobj\n'
      + '2 0 obj\n<<\n/Type /Page\n/Parent 1 0 R\n>>\nendobj\n'
      + '3 0 obj\n<<\n/Type/Page\n/Parent 1 0 R\n>>\nendobj\n'
      + '4 0 obj\n<<\n/Type /Page\n/Parent 1 0 R\n>>\nendobj\n',
      'latin1',
    )
    expect(countPdfPages(pdf)).toBe(3)
    expect(countPdfPages(Buffer.from('not a pdf'))).toBe(0)
  })

  it('is returned with every render, so the editor can show it', async () => {
    mocks.renderToBuffer.mockResolvedValue(Buffer.from('<< /Type /Pages >> << /Type /Page >> << /Type /Page >>', 'latin1'))
    const result = await renderInvoicePdfBuffer({
      supabase: db,
      companyId: 'company-1',
      invoice: sentInvoice(),
      customer: makeCustomer(),
      items: [],
      company: company(),
    })
    expect(result.pageCount).toBe(2)
  })
})

describe('renderInvoiceDocument: the payment area stays on the summary page', () => {
  type Placement = { finePrintCanFollow?: boolean; summaryPage?: number; paymentAreaPage?: number }
  const props = () => ({ invoice: sentInvoice(), customer: makeCustomer(), items: [], company: company() })

  /** A template whose layout, as react-pdf would record it, is given per render. */
  function laidOut(...renders: Array<Placement & { pdf: string }>) {
    renders.forEach(({ pdf, ...placed }) => {
      mocks.InvoicePDF.mockImplementationOnce((p: { placement?: Placement }) => {
        Object.assign(p.placement ?? {}, placed)
        return pdf
      })
    })
    mocks.renderToBuffer.mockImplementation((element: string) => Promise.resolve(Buffer.from(element)))
  }

  it('renders once when the payment area is on the summary page', async () => {
    laidOut({ pdf: 'one', finePrintCanFollow: true, summaryPage: 1, paymentAreaPage: 1 })
    const result = await renderInvoiceDocument(props())
    expect(result.buffer.toString()).toBe('one')
    expect(result.paymentAreaPage).toBeUndefined()
    expect(mocks.InvoicePDF).toHaveBeenCalledTimes(1)
  })

  it('renders once when the fine print travels with the payment area, wherever that lands', async () => {
    laidOut({ pdf: 'short', finePrintCanFollow: false, summaryPage: 1, paymentAreaPage: 2 })
    expect((await renderInvoiceDocument(props())).buffer.toString()).toBe('short')
    expect(mocks.InvoicePDF).toHaveBeenCalledTimes(1)
  })

  it('keeps the payment area on the summary page and moves a long fine print after it', async () => {
    laidOut(
      { pdf: 'pushed', finePrintCanFollow: true, summaryPage: 1, paymentAreaPage: 2 },
      { pdf: 'moved', finePrintCanFollow: true, summaryPage: 1, paymentAreaPage: 1 },
    )
    const result = await renderInvoiceDocument(props())
    expect(result).toEqual({ buffer: Buffer.from('moved'), paymentAreaPage: 1 })
    expect(templateProps()).toMatchObject({ paymentAreaPage: 1 })
  })

  it('keeps the first render when the summary ends too low to hold the payment area', async () => {
    laidOut(
      { pdf: 'pushed', finePrintCanFollow: true, summaryPage: 1, paymentAreaPage: 2 },
      { pdf: 'moved', finePrintCanFollow: true, summaryPage: 1, paymentAreaPage: 2 },
    )
    const result = await renderInvoiceDocument(props())
    expect(result).toEqual({ buffer: Buffer.from('pushed') })
  })
})

describe('buyers who share the skattereduktion', () => {
  const rot = { line_type: 'product', deduction_type: 'rot', work_type: 'BYGG', line_total: 10000, vat_amount: 2500, deduction_amount: 3750 }
  const buyer = (name: string, number: string) => ({
    id: name,
    name,
    personnummer_encrypted: encryptPersonnummer(number),
    personnummer_last4: number.slice(-4),
    share_bp: null,
  })
  const render = (invoice: Invoice) =>
    renderInvoicePdfBuffer({ supabase: db, companyId: 'company-1', invoice, customer: makeCustomer(), items: [rot] as never, company: company() })

  it('are read for an invoice whose caller did not select them, and reach the template masked', async () => {
    queued.enqueue({ data: { deduction_buyers: [buyer('Kim', '199001012385'), buyer('Alex', '199604102393')] } })
    const { deduction_buyers: _none, ...row } = sentInvoice({ deduction_total: 3750, deduction_personnummer_encrypted: null, deduction_personnummer_last4: null })
    await render(row as Invoice)
    const { invoice } = templateProps() as { invoice: { deduction_buyer_rows: unknown } }
    expect(invoice.deduction_buyer_rows).toEqual([
      expect.objectContaining({ name: 'Kim', personnummer_masked: '19900101-XXXX', amount: 1875 }),
      expect.objectContaining({ name: 'Alex', personnummer_masked: '19960410-XXXX', amount: 1875 }),
    ])
  })

  it('cost an invoice with one buyer no read and no row', async () => {
    await render(sentInvoice({ deduction_total: 3750, deduction_personnummer_encrypted: 'sealed', deduction_personnummer_last4: '2385' }))
    const { invoice } = templateProps() as { invoice: { deduction_buyer_rows?: unknown } }
    expect(invoice.deduction_buyer_rows ?? null).toBeNull()
    expect(queued.findCalls('invoices', 'select').flat().join()).not.toContain('deduction_buyers')
  })
})

describe('what the customer paid', () => {
  const paid = (overrides: Parameters<typeof makeInvoice>[0] = {}) =>
    sentInvoice({ id: 'inv-1', status: 'paid', total: 687.5, paid_amount: 687.5, remaining_amount: 0, ...overrides })
  const render = (invoice: Parameters<typeof renderInvoicePdfBuffer>[0]['invoice']) =>
    renderInvoicePdfBuffer({ supabase: db, companyId: 'company-1', invoice, customer: makeCustomer(), items: [], company: company() })
  const payment = { id: 'pay-1', amount: 687.5, currency: 'SEK', journal_entry_id: 'je-1' }

  it("reaches the page: the payment's öre are read from its verifikat", async () => {
    queued.enqueueMany([
      { data: [payment] },
      { data: [{ entry_id: 'je-1' }] },
      {
        data: {
          status: 'posted',
          source_type: 'invoice_cash_payment',
          source_id: 'inv-1',
          lines: [
            { account_number: '1930', debit_amount: 688, credit_amount: 0, sort_order: 0 },
            { account_number: '3001', debit_amount: 0, credit_amount: 550, sort_order: 1 },
            { account_number: '2611', debit_amount: 0, credit_amount: 137.5, sort_order: 2 },
            { account_number: '3740', debit_amount: 0, credit_amount: 0.5, sort_order: 3 },
          ],
        },
      },
    ])
    await render(paid())
    expect(templateProps().invoice).toMatchObject({ paid_amount: 687.5, payment_ore: 0.5 })
  })

  it('costs a caller that has read it, and an unpaid invoice, no read', async () => {
    await render({ ...paid(), payment_ore: 0.5 })
    expect(templateProps().invoice).toMatchObject({ payment_ore: 0.5 })
    await render(sentInvoice())
    expect(queued.supabase.from).not.toHaveBeenCalled()
  })

  it('stops the render when it cannot be read, so no PDF states another amount', async () => {
    queued.enqueue({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    await expect(render(paid())).rejects.toMatchObject({ code: '57014' })
    expect(mocks.InvoicePDF).not.toHaveBeenCalled()
  })
})
