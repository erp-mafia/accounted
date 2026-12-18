/**
 * supabase-js does not throw: a read that fails for a moment answers
 * `{ data: null, error }`. These invoice doors used to fold that error into
 * "not found", so a person or an agent was told the invoice, the order or the
 * customer does not exist. Each now answers the failure as a failure (the
 * door's own error code, or a thrown database error the doors turn into a
 * transient answer) and writes nothing; a row that is really missing is still
 * not found.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/sandbox/guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sandbox/guard')>()),
  isSandboxCompany: vi.fn().mockResolvedValue(false),
}))
vi.mock('@/lib/usage/free-email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/usage/free-email')>()),
  freeEmailLimitRefusal: vi.fn().mockResolvedValue(null),
}))
const sendEmail = vi.hoisted(() => vi.fn())
vi.mock('@/lib/email/service', () => ({
  getEmailService: () => ({ isConfigured: () => true, sendEmail }),
}))

import { createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import { convertToInvoice } from '../convert-to-invoice'
import { createInvoiceFromWebshopOrder } from '../create-from-webshop-order'
import { deleteDraftInvoice } from '../delete-draft-invoice'
import { sendInvoicePaymentConfirmation } from '../payment-confirmation-send'
import { fetchPeppolRecordRows } from '../peppol-document'
import { listInvoicePeppolDeliveries } from '../peppol-send-service'
import { resendInvoiceEmail } from '../resend-invoice'
import { resolveSelfBilledSaleDraft } from '../self-billed-sale'

const TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout' }
const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log } as unknown as Logger
const ctx = (supabase: unknown) => ({ supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log })

/** A company whose `table` read fails; every write is recorded. */
function failing(table: string) {
  const mock = createTableMockSupabase({ [table]: { data: null, error: TIMEOUT } })
  const writes = () => mock.calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))
  return { supabase: mock.supabase, writes }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('invoice doors: a failed read is not "not found"', () => {
  it('convertToInvoice answers INVOICE_CONVERT_FAILED', async () => {
    const { supabase, writes } = failing('invoices')
    const result = await convertToInvoice({ supabase: supabase as never, userId: 'user-1', companyId: 'company-1', sourceId: 'q-1' })
    expect(result).toMatchObject({ ok: false, code: 'INVOICE_CONVERT_FAILED' })
    expect(writes()).toEqual([])
  })

  it('createInvoiceFromWebshopOrder answers the read error, not WEBSHOP_ORDER_NOT_FOUND', async () => {
    const { supabase, writes } = failing('webshop_orders')
    const result = await createInvoiceFromWebshopOrder(ctx(supabase), 'order-1', { customer_id: 'cust-1' } as never)
    expect(result).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(writes()).toEqual([])
  })

  it('deleteDraftInvoice answers INVOICE_DELETE_FAILED and deletes nothing', async () => {
    const { supabase, writes } = failing('invoices')
    const result = await deleteDraftInvoice({ supabase: supabase as never, companyId: 'company-1', userId: 'user-1', invoiceId: 'inv-1' })
    expect(result).toMatchObject({ ok: false, code: 'INVOICE_DELETE_FAILED' })
    expect(writes()).toEqual([])
  })

  it('sendInvoicePaymentConfirmation throws the read error and sends nothing', async () => {
    const { supabase } = failing('invoices')
    await expect(sendInvoicePaymentConfirmation(ctx(supabase), 'inv-1')).rejects.toMatchObject({ code: '57014' })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('fetchPeppolRecordRows throws the read error', async () => {
    const { supabase } = failing('invoices')
    await expect(fetchPeppolRecordRows(supabase as never, 'company-1', 'inv-1')).rejects.toMatchObject({ code: '57014' })
  })

  it('listInvoicePeppolDeliveries throws the read error', async () => {
    const { supabase } = failing('invoices')
    await expect(listInvoicePeppolDeliveries(ctx(supabase), 'inv-1')).rejects.toMatchObject({ code: '57014' })
  })

  it('resendInvoiceEmail throws the read error and sends nothing', async () => {
    const { supabase, writes } = failing('invoices')
    await expect(
      resendInvoiceEmail({
        supabase: supabase as never,
        emailService: { isConfigured: () => true, sendEmail } as never,
        companyId: 'company-1',
        userId: 'user-1',
        invoiceId: 'inv-1',
        log,
      }),
    ).rejects.toMatchObject({ code: '57014' })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })

  it('resolveSelfBilledSaleDraft throws the read error, not customer_not_found', async () => {
    const { supabase } = failing('customers')
    await expect(
      resolveSelfBilledSaleDraft(supabase as never, 'company-1', {
        customer_id: 'cust-1',
        external_invoice_number: 'SB-1',
        invoice_date: '2026-06-01',
        received_date: '2026-06-02',
        due_date: '2026-07-01',
        currency: 'SEK',
        items: [],
      } as never),
    ).rejects.toMatchObject({ code: '57014' })
  })

  it('a row that is really missing is still not found', async () => {
    const empty = createTableMockSupabase({ invoices: { data: null }, webshop_orders: { data: null }, customers: { data: null } })
    const s = empty.supabase as never
    expect(await convertToInvoice({ supabase: s, userId: 'user-1', companyId: 'company-1', sourceId: 'q-1' })).toMatchObject({
      code: 'INVOICE_NOT_FOUND',
    })
    expect(await createInvoiceFromWebshopOrder(ctx(s), 'order-1', { customer_id: 'cust-1' } as never)).toMatchObject({
      code: 'WEBSHOP_ORDER_NOT_FOUND',
    })
    expect(await deleteDraftInvoice({ supabase: s, companyId: 'company-1', userId: 'user-1', invoiceId: 'inv-1' })).toMatchObject({
      code: 'INVOICE_NOT_FOUND',
    })
    expect(await sendInvoicePaymentConfirmation(ctx(s), 'inv-1')).toMatchObject({ code: 'INVOICE_PAID_NOT_FOUND' })
    expect(await fetchPeppolRecordRows(s, 'company-1', 'inv-1')).toMatchObject({ code: 'INVOICE_NOT_FOUND' })
    expect(await listInvoicePeppolDeliveries(ctx(s), 'inv-1')).toMatchObject({ code: 'INVOICE_NOT_FOUND' })
  })
})
