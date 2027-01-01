import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeCompanySettings,
  makeCustomer,
  makeInvoice,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, calls } = createQueuedMockSupabase()
const requireAuthMock = vi.fn()

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

import { GET } from '../route'

const INVOICE_ID = '6f1c2a3e-0000-4000-8000-000000000021'

interface SavedEmailPreview {
  subject: string
  message: string
  editable: { subject: string; body: string }
}

function get(id = INVOICE_ID) {
  return GET(
    createMockRequest(`/api/invoices/${id}/preview-email`),
    createMockRouteParams({ id }),
  )
}

describe('GET /api/invoices/[id]/preview-email', () => {
  const user = { id: 'user-1', email: 'owner@example.test' }
  const customer = makeCustomer({
    id: 'customer-1',
    name: 'Nordljus Arkitekter AB',
    contact_person: 'Karin Ek',
    email: 'faktura@nordljus.test',
    language: 'sv',
  })
  const company = makeCompanySettings({
    company_name: 'Ekholm Konsult AB',
    invoice_email_texts: null,
  })
  const draft = makeInvoice({ id: INVOICE_ID, invoice_number: null as unknown as string, status: 'draft', customer })

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user, supabase: mockSupabase, error: null })
  })

  it('returns 401 when the caller is not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    expect((await get()).status).toBe(401)
  })

  it('returns 400 for an id that is not a uuid, before reading anything', async () => {
    const response = await get('not-a-uuid')

    expect(response.status).toBe(400)
    expect(calls.some((c) => c.table === 'invoices')).toBe(false)
  })

  it('returns 404 when the invoice is not in the company', async () => {
    enqueue({ data: null, error: null })

    const response = await get()
    const body = await response.json()

    expect(response.status).toBe(404)
    expect(body.error.code).toBe('INVOICE_NOT_FOUND')
  })

  it('returns 409 when the draft has lost its customer', async () => {
    enqueue({ data: { ...draft, customer_id: null, customer: null }, error: null })

    const response = await get()

    expect(response.status).toBe(409)
    expect((await response.json()).error.code).toBe('INVOICE_CUSTOMER_MISSING')
  })

  it('shows the subject and message the send mails, with the number it will most likely give', async () => {
    enqueue({ data: draft, error: null })
    enqueue({ data: company, error: null })
    enqueue({ data: { next_number: '1043', behind: false }, error: null })

    const response = await get()
    const body = await response.json() as { data: SavedEmailPreview }

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(body.data.subject).toBe('Faktura 1043 från Ekholm Konsult AB')
    expect(body.data.message).toBe('Tack för ditt förtroende! Fakturan är bifogad.')
    expect(body.data.editable).toEqual({
      subject: 'Faktura {fakturanummer} från {företag}',
      body: 'Tack för ditt förtroende! Fakturan är bifogad.',
    })
    // Scoped to the company on every read.
    expect(calls).toContainEqual({ table: 'invoices', method: 'eq', args: ['company_id', 'company-1'] })
  })

  it("fills the company's own texts in, and keeps their placeholders for editing", async () => {
    enqueue({ data: { ...draft, invoice_number: '2026-0042' }, error: null })
    enqueue({
      data: {
        ...company,
        invoice_email_texts: { sv: { subject: 'Faktura {fakturanummer}', body: 'Hej {förnamn}, här är faktura {fakturanummer}.' } },
      },
      error: null,
    })

    const body = await (await get()).json() as { data: SavedEmailPreview }

    expect(body.data.subject).toBe('Faktura 2026-0042')
    expect(body.data.message).toBe('Hej Karin, här är faktura 2026-0042.')
    expect(body.data.editable.body).toBe('Hej {förnamn}, här är faktura {fakturanummer}.')
    // A numbered document peeks nothing.
    expect(calls.some((c) => c.table === 'invoice_number_series_status')).toBe(false)
  })

  // The text an earlier save of the draft kept: the dialog showed the
  // company's text instead, and the send mailed that.
  it('shows the text written for this invoice, before the company text', async () => {
    enqueue({
      data: {
        ...draft,
        invoice_number: '2026-0042',
        email_subject: 'Faktura {fakturanummer} för maj',
        email_body: 'Hej {förnamn}, här är majfakturan.',
      },
      error: null,
    })
    enqueue({
      data: { ...company, invoice_email_texts: { sv: { subject: 'Faktura {fakturanummer}', body: 'Månadens faktura.' } } },
      error: null,
    })

    const body = await (await get()).json() as { data: SavedEmailPreview }

    expect(body.data).toEqual({
      subject: 'Faktura 2026-0042 för maj',
      message: 'Hej Karin, här är majfakturan.',
      editable: { subject: 'Faktura {fakturanummer} för maj', body: 'Hej {förnamn}, här är majfakturan.' },
    })
  })

  it('shows no number when the series cannot say', async () => {
    enqueue({ data: draft, error: null })
    enqueue({ data: company, error: null })
    enqueue({ data: null, error: { message: 'rpc failed' } })

    const response = await get()
    const body = await response.json() as { data: SavedEmailPreview }

    expect(response.status).toBe(200)
    expect(body.data.subject).not.toContain('null')
  })
})
