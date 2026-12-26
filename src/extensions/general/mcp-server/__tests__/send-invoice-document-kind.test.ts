/**
 * gnubok_send_invoice stages the kind of document it delivers, so the
 * approval dialog names it: sending a quote read "skickas fakturan till
 * kunden", and the approver could not tell an offert from an invoice.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/email/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/service')>()),
  getEmailService: () => ({ isConfigured: () => true }),
}))

import { tools } from '../server'
import { sentDocumentKind } from '../invoice-stage-preview'
import { workflowSkills } from '../skills'

const sendInvoice = tools.find((t) => t.name === 'gnubok_send_invoice')!

const INVOICE_ID = '33333333-3333-4333-8333-333333333333'
const ORIGINAL_ID = '55555555-5555-4555-8555-555555555555'

const DOCUMENT = {
  id: INVOICE_ID,
  invoice_number: 'OF-003',
  status: 'draft',
  document_type: 'quote',
  credited_invoice_id: null,
  journal_entry_id: null,
  total: 12500,
  total_sek: 12500,
  subtotal: 10000,
  vat_amount: 2500,
  currency: 'SEK',
  vat_treatment: 'standard_25',
  customer: { name: 'Testkund AB', email: 'ekonomi@example.com', address_line1: 'Storgatan 1', postal_code: '111 22', city: 'Stockholm', country: 'SE' },
}

function setup(invoice: Record<string, unknown>) {
  return createTableMockSupabase({
    invoices: { data: invoice },
    invoice_items: { data: [] },
    invoice_attachments: { data: [] },
    document_attachments: { data: [] },
    company_settings: {
      data: {
        entity_type: 'enskild_firma',
        accounting_method: 'accrual',
        bookkeeping_locked_through: null,
        company_name: 'Test AB',
        address_line1: 'Testgatan 1',
        postal_code: '111 22',
        city: 'Stockholm',
        bankgiro: '991-2346',
      },
    },
    fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null } },
    pending_operations: { data: { id: 'op-1' } },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_send_invoice: the document it delivers', () => {
  it('stages a quote as a quote', async () => {
    const { supabase, findCall } = setup(DOCUMENT)

    const result = (await sendInvoice.execute(
      { invoice_id: INVOICE_ID },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown> }

    expect(result.preview.document_kind).toBe('quote')
    const staged = findCall('pending_operations', 'insert')![0] as { preview_data: Record<string, unknown> }
    expect(staged.preview_data.document_kind).toBe('quote')
  })

  it('stages an invoice as an invoice', async () => {
    const { supabase } = setup({ ...DOCUMENT, invoice_number: 'F-007', document_type: 'invoice' })

    const result = (await sendInvoice.execute(
      { invoice_id: INVOICE_ID },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { preview: Record<string, unknown> }

    expect(result.preview.document_kind).toBe('invoice')
  })
})

/**
 * A credit note made through the agent (gnubok_credit_invoice) is issued and
 * booked but never sent. gnubok_send_invoice stages emailing it, as it stages
 * an invoice; the approval checks the same rule.
 */
describe('gnubok_send_invoice: a credit note', () => {
  const ORIGINAL = {
    id: ORIGINAL_ID,
    invoice_number: 'F-1001',
    external_invoice_number: null,
    status: 'credited',
    journal_entry_id: 'je-original',
    paid_at: null,
    paid_amount: 0,
    total: 12500,
  }
  const CREDIT_NOTE = {
    ...DOCUMENT,
    invoice_number: 'KR-1001',
    status: 'sent',
    document_type: 'invoice',
    credited_invoice_id: ORIGINAL_ID,
    journal_entry_id: 'je-credit',
    total: -12500,
  }

  // The credit note by its own id, the original by the link.
  function withOriginal(creditNote: Record<string, unknown>, original: Record<string, unknown> = ORIGINAL) {
    const mock = setup(creditNote)
    mock.setTable('invoices', (chain) =>
      chain.some((c) => c.method === 'eq' && c.args[0] === 'id' && c.args[1] === ORIGINAL_ID)
        ? { data: original }
        : { data: creditNote },
    )
    return mock
  }

  it('stages emailing an issued credit note: named as one, nothing booked', async () => {
    const { supabase, findCall } = withOriginal(CREDIT_NOTE)

    const result = (await sendInvoice.execute(
      { invoice_id: INVOICE_ID },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { staged: boolean; title: string; preview: Record<string, unknown>; next?: { tool: string } }

    expect(result.staged).toBe(true)
    expect(result.preview).toMatchObject({ document_kind: 'credit_note', will_post_journal_entry: false, invoice_number: 'KR-1001' })
    expect(result.next?.tool).toBe('gnubok_get_invoice_deliveries')
    const staged = findCall('pending_operations', 'insert')![0] as { title: string; params: Record<string, unknown> }
    expect(staged.title).toBe('Skicka: KR-1001 till ekonomi@example.com')
    expect(staged.params).toEqual({ invoice_id: INVOICE_ID })
  })

  it('answers a failed read of the accounting method as the failure, and stages nothing', async () => {
    const mock = withOriginal(CREDIT_NOTE)
    // The method the credit note's refusal is judged under; the other settings reads answer.
    mock.setTable('company_settings', (chain) =>
      chain.some((c) => c.method === 'select' && c.args[0] === 'accounting_method')
        ? { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }
        : {
            data: {
              entity_type: 'enskild_firma', accounting_method: 'accrual', bookkeeping_locked_through: null,
              company_name: 'Test AB', address_line1: 'Testgatan 1', postal_code: '111 22', city: 'Stockholm',
            },
          },
    )

    await expect(
      sendInvoice.execute({ invoice_id: INVOICE_ID }, 'company-1', 'user-1', mock.supabase as never, { type: 'api_key' } as never),
    ).rejects.toMatchObject({ code: '57014' })
    expect(mock.findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('refuses a draft credit note with where it is sent from, and stages nothing', async () => {
    const { supabase, findCall } = withOriginal({ ...CREDIT_NOTE, status: 'draft', journal_entry_id: null })

    await expect(
      sendInvoice.execute({ invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never),
    ).rejects.toMatchObject({ code: 'INVOICE_SEND_CREDIT_NOTE_DRAFT', message: expect.stringContaining('kreditfakturans sida') })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('refuses one whose issue did not finish: the original is not credited yet', async () => {
    const { supabase, findCall } = withOriginal(CREDIT_NOTE, { ...ORIGINAL, status: 'sent' })

    await expect(
      sendInvoice.execute({ invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never),
    ).rejects.toMatchObject({ code: 'INVOICE_SEND_CREDIT_NOTE_INCOMPLETE' })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('the kreditfaktura skill tells the agent what this tool does with one', async () => {
    // The skill an agent follows to credit an invoice said this tool refuses
    // a credit note after the tool began to email one: the agent told the
    // user no tool could send it, then sent it.
    const { supabase } = withOriginal(CREDIT_NOTE)
    const result = (await sendInvoice.execute(
      { invoice_id: INVOICE_ID },
      'company-1', 'user-1', supabase as never, { type: 'api_key' } as never,
    )) as { staged: boolean }
    expect(result.staged).toBe(true)

    const body = workflowSkills.find((s) => s.slug === 'kreditfaktura-process')!.body
    const step = body.slice(body.indexOf('## Step 3'), body.indexOf('## Step 4'))
    expect(step).not.toMatch(/No agent tool delivers|refuses a credit note/)
    expect(step).toContain('stage `gnubok_send_invoice({ invoice_id: <credit_note_id from the approval result> })`')
    // Nothing refuses a second email of the same credit note, so the skill says to look first.
    expect(step).toContain('`gnubok_get_invoice_deliveries`')
    expect(step).toContain('`INVOICE_SEND_CREDIT_NOTE_INCOMPLETE`')
  })
})

describe('sentDocumentKind', () => {
  it('reads the document type, and a credit note by the one rule that says what a credit note is', () => {
    expect(sentDocumentKind({ document_type: 'quote', credited_invoice_id: null, total: 100 })).toBe('quote')
    expect(sentDocumentKind({ document_type: 'proforma', credited_invoice_id: null, total: 100 })).toBe('proforma')
    expect(sentDocumentKind({ document_type: 'invoice', credited_invoice_id: ORIGINAL_ID, total: -100 })).toBe('credit_note')
    expect(sentDocumentKind({ document_type: 'invoice', credited_invoice_id: null, total: -100 })).toBe('credit_note')
    expect(sentDocumentKind({ document_type: 'invoice', credited_invoice_id: null, total: 100 })).toBe('invoice')
    expect(sentDocumentKind({ document_type: null, credited_invoice_id: null, total: 100 })).toBe('invoice')
  })
})
