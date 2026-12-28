/**
 * An approval whose write the database refuses by a rule it names (the HINT of
 * a trigger, hintedRefusalCode) answers with that rule's code and words, so
 * the approver and the agent that staged the proposal read what to do, not
 * that something went wrong.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makePayingCashAccount } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))

import { commitPendingOperation } from '../commit'

const INVOICE_ID = '11111111-1111-4111-8111-111111111111'

/** A payment file staged for one approved invoice. */
const staged = {
  id: 'op-1',
  user_id: 'user-1',
  company_id: 'company-1',
  operation_type: 'create_supplier_payment_batch',
  status: 'pending',
  title: 'Skapa betalfil',
  params: { items: [{ supplier_invoice_id: INVOICE_ID }] },
  preview_data: {},
  result_data: null,
  actor_type: 'user',
  actor_id: null,
  actor_label: null,
  risk_level: 'high',
  created_at: '2026-12-01T00:00:00Z',
  resolved_at: null,
  updated_at: '2026-12-01T00:00:00Z',
} as unknown as PendingOperation

const books = (rpc: { data?: unknown; error?: unknown }) =>
  createTableMockSupabase({
    pending_operations: { data: { id: 'op-1' } },
    companies: { data: { name: 'Testbolaget AB', org_number: '556677-8899' } },
    company_settings: { data: { company_name: 'Testbolaget AB', iban: 'SE4550000000058398257466', bic: 'ESSESESS', clearing_number: null, bank_name: null } },
    cash_accounts: { data: [makePayingCashAccount()] },
    supplier_invoices: {
      data: [
        {
          id: INVOICE_ID,
          status: 'approved',
          approved_at: '2026-08-01T10:00:00Z',
          due_date: '2099-08-20',
          remaining_amount: 737.5,
          currency: 'SEK',
          is_credit_note: false,
          payment_reference: null,
          supplier_invoice_number: 'F-1001',
          supplier: { id: 'sup-1', name: 'Exempel Bygg AB', bankgiro: '5050-1055', plusgiro: null, bank_account: null, clearing_number: null, account_number: null },
        },
      ],
    },
    'rpc:create_supplier_payment_batch': rpc,
  })

const approve = (db: ReturnType<typeof books>) => commitPendingOperation(db.supabase as never, 'user-1', 'company-1', staged)

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('an approval the database refuses by a rule it names', () => {
  it('answers the code and the words of the rule: here a payment like one the bank does not find', async () => {
    const db = books({ data: null, error: { code: '23514', message: 'the bank does not find a payment of the same amount to the same payee', details: null, hint: 'same_payment_not_found_at_bank' } })

    const result = await approve(db)

    // Closed, not waiting: it is proposed again once a person has answered.
    expect(result).toMatchObject({ status: 'rejected', http_status: 409, code: 'SAME_PAYMENT_NOT_FOUND_AT_BANK', error: expect.stringContaining('Kolla i internetbanken') })
    expect(db.findCalls('rpc:create_supplier_payment_batch', 'rpc')).toHaveLength(1)
  })
})
