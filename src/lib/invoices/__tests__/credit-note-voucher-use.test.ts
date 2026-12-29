/**
 * What a kreditfaktura itself uses of the credit on its own verifikat, its
 * refund and the invoice it credits, and how the link reads it: the RPC's
 * count (20261227193710, 20261230003000), pinned against real
 * Postgres in tests/pg/credit-settles-once.pg.test.ts. Amounts are synthetic.
 */
import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { creditNoteUseFor, creditNoteVoucherUses } from '../credit-note-voucher-use'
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

/** The credited invoice, with the credit notes on it. */
const original = (paid: number, over: Record<string, unknown> = {}) => ({
  id: 'inv-original',
  total: 1000,
  paid_amount: paid,
  credit_notes: [credit('note-1', -1000, '2026-03-02')],
  ...over,
})
const credit = (id: string, total: number, created_at: string, over: Record<string, unknown> = {}) => ({
  id, total, created_at, status: 'sent', creation_complete: true, paid_amount: 0, journal_entry_id: `je-${id}`, ...over,
})

type Result = { data?: unknown; error?: unknown }

async function read(result: Result, ids = ['je-1'], then: Result[] = [{ data: [original(1000)] }]) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  for (const answer of [result, ...then]) enqueue(answer)
  return creditNoteVoucherUses(supabase as never, 'company-1', ids)
}

describe('creditNoteVoucherUses', () => {
  it('answers with what was paid back, positive, and the whole credit', async () => {
    expect(await read({ data: [note()] })).toEqual(
      new Map([['je-1', { invoiceId: 'note-1', amount: 400, currency: 'SEK', creditTotal: 1000, refunded: 400, ownInvoice: 0 }]]),
    )
  })

  const own = async (notes: Record<string, unknown>, ...then: Result[]) =>
    (await read({ data: [note({ paid_amount: 0, ...notes })] }, ['je-1'], then)).get('je-1')

  it('answers with what the invoice it credits had open: all of an unpaid one, the rest of a partly paid one', async () => {
    expect(await own({}, { data: [original(0)] })).toMatchObject({ amount: 1000, refunded: 0, ownInvoice: 1000 })
    expect(await own({}, { data: [original(400)] })).toMatchObject({ amount: 600, ownInvoice: 600 })
    expect(await own({ paid_amount: -100 }, { data: [original(400)] })).toMatchObject({ amount: 700, refunded: 100, ownInvoice: 600 })
  })

  it('takes nothing for a few öre the invoice was settled without', async () => {
    expect(await own({}, { data: [original(999.6)] })).toBeUndefined()
  })

  it('counts earlier credit notes on the invoice, less what those paid on another invoice', async () => {
    const credited = original(700, {
      credit_notes: [credit('note-1', -200, '2026-03-02'), credit('note-0', -300, '2026-03-01'), credit('note-2', -100, '2026-03-03')],
    })
    expect(await own({ total: -200 }, { data: [credited] }, { data: [] })).toBeUndefined()
    expect(
      await own({ total: -200 }, { data: [credited] }, {
        data: [
          { journal_entry_id: 'je-note-0', invoice_id: 'inv-other', amount: 150 },
          { journal_entry_id: 'je-note-0', invoice_id: 'note-0', amount: -300 },
        ],
      }),
    ).toMatchObject({ ownInvoice: 150 })
  })

  it('throws when the credited invoice cannot be read', async () => {
    await expect(own({}, { data: null, error: { message: 'timeout' } })).rejects.toThrow()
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

describe('creditNoteUseFor', () => {
  const use = (refunded: number, ownInvoice: number) => ({
    invoiceId: 'note-1', amount: refunded + ownInvoice, currency: 'EUR', creditTotal: 100, refunded, ownInvoice,
  })

  it('compares the invoice\'s part in the credit note\'s own currency only, unless it took the whole credit', () => {
    expect(creditNoteUseFor(use(0, 40), 'EUR')).toMatchObject({ amount: 40 })
    expect(creditNoteUseFor(use(0, 40), 'SEK')).toBeUndefined()
    expect(creditNoteUseFor(use(10, 40), 'SEK')).toMatchObject({ amount: 10, ownInvoice: 0 })
    expect(creditNoteUseFor(use(0, 100), 'SEK')).toMatchObject({ amount: 100, ownInvoice: 100 })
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
