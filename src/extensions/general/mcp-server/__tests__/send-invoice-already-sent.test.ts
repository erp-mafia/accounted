/**
 * gnubok_send_invoice on an invoice that already went out.
 *
 * The approval (commitSendInvoice) refuses to email an invoice that is no
 * longer a draft: sent, overdue, partly or fully paid, credited, written off
 * or cancelled, and a credit note that is not issued, linked and finished.
 * The staging answered none of these, so an
 * agent staged the send, the person approved it, and only then was it
 * refused. Staging now gives the approval's own answer and stages nothing.
 */
import { describe, it, expect, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/email/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/service')>()),
  getEmailService: () => ({ isConfigured: () => true }),
}))

import { tools } from '../server'
import { getStructuredError } from '@/lib/errors/get-structured-error'

const sendInvoice = tools.find((t) => t.name === 'gnubok_send_invoice')!

const customer = {
  id: 'cust-1',
  name: 'Kund AB',
  email: 'kund@example.se',
  address_line1: 'Kundgatan 1',
  postal_code: '111 22',
  city: 'Stockholm',
}

function invoice(overrides: Record<string, unknown>) {
  return {
    id: 'inv-1',
    status: 'sent',
    invoice_number: '1001',
    document_type: 'invoice',
    credited_invoice_id: null,
    customer_id: 'cust-1',
    customer,
    total: 1250,
    currency: 'SEK',
    items: [],
    ...overrides,
  }
}

async function stage(row: Record<string, unknown>) {
  const { supabase, enqueue, findCall } = createQueuedMockSupabase()
  enqueue({ data: row, error: null })
  const result = sendInvoice.execute({ invoice_id: 'inv-1' }, 'company-1', 'user-1', supabase as never)
  return { result, findCall }
}

describe('gnubok_send_invoice: an invoice that already went out is refused at staging', () => {
  it.each(['sent', 'overdue', 'partially_paid', 'paid', 'credited', 'written_off'])(
    '%s: INVOICE_ALREADY_SENT, with the way to see how it went out, and nothing staged',
    async (status) => {
      const { result, findCall } = await stage(invoice({ status }))

      await expect(result).rejects.toMatchObject({
        code: 'INVOICE_ALREADY_SENT',
        remediation: { tool: 'gnubok_get_invoice_deliveries', args: { invoice_id: 'inv-1' } },
      })
      expect(findCall('pending_operations', 'insert')).toBeUndefined()
    },
  )

  it('the agent reads the refusal in Swedish and English, with the next tool', async () => {
    const { result } = await stage(invoice({ status: 'sent' }))
    const thrown = await result.catch((err: unknown) => err)

    const envelope = getStructuredError(thrown)
    expect(envelope.code).toBe('INVOICE_ALREADY_SENT')
    expect(envelope.message_sv).toBe('Fakturan har redan skickats eller betalats.')
    expect(envelope.message_en).toContain('this invoice is sent: nothing was staged')
    expect(envelope.remediation?.description).toContain('gnubok_get_invoice_pdf')
    // The deliveries tool lists email attempts only: an empty list is no proof
    // that nothing reached the customer (Kivra, Billo and Peppol are elsewhere).
    expect(envelope.remediation?.description).toContain('does not prove it never reached the customer')
    expect(envelope.remediation?.description).not.toContain('none listed means nothing was delivered')
  })

  it('a draft passes the rule and reaches the staging insert', async () => {
    const { result, findCall } = await stage(invoice({ status: 'draft', invoice_number: null }))

    // The mock answers the insert with no row, so what comes after it may throw.
    await result.catch(() => undefined)
    expect(findCall('pending_operations', 'insert')).toBeDefined()
  })

  it('cancelled: INVOICE_SEND_CANCELLED and nothing staged', async () => {
    const { result, findCall } = await stage(invoice({ status: 'cancelled' }))

    await expect(result).rejects.toMatchObject({ code: 'INVOICE_SEND_CANCELLED' })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('an issued credit note whose original cannot be read: INVOICE_CREDIT_ORIGINAL_NOT_FOUND and nothing staged', async () => {
    // An issued, linked and finished credit note is emailed (lib/invoices/credit-note-email.ts);
    // one whose original the read does not find is refused before anything is staged.
    const { result, findCall } = await stage(invoice({ credited_invoice_id: 'orig-1', total: -1250 }))

    await expect(result).rejects.toMatchObject({ code: 'INVOICE_CREDIT_ORIGINAL_NOT_FOUND' })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('a cancelled credit note: INVOICE_SEND_CANCELLED and nothing staged', async () => {
    const { result, findCall } = await stage(invoice({ status: 'cancelled', credited_invoice_id: 'orig-1', total: -1250 }))

    await expect(result).rejects.toMatchObject({ code: 'INVOICE_SEND_CANCELLED' })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('a draft credit note: INVOICE_SEND_CREDIT_NOTE_DRAFT and nothing staged', async () => {
    const { result, findCall } = await stage(
      invoice({ status: 'draft', invoice_number: null, credited_invoice_id: 'orig-1', total: -1250 }),
    )

    await expect(result).rejects.toMatchObject({ code: 'INVOICE_SEND_CREDIT_NOTE_DRAFT' })
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })
})
