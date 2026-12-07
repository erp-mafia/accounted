/**
 * The approval of the inbox's own proposal (requireOpenItem) registers only
 * an item still waiting: one a person booked, linked to a bank row or moved
 * to Arkiv meanwhile is refused with INBOX_PROPOSAL_ITEM_HANDLED before
 * anything is read or written. Without the flag (an agent's staged
 * conversion) the gate does not apply.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { createTableMockSupabase, makeInvoiceInboxItem } from '@/tests/helpers'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('../inbox-pair-guard', () => ({ refuseWhenPairBooked: vi.fn(async () => null) }))
vi.mock('@/lib/supplier-invoices/credit-target', () => ({ resolveInboxCreditTarget: vi.fn(async () => null) }))

import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { convertInboxItemToSupplierInvoice } from '../inbox-convert'

const SUPPLIER = '00000000-0000-4000-8000-000000000002'
const BODY = CreateSupplierInvoiceSchema.parse({
  supplier_id: SUPPLIER,
  supplier_invoice_number: 'F-1001',
  invoice_date: '2026-11-20',
  due_date: '2026-12-20',
  items: [{ description: 'Konsulttjänster', amount: 1000, account_number: '6550', vat_rate: 0.25 }],
})

let db: ReturnType<typeof createTableMockSupabase>

function setUp(itemOverrides: Record<string, unknown>, hold: Record<string, unknown> | null = null) {
  db = createTableMockSupabase({
    invoice_inbox_items: { data: { ...makeInvoiceInboxItem({ id: 'item-1', document_id: 'doc-1' }), routed_to_arkiv_at: null, document_hold: hold, ...itemOverrides } },
    // Supplier missing: an open item passes the gate and stops at the supplier read.
    suppliers: { data: null, error: { message: 'not found' } },
  })
}

const convert = (requireOpenItem?: boolean) =>
  convertInboxItemToSupplierInvoice(
    { supabase: db.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log: createLogger('inbox-convert-proposal-test') },
    'item-1',
    BODY,
    { dryRun: true, ...(requireOpenItem ? { requireOpenItem } : {}) },
  )

const suppliersRead = () => db.calls.some((c) => c.table === 'suppliers')

describe('convertInboxItemToSupplierInvoice, requireOpenItem', () => {
  beforeEach(() => vi.clearAllMocks())

  it('refuses an item a person booked, linked to a bank row or moved to Arkiv', async () => {
    for (const overrides of [
      { created_journal_entry_id: 'je-1' },
      { matched_transaction_id: 'tx-1' },
      { routed_to_arkiv_at: '2026-12-01T10:00:00Z' },
    ]) {
      setUp(overrides)
      const outcome = await convert(true)
      expect(outcome).toMatchObject({ ok: false, code: 'INBOX_PROPOSAL_ITEM_HANDLED', details: { inbox_item_id: 'item-1' } })
      expect(suppliersRead()).toBe(false)
    }
  })

  it('refuses an item whose document a posted verifikat holds', async () => {
    setUp({}, { journal_entry_id: 'je-doc', entry: { status: 'posted' } })
    expect(await convert(true)).toMatchObject({ ok: false, code: 'INBOX_PROPOSAL_ITEM_HANDLED', details: { journal_entry_id: 'je-doc' } })
  })

  it('lets an open item through, and does not gate a conversion without the flag', async () => {
    setUp({})
    expect(await convert(true)).toMatchObject({ ok: false, code: 'SUPPLIER_NOT_FOUND' })
    expect(suppliersRead()).toBe(true)

    setUp({ created_journal_entry_id: 'je-1' })
    const outcome = await convert(false)
    expect(outcome).not.toMatchObject({ code: 'INBOX_PROPOSAL_ITEM_HANDLED' })
    expect(suppliersRead()).toBe(true)
  })
})
