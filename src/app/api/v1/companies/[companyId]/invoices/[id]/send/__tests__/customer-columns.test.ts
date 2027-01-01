/**
 * POST /api/v1/companies/:companyId/invoices/:id/send names the invoice and
 * customer columns it reads, where every other door that renders an invoice
 * reads the whole row. A column that the PDF or the email reads and this route
 * does not name is printed as if the invoice or the customer had none.
 *
 * The real templates, on the row as PostgREST answers it: the named columns
 * and no others.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  validateApiKey: async () => ({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['invoices:write'],
    mode: 'live',
  }),
  createServiceClientNoCookies: vi.fn(),
}))
vi.mock('@/lib/usage/free-email', () => import('@/tests/free-email-fake'))
vi.mock('@/lib/email/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/service')>()),
  getEmailService: async () => ({ isConfigured: () => true }),
}))
const sendTrackedInvoiceEmail = vi.hoisted(() => vi.fn())
vi.mock('@/lib/invoices/invoice-deliveries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-deliveries')>()),
  reserveInvoiceDelivery: async () => 'delivery-1',
  sendTrackedInvoiceEmail,
}))
// The draft was not saved again meanwhile (invoice-as-read.test.ts has that check).
vi.mock('@/lib/invoices/invoice-as-read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-as-read')>()),
  invoiceLinesAsRead: async () => true,
}))

import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createTableMockSupabase, makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { pdfTextStrings } from '@/tests/pdf-text'
import { rowAsSelected } from '@/tests/row-as-selected'
import type { Customer, CustomerType, Invoice } from '@/types'
import { POST as sendInvoice } from '../route'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INVOICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const customer = makeCustomer({
  name: 'Acme AB',
  customer_number: 'K-17',
  email: 'billing@acme.test',
  contact_person: 'Anna Berg',
  org_number: '5566778899',
  language: 'en',
})
const draft = {
  ...makeInvoice({ id: INVOICE_ID, invoice_number: '2026-0042', customer_id: customer.id, status: 'draft' }),
  items: [{ id: 'iiiiiiii-iiii-4iii-8iii-iiiiiiiiiiii', sort_order: 0, description: 'Consulting', quantity: 1, unit: 'st', unit_price: 10000, line_total: 10000, vat_rate: 25, vat_amount: 2500 }],
}
// Kontantmetoden: nothing is booked at issue.
const settings = makeCompanySettings({
  company_name: 'Test AB',
  accounting_method: 'cash',
  bankgiro: '5050-1055',
  invoice_late_fee_text: 'Late payments bear interest under the Swedish Interest Act.',
})

/** Send the draft: what left, and the customer columns that were read without being named. */
async function send(overrides: Partial<Customer> = {}, invoice: Partial<Invoice> = {}) {
  const unnamed = new Set<string>()
  const stored = { ...customer, ...overrides }
  const mock = createTableMockSupabase({
    company_members: { data: { company_id: COMPANY_ID, role: 'owner' } },
    company_settings: { data: settings },
    invoices: (chain) => {
      const select = String(chain.find((call) => call.method === 'select')?.args[0] ?? '')
      const named = /customer:customers\(([^)]*)\)/.exec(select)?.[1].split(', ') ?? []
      const row = {
        ...rowAsSelected(chain, { ...draft, ...invoice }),
        customer: new Proxy(stored, {
          get(columns, column) {
            if (!(column in columns) || named.includes(String(column))) return Reflect.get(columns, column)
            unnamed.add(String(column))
            return undefined
          },
        }),
      }
      return { data: chain.some((call) => call.method === 'single' || call.method === 'maybeSingle') ? row : [row] }
    },
  })
  vi.mocked(createServiceClientNoCookies).mockReturnValue(mock.supabase as never)
  sendTrackedInvoiceEmail.mockResolvedValue({ success: true, messageId: 're_1', deliveryId: 'delivery-1', documentId: 'document-1' })

  const response = await sendInvoice(
    new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/send`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': 'idem1234-3030-4abc-8def-1234567890ab' },
    }),
    { params: Promise.resolve({ companyId: COMPANY_ID, id: INVOICE_ID }) },
  )
  expect(response.status, await response.clone().text()).toBe(200)
  const { subject, text, pdfBuffer } = sendTrackedInvoiceEmail.mock.lastCall![0] as { subject: string; text: string; pdfBuffer: Buffer }
  return { subject, text, pdf: pdfTextStrings(pdfBuffer).join('\n'), unnamed: [...unnamed].sort() }
}

describe('POST /api/v1/companies/:companyId/invoices/:id/send, the customer it prints', () => {
  it('is written in the customer\'s language, to its contact person and with its organisation number', async () => {
    const sent = await send()

    expect(sent.subject).toBe('Invoice 2026-0042 from Test AB')
    expect(sent.text).toContain('Hi Anna,')
    expect(sent.pdf).toContain('5566778899')
    expect(sent.pdf).toContain('Invoice')
  })

  it.each<CustomerType>(['swedish_business', 'individual', 'eu_business', 'non_eu_business'])(
    'names every customer column that the PDF and the email read: %s',
    async (customer_type) => {
      expect((await send({ customer_type })).unnamed).toEqual([])
    },
  )
})

describe('POST /api/v1/companies/:companyId/invoices/:id/send, the invoice it prints', () => {
  it('states where the goods go', async () => {
    const sent = await send({}, {
      delivery_address: { name: 'Warehouse', address_line1: 'Hamngatan 2', postal_code: '111 47', city: 'Stockholm', country: 'SE' } as never,
    })

    expect(sent.pdf).toContain('Hamngatan 2')
  })

  it('is emailed with the text written for it in the app', async () => {
    const sent = await send({}, { email_subject: 'Invoice {fakturanummer} for May', email_body: 'Here is the May invoice.' })

    expect(sent.subject).toBe('Invoice 2026-0042 for May')
    expect(sent.text).toContain('Here is the May invoice.')
  })

  it('states no dröjsmålsränta on a räntefaktura (räntelagen 4 §)', async () => {
    expect((await send()).pdf).toContain('Late payments bear interest')
    expect((await send({}, { is_late_interest_invoice: true })).pdf).not.toContain('Late payments bear interest')
  })
})
