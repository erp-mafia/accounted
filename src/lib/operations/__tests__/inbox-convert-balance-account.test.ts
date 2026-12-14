/**
 * The inbox path warns on a line on a balance sheet account a purchase
 * rarely lands on (2893), as createSupplierInvoice does: on the dry run the
 * approval card is built from, and on the registration. It refuses nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { createTableMockSupabase, makeCompanySettings, makeInvoiceInboxItem, makeSupplier } from '@/tests/helpers'

vi.mock('@/lib/bookkeeping/supplier-invoice-entries', () => ({ createSupplierInvoiceRegistrationEntry: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))

import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { convertInboxItemToSupplierInvoice } from '../inbox-convert'

const SUPPLIER_UUID = '00000000-0000-4000-8000-000000000001'

function body(account: string) {
  return CreateSupplierInvoiceSchema.parse({
    supplier_id: SUPPLIER_UUID,
    supplier_invoice_number: 'F-2026-001',
    invoice_date: '2026-09-15',
    due_date: '2026-10-15',
    items: [{ description: 'Konsulttjänster', amount: 10000, account_number: account, vat_rate: 0.25 }],
  })
}

let db: ReturnType<typeof createTableMockSupabase>

beforeEach(() => {
  vi.clearAllMocks()
  db = createTableMockSupabase({
    invoice_inbox_items: { data: makeInvoiceInboxItem({ id: 'item-1' }) },
    suppliers: { data: makeSupplier({ id: SUPPLIER_UUID }) },
    // Kontantmetoden: no registration verifikat, so the test stays on the lines.
    company_settings: { data: makeCompanySettings({ accounting_method: 'cash' }) },
    'rpc:get_next_arrival_number': { data: 42 },
    supplier_invoices: { data: { id: 'invoice-1', status: 'registered', registration_journal_entry_id: null } },
    supplier_invoice_items: { data: [{ id: 'line-1', sort_order: 0 }] },
  })
})

function convert(account: string, dryRun = false) {
  return convertInboxItemToSupplierInvoice(
    { supabase: db.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log: createLogger('inbox-convert-balance-test') },
    'item-1',
    body(account),
    dryRun ? { dryRun: true } : { emit: vi.fn().mockResolvedValue(undefined) },
  )
}

describe('inbox convert: a line on a balance sheet account', () => {
  it('warns on the dry run and on the registration, and registers the invoice anyway', async () => {
    const preview = await convert('2893', true)
    expect(preview).toMatchObject({ ok: true, dryRun: true, preview: { warnings: [{ code: 'SI_LINE_ON_BALANCE_ACCOUNT' }] } })

    const outcome = await convert('2893')
    expect(outcome).toMatchObject({ ok: true, created: true, warnings: [{ code: 'SI_LINE_ON_BALANCE_ACCOUNT' }] })
    expect(db.payloads('supplier_invoices', 'insert')).toHaveLength(1)
  })

  it('says nothing for a line on a cost account', async () => {
    const preview = await convert('6200', true)
    expect(preview.ok && preview.dryRun ? preview.preview : null).not.toHaveProperty('warnings')

    const outcome = await convert('6200')
    expect(outcome).not.toHaveProperty('warnings')
  })
})
