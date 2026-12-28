/**
 * Which verifikat register a supplier's credit kept as an invoice of its own:
 * link_supplier_invoice_to_voucher refuses them as a payment (20261227193710),
 * pinned in tests/pg/credit-settles-once.pg.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { openCreditRegistrationIds } from '../supplier-open-credit'

async function read(result: { data?: unknown; error?: unknown }) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue(result)
  return openCreditRegistrationIds(supabase as never, 'company-1', ['je-1', 'je-2'])
}

describe('openCreditRegistrationIds', () => {
  it('names the registration of a credit below zero, not of a flagged credit note', async () => {
    expect(
      await read({
        data: [
          { registration_journal_entry_id: 'je-1', total: -1000, is_credit_note: false },
          { registration_journal_entry_id: 'je-2', total: -1000, is_credit_note: true },
        ],
      }),
    ).toEqual(new Set(['je-1']))
  })

  it('throws when the read fails', async () => {
    await expect(read({ data: null, error: { message: 'timeout' } })).rejects.toThrow()
  })
})
