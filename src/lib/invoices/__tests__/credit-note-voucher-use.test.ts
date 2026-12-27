/**
 * What a kreditfaktura's refund uses of the credit on its own verifikat, and
 * how the link reads it: the RPC's count (20261227193710), pinned against real
 * Postgres in tests/pg/credit-settles-once.pg.test.ts. Amounts are synthetic.
 */
import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { creditNoteRefundUses } from '../credit-note-voucher-use'
import { creditIsSpent, voucherCapacity, type VoucherPaymentUse } from '../voucher-matching-shared'

const note = (over: Record<string, unknown> = {}) => ({
  id: 'note-1',
  journal_entry_id: 'je-1',
  credited_invoice_id: 'inv-original',
  total: -1000,
  paid_amount: -400,
  currency: 'SEK',
  ...over,
})

async function read(result: { data?: unknown; error?: unknown }, ids = ['je-1']) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue(result)
  return creditNoteRefundUses(supabase as never, 'company-1', ids)
}

describe('creditNoteRefundUses', () => {
  it('answers with what was paid back, positive, and the whole credit', async () => {
    expect(await read({ data: [note()] })).toEqual(
      new Map([['je-1', { invoiceId: 'note-1', amount: 400, currency: 'SEK', creditTotal: 1000 }]]),
    )
  })

  it('has nothing for a credit note nobody refunded, or one that was never linked to an invoice', async () => {
    expect((await read({ data: [note({ paid_amount: 0 }), note({ paid_amount: null })] })).size).toBe(0)
    expect((await read({ data: [note({ credited_invoice_id: null })] })).size).toBe(0)
  })

  it('throws when the read fails: an unread refund is not free credit', async () => {
    await expect(read({ data: null, error: { message: 'timeout' } })).rejects.toThrow()
  })

  it('reads nothing without a voucher', async () => {
    expect((await read({ error: { message: 'not asked' } }, [])).size).toBe(0)
  })
})

describe('a credit used by its refund', () => {
  const use = (amount: number, creditTotal = 1000) => ({ invoiceId: 'note-1', amount, currency: 'SEK', creditTotal })
  const row = (amount: number): VoucherPaymentUse => ({ invoiceId: 'inv-other', amount, currency: 'SEK' })

  it('leaves the rest of it to another invoice', () => {
    expect(voucherCapacity({ amount: 1000 }, [use(400)], 'inv-1', 'SEK')).toEqual({ left: 600, used: 400 })
    expect(voucherCapacity({ amount: 1000 }, [row(300), use(400)], 'inv-1', 'SEK')).toEqual({ left: 300, used: 700 })
  })

  it('is spent at its total, whatever öre the verifikat rounded', () => {
    expect(voucherCapacity({ amount: 1000 }, [use(1000)], 'inv-1', 'SEK')).toBeNull()
    expect(voucherCapacity({ amount: 1000 }, [use(999.75, 999.75)], 'inv-1', 'SEK')).toBeNull()
    expect(creditIsSpent([row(999.75)], 999.75)).toBe(false)
  })
})
