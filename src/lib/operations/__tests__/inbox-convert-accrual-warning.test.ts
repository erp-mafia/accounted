/**
 * A periodisering that could not be created: the registration verifikat is
 * posted and the cost stands on its interim account, so the inbox path says
 * so with its answer, as createSupplierInvoice and the Bokför step do. It
 * used to be written in the log alone.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { createTableMockSupabase, makeCompanySettings, makeInvoiceInboxItem, makeSupplier } from '@/tests/helpers'

vi.mock('@/lib/bookkeeping/supplier-invoice-entries', () => ({
  createSupplierInvoiceRegistrationEntry: vi.fn(async () => ({ id: 'je-1' })),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: vi.fn(async () => ({ locked: false, fiscal_period_id: 'fp-2026' })),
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
  items: [
    {
      description: 'Licens september till december',
      amount: 12000,
      account_number: '5420',
      vat_rate: 0.25,
      accrual_period_start: '2026-09-01',
      accrual_period_end: '2026-12-31',
      accrual_balance_account: '1790',
    },
  ],
})

let db: ReturnType<typeof createTableMockSupabase>

beforeEach(() => {
  vi.clearAllMocks()
  db = createTableMockSupabase({
    invoice_inbox_items: { data: makeInvoiceInboxItem({ id: 'item-1' }) },
    suppliers: { data: makeSupplier({ id: SUPPLIER_UUID }) },
    company_settings: { data: makeCompanySettings({ accounting_method: 'accrual', defer_invoice_booking: false }) },
    'rpc:get_next_arrival_number': { data: 42 },
    supplier_invoices: { data: { id: 'invoice-1', status: 'registered', invoice_date: '2026-09-15', registration_journal_entry_id: null } },
    supplier_invoice_items: { data: [{ id: 'line-1', sort_order: 0 }] },
    // The schedules the invoice already has cannot be read: none is created (from-invoices.ts).
    accrual_schedules: { error: { message: 'statement timeout', code: '57014' } },
  })
})

describe('inbox convert: a periodisering that could not be created', () => {
  it('registers the invoice and says that the periodisering is missing', async () => {
    const outcome = await convertInboxItemToSupplierInvoice(
      { supabase: db.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log: createLogger('inbox-convert-accrual-test') },
      'item-1',
      BODY,
      { emit: vi.fn().mockResolvedValue(undefined) },
    )

    expect(outcome).toMatchObject({ ok: true, created: true, data: { registration_journal_entry_id: 'je-1' } })
    expect(outcome).toMatchObject({ warnings: [{ code: 'ACCRUAL_SCHEDULE_FAILED', message_sv: expect.stringContaining('periodiseringar'), message_en: expect.stringContaining('accrual') }] })
  })
})
