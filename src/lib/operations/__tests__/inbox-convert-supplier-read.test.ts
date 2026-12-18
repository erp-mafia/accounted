/**
 * A failed read of the supplier card is not "no such supplier". Told
 * SUPPLIER_NOT_FOUND, an agent registers the supplier a second time; the
 * read's own error answers instead, and nothing is written.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { createTableMockSupabase, makeCompanySettings, makeInvoiceInboxItem, makeSupplier } from '@/tests/helpers'

vi.mock('@/lib/bookkeeping/supplier-invoice-entries', () => ({ createSupplierInvoiceRegistrationEntry: vi.fn() }))
vi.mock('@/lib/suggestion-log/inbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/suggestion-log/inbox')>()),
  recordInboxDecision: vi.fn(async () => undefined),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))

import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { convertInboxItemToSupplierInvoice } from '../inbox-convert'

const SUPPLIER_UUID = '00000000-0000-4000-8000-000000000001'
const BODY = CreateSupplierInvoiceSchema.parse({
  supplier_id: SUPPLIER_UUID,
  supplier_invoice_number: 'F-2026-001',
  invoice_date: '2026-09-15',
  due_date: '2026-10-15',
  items: [{ description: 'Konsulttjänster', amount: 10000, account_number: '6200', vat_rate: 0.25 }],
})

function setUp(suppliers: { data: unknown; error?: unknown }) {
  return createTableMockSupabase({
    invoice_inbox_items: { data: makeInvoiceInboxItem({ id: 'item-1' }) },
    suppliers: suppliers as never,
    company_settings: { data: makeCompanySettings({ accounting_method: 'cash' }) },
    'rpc:get_next_arrival_number': { data: 42 },
    supplier_invoices: { data: { id: 'invoice-1', status: 'registered', registration_journal_entry_id: null } },
    supplier_invoice_items: { data: [{ id: 'line-1', sort_order: 0 }] },
  })
}

function convert(db: ReturnType<typeof createTableMockSupabase>) {
  return convertInboxItemToSupplierInvoice(
    { supabase: db.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log: createLogger('inbox-convert-supplier-read-test') },
    'item-1',
    BODY,
    { emit: vi.fn().mockResolvedValue(undefined) },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('inbox convert: the supplier read', () => {
  it('answers a failed read as the error, not SUPPLIER_NOT_FOUND, and writes nothing', async () => {
    const db = setUp({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    const outcome = await convert(db)

    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR', error: { code: '57014' } })
    expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
    expect(db.payloads('suppliers', 'insert')).toEqual([])
  })

  it('still answers SUPPLIER_NOT_FOUND for a supplier that is not there', async () => {
    const db = setUp({ data: null })
    expect(await convert(db)).toMatchObject({ ok: false, code: 'SUPPLIER_NOT_FOUND' })
    expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
  })

  it('registers against a supplier that is there', async () => {
    const db = setUp({ data: makeSupplier({ id: SUPPLIER_UUID }) })
    expect((await convert(db)).ok).toBe(true)
  })
})
