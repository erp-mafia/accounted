/**
 * An approved link of an invoice to a posted verifikat answers what the sale or
 * the registration it booked first could not finish, as the other settlement
 * approvals do (data.warnings). The links themselves are stubbed: they have
 * their own suites.
 */
import { beforeEach, expect, it, vi } from 'vitest'

const { linkCustomer, linkSupplier } = vi.hoisted(() => ({ linkCustomer: vi.fn(), linkSupplier: vi.fn() }))
vi.mock('@/lib/invoices/voucher-matching', async (importOriginal) => ({ ...(await importOriginal<object>()), linkInvoiceToVoucher: linkCustomer }))
vi.mock('@/lib/invoices/supplier-voucher-matching', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  linkSupplierInvoiceToVoucher: linkSupplier,
}))

import { createQueuedMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'
import { commitPendingOperation } from '../commit'

const WARNINGS = [{ code: 'ACCRUAL_SCHEDULE_FAILED', message_sv: 'Periodiseringen saknas.', message_en: 'No accrual schedule.' }]
const INVOICE = '550e8400-e29b-41d4-a716-446655440010'
const VERIFIKAT = '550e8400-e29b-41d4-a716-446655440011'

beforeEach(() => vi.clearAllMocks())

it.each([
  ['link_invoice_voucher', { invoice_id: INVOICE }, linkCustomer, [{ data: { document_type: 'invoice' }, error: null }]],
  ['link_supplier_invoice_voucher', { supplier_invoice_id: INVOICE }, linkSupplier, []],
] as const)('%s answers the warnings of what it booked first, and none when there are none', async (operationType, target, link, reads) => {
  const approve = async (outcome: object) => {
    const { supabase, enqueue, enqueueMany } = createQueuedMockSupabase()
    link.mockResolvedValue({ ok: true, result: { paymentId: 'p', invoiceStatus: 'paid', journalEntryId: VERIFIKAT }, ...outcome })
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueueMany([...reads])
    enqueue({ data: null, error: null }) // the dispatcher's commit update
    const op = { id: 'op-1', company_id: 'company-1', user_id: 'user-1', operation_type: operationType, status: 'pending', title: 't', params: { ...target, journal_entry_id: VERIFIKAT }, preview_data: {} }
    return commitPendingOperation(supabase as never, 'user-1', 'company-1', op as unknown as PendingOperation)
  }

  expect(await approve({ warnings: WARNINGS })).toMatchObject({ status: 'committed', data: { payment_id: 'p', warnings: WARNINGS } })
  expect((await approve({})).data).not.toHaveProperty('warnings')
})
