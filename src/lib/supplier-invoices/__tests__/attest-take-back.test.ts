import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn(), createClient: vi.fn() }))

import { sendForAttestAgain, withdrawSupplierInvoiceAttest } from '../attest-take-back'

/** The two ways back: taking back one's own yes, and sending a rejected invoice again. */

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never
const REJECTED = { id: 'a-1', supplier_invoice_id: 'inv-1', user_id: 'anna', decision: 'rejected', decided_at: '2026-12-01T09:00:00Z', comment: 'Fel konto' }

function setup(options: { invoice?: Record<string, unknown> | null; trail?: unknown[] } = {}) {
  const invoice = options.invoice === undefined ? { id: 'inv-1', company_id: 'c1', user_id: 'cilla', status: 'registered', approved_at: null, is_credit_note: false } : options.invoice
  const session = createTableMockSupabase({ supplier_invoices: { data: invoice }, supplier_invoice_attestations: { data: options.trail ?? [REJECTED] } })
  const writer = createTableMockSupabase({
    company_members: { data: [{ user_id: 'anna', role: 'viewer' }, { user_id: 'cilla', role: 'member' }, { user_id: 'vera', role: 'viewer' }] },
    supplier_invoice_attestations: { data: null },
    supplier_invoice_attest_mail_state: { data: null },
  })
  const again = (userId: string) =>
    sendForAttestAgain({ supabase: session.supabase as unknown as SupabaseClient, companyId: 'c1', userId, log }, { invoiceId: 'inv-1', writer: writer.supabase as unknown as SupabaseClient })
  return { session, writer, again }
}

describe('sendForAttestAgain', () => {
  beforeEach(() => vi.clearAllMocks())

  it('marks the rejection sent by whoever keeps the books, and asks the attesters again', async () => {
    const { writer, again } = setup()
    expect(await again('cilla')).toEqual({ ok: true, data: { supplier_invoice_id: 'inv-1' } })
    expect(writer.payloads('supplier_invoice_attestations', 'update')).toEqual([{ resubmitted_at: expect.any(String), resubmitted_by: 'cilla' }])
    expect(writer.payloads('supplier_invoice_attest_mail_state', 'upsert')).toEqual([expect.objectContaining({ supplier_invoice_id: 'inv-1', asked_at: null })])
  })

  it('lets whoever said no take it back, a viewer too, without mailing anyone', async () => {
    const { writer, again } = setup()
    expect(await again('anna')).toMatchObject({ ok: true })
    expect(writer.payloads('supplier_invoice_attest_mail_state', 'upsert')).toEqual([])
  })

  it('refuses another viewer, an unknown invoice, one that is attested, and one nobody rejected', async () => {
    expect(await setup().again('vera')).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(await setup({ invoice: null }).again('cilla')).toMatchObject({ ok: false, code: 'SI_NOT_FOUND' })
    expect(
      await setup({ invoice: { id: 'inv-1', company_id: 'c1', user_id: 'cilla', status: 'approved', approved_at: '2026-12-02', is_credit_note: false } }).again('cilla'),
    ).toMatchObject({ ok: false, code: 'ATTEST_NOT_PENDING' })
    const sent = setup({ trail: [{ ...REJECTED, resubmitted_at: '2026-12-02T09:00:00Z' }] })
    expect(await sent.again('cilla')).toMatchObject({ ok: false, code: 'ATTEST_NOT_REJECTED' })
    expect(sent.writer.payloads('supplier_invoice_attestations', 'update')).toEqual([])
  })
})

describe('withdrawSupplierInvoiceAttest', () => {
  const withdraw = (answer: { data?: unknown; error?: { message: string } }) => {
    const writer = createTableMockSupabase({ 'rpc:withdraw_supplier_invoice_attest': answer as never })
    const client = writer.supabase as unknown as SupabaseClient
    return { writer, outcome: withdrawSupplierInvoiceAttest({ supabase: client, companyId: 'c1', userId: 'anna', log }, { invoiceId: 'inv-1', writer: client }) }
  }

  it('names the signed-in person to the database and answers where the invoice stands', async () => {
    const { writer, outcome } = withdraw({ data: { ok: true, attestation_id: 'a-1', status: 'registered' } })
    expect(await outcome).toEqual({ ok: true, data: { supplier_invoice_id: 'inv-1', attestation_id: 'a-1', status: 'registered' } })
    expect(writer.findCall('rpc:withdraw_supplier_invoice_attest', 'rpc')).toEqual([{ p_company_id: 'c1', p_invoice_id: 'inv-1', p_user_id: 'anna' }])
  })

  it('passes on why it was refused, and a failed call as its own error', async () => {
    expect(await withdraw({ data: { ok: false, code: 'ATTEST_WITHDRAW_PAID', current_status: 'paid' } }).outcome).toEqual({
      ok: false,
      code: 'ATTEST_WITHDRAW_PAID',
      details: { current_status: 'paid' },
    })
    expect(await withdraw({ error: { message: 'boom' } }).outcome).toEqual({ ok: false, code: 'ATTEST_WITHDRAW_FAILED' })
  })
})
