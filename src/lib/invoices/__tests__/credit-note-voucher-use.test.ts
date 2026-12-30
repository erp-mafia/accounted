/**
 * What a kreditfaktura itself uses of the credit on its own verifikat, its
 * refund and the invoice it credits, and how the link reads it: the RPC's
 * count (20261227193710, 20261230003000), pinned against real
 * Postgres in tests/pg/credit-settles-once.pg.test.ts. Amounts are synthetic.
 */
import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { creditNoteUseFor, creditNoteVoucherUses, type CreditNoteVoucherUse } from '../credit-note-voucher-use'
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
      new Map([['je-1', { invoiceId: 'note-1', amount: 400, currency: 'SEK', creditTotal: 1000, refunded: 400, ownInvoice: 0, exchangeRate: null, hasDeduction: false }]]),
    )
  })

  const own = async (notes: Record<string, unknown>, ...then: Result[]) =>
    (await read({ data: [note({ paid_amount: 0, ...notes })] }, ['je-1'], then)).get('je-1')

  it('answers with what the invoice it credits had open: all of an unpaid one, the rest of a partly paid one', async () => {
    expect(await own({}, { data: [original(0)] })).toMatchObject({ amount: 1000, refunded: 0, ownInvoice: 1000 })
    expect(await own({}, { data: [original(400)] })).toMatchObject({ amount: 600, ownInvoice: 600 })
    expect(await own({ paid_amount: -100 }, { data: [original(400)] })).toMatchObject({ amount: 700, refunded: 100, ownInvoice: 600 })
  })

  it('has nothing for an invoice paid in full, or marked paid before the amount was recorded', async () => {
    expect(await own({}, { data: [original(1000)] })).toBeUndefined()
    expect(await own({}, { data: [original(0, { status: 'paid', paid_amount: null })] })).toBeUndefined()
    expect(await own({}, { data: [original(0, { status: 'credited', paid_amount: null })] })).toMatchObject({ ownInvoice: 1000 })
  })

  it('counts earlier credit notes on the invoice, less what those paid on another invoice', async () => {
    const credited = original(700, {
      credit_notes: [credit('note-1', -200, '2026-03-02'), credit('note-0', -300, '2026-03-01'), credit('note-2', -100, '2026-03-03')],
    })
    expect(await own({ total: -200 }, { data: [credited] }, { data: [] })).toBeUndefined()
    expect(
      await own({ total: -200 }, { data: [credited] }, {
        data: [
          { journal_entry_id: 'je-note-0', invoice_id: 'inv-other', amount: 150, currency: 'SEK' },
          { journal_entry_id: 'je-note-0', invoice_id: 'note-0', amount: -300 },
        ],
      }),
    ).toMatchObject({ ownInvoice: 150 })
    // Paid an invoice in euro with its whole kronor side: all of it is used.
    expect(
      await own({ total: -200 }, { data: [credited] }, {
        data: [{ journal_entry_id: 'je-note-0', invoice_id: 'inv-eur', amount: 27.5, currency: 'EUR', payment_exchange_rate: 10.91 }],
      }),
    ).toMatchObject({ ownInvoice: 300 })
  })

  it('ROT: whole totals throughout, so an earlier credit note takes the share off once', async () => {
    // 25 000 (7 500 Skatteverket's), 10 000 paid, 10 000 (3 000) credited before:
    // the customer had 17 500 - 10 000 - 7 000 = 500 open.
    const rot = original(10000, {
      total: 25000,
      credit_notes: [credit('note-1', -15000, '2026-03-02'), credit('note-0', -10000, '2026-03-01')],
    })
    const read = await own({ total: -15000, deduction_total: 4500 }, { data: [rot] }, { data: [] })
    expect(read).toMatchObject({ ownInvoice: 5000, creditTotal: 15000, hasDeduction: true })
    expect(creditNoteUseFor(read!, 'SEK', 10500)).toMatchObject({ amount: 500, creditTotal: 10500 })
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
  const use = (refunded: number, ownInvoice: number, over: Partial<CreditNoteVoucherUse> = {}): CreditNoteVoucherUse => ({
    invoiceId: 'note-1', amount: refunded + ownInvoice, currency: 'SEK', creditTotal: 1000, refunded, ownInvoice, exchangeRate: null, hasDeduction: false, ...over,
  })

  it('takes nothing for a few öre the invoice was settled without', () => {
    expect(creditNoteUseFor(use(0, 0.4), 'SEK', 1000)).toBeUndefined()
    expect(creditNoteUseFor(use(400, 0.4), 'SEK', 1000)).toMatchObject({ amount: 400, ownInvoice: 0 })
    expect(creditNoteUseFor(use(0, 1000), 'SEK', 1000)).toMatchObject({ amount: 1000, ownInvoice: 1000 })
  })

  it('a credit note in euro uses kronor at its own rate', () => {
    const eur = { currency: 'EUR', creditTotal: 1000, exchangeRate: 11 }
    expect(creditNoteUseFor(use(0, 400, eur), 'SEK', 11000)).toMatchObject({ amount: 4400, currency: 'SEK', creditTotal: 11000 })
    expect(creditNoteUseFor(use(0, 400, eur), 'EUR', 1000)).toMatchObject({ amount: 400, currency: 'EUR', creditTotal: 1000 })
  })

  it('counts cents: only kronor have öresavrundning', () => {
    // 100 EUR paid with 99,50, credited in full at 11.
    const eur = { currency: 'EUR', creditTotal: 100, exchangeRate: 11 }
    expect(creditNoteUseFor(use(0, 0.5, eur), 'SEK', 1100)).toMatchObject({ amount: 5.5, creditTotal: 1100 })
    expect(creditNoteUseFor(use(0, 0.5, eur), 'EUR', 100)).toMatchObject({ amount: 0.5 })
  })

  it('leaves an invoice in another currency none of a kronor credit that is partly used', () => {
    expect(creditNoteUseFor(use(0, 900), 'EUR', 90)).toMatchObject({ ownInvoice: 1000, creditTotal: 1000 })
  })

  it('ROT/RUT: only what the verifikat has on 151x counts, on both sides', () => {
    // 25 000 with 7 500 of it Skatteverket's, the customer's 17 500 paid.
    const rot = { creditTotal: 25000, hasDeduction: true }
    expect(creditNoteUseFor(use(0, 7500, rot), 'SEK', 17500)).toBeUndefined()
    expect(creditNoteUseFor(use(0, 7500, rot), 'SEK', 25000)).toMatchObject({ amount: 7500, creditTotal: 25000 })
    expect(creditNoteUseFor(use(0, 25000, rot), 'SEK', 17500)).toMatchObject({ amount: 17500, creditTotal: 17500 })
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
