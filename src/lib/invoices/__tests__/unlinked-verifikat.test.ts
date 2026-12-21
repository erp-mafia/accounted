import { describe, it, expect, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { unlinkedVerifikat, unlinkedVerifikatRefusal } from '../unlinked-verifikat'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const ask = (booking: Parameters<typeof unlinkedVerifikatRefusal>[3], ids = ['inv-1']) =>
  unlinkedVerifikatRefusal(supabase as never, 'company-1', ids, booking)
const entry = { id: 'je-1', source_id: 'inv-1', source_type: 'invoice_cash_payment', voucher_series: 'A', voucher_number: 7 }

describe('unlinkedVerifikatRefusal', () => {
  beforeEach(() => reset())

  it('finds nothing when no verifikat is posted for the invoice', async () => {
    enqueue({ data: [], error: null })
    expect(await ask('payment')).toBeNull()
    expect(findCalls('journal_entries', 'eq')).toEqual([['company_id', 'company-1'], ['status', 'posted']])
  })

  it('names the verifikat no payment row names', async () => {
    enqueue({ data: [{ ...entry, id: 'je-0' }, entry], error: null })
    enqueue({ data: [{ journal_entry_id: 'je-0' }], error: null })
    expect(await ask('payment')).toEqual({
      code: 'VOUCHER_POSTED_NOT_LINKED',
      details: { journal_entry_id: 'je-1', voucher: 'A7', invoice_id: 'inv-1' },
    })
  })

  it('lets a further part payment through: the earlier one is linked', async () => {
    enqueue({ data: [entry], error: null })
    enqueue({ data: [{ journal_entry_id: 'je-1' }], error: null })
    expect(await ask('payment_with_sale')).toBeNull()
  })

  // A payment writes its row before paid_amount.
  const verifikat = (id: string, number: number, status = 'posted', source_type = 'invoice_paid') =>
    ({ id, status, source_type, voucher_series: 'A', voucher_number: number })
  it.each([
    ['names the newest payment when the rows exceed what the invoice counts', 1250, 500, verifikat('je-1', 7), 'je-1'],
    ['names the refund a credit note never counted', -1250, -500, verifikat('je-1', 7), 'je-1'],
    ['names the rättelse a stopped payment was moved to', 1250, 500, verifikat('je-rattelse', 9, 'posted', 'correction'), 'je-rattelse'],
    ['names the payment, not a verifikat linked by hand after it', 1250, 300, verifikat('je-hand', 9, 'posted', 'manual'), 'je-0'],
    ['lets a further part payment through when the invoice counts every row', 1250, 800, verifikat('je-1', 7), null],
    ['does not count a row left on a reversed verifikat', 1250, 500, verifikat('je-1', 7, 'reversed'), null],
    ['does not count a row whose verifikat is gone', 1250, 500, null, null],
  ])('%s', async (_label, total, paid, second, named) => {
    const sign = Math.sign(total)
    enqueue({ data: [{ ...entry, id: 'je-0' }], error: null })
    enqueue({
      data: [
        { journal_entry_id: 'je-0', invoice_id: 'inv-1', amount: 500 * sign, created_at: '2026-03-10T08:00:00Z', journal_entry: verifikat('je-0', 6) },
        { journal_entry_id: second?.id ?? null, invoice_id: 'inv-1', amount: 300 * sign, created_at: '2026-03-11T08:00:00Z', journal_entry: second },
      ],
      error: null,
    })
    enqueue({ data: [{ id: 'inv-1', journal_entry_id: 'je-sale', credited_invoice_id: null, total, paid_amount: paid }], error: null })
    expect((await ask('payment'))?.details.journal_entry_id ?? null).toBe(named)
  })

  it.each([
    ['lets a sale the invoice itself names through', 'je-1', true],
    ['refuses a sale the invoice does not name', null, false],
  ])('%s', async (_label, named, passes) => {
    enqueue({ data: [{ ...entry, source_type: 'invoice_created' }], error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: [{ journal_entry_id: named }], error: null })
    expect((await ask('payment_with_sale')) === null).toBe(passes)
  })

  // A credit note's own verifikat can be posted as an invoice_paid: it books
  // the credit, not a refund. On an invoice the same type is a payment.
  it.each([
    ['lets the verifikat a credit note names as its own through', { credited_invoice_id: 'inv-0', total: -1250 }, true],
    ['refuses a payment verifikat an invoice names as its own', { credited_invoice_id: null, total: 1250 }, false],
  ])('%s', async (_label, facts, passes) => {
    enqueue({ data: [{ ...entry, source_type: 'invoice_paid' }], error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: [{ journal_entry_id: 'je-1', ...facts }], error: null })
    expect((await ask('payment')) === null).toBe(passes)
  })

  // A sale on 1510 that stands is linked by its own door, and a payment on 1510 needs it.
  it.each([
    ['payment', ['invoice_paid', 'invoice_cash_payment']],
    ['sale', ['invoice_cash_payment']],
    ['payment_with_sale', ['invoice_paid', 'invoice_cash_payment', 'invoice_created']],
  ] as const)('%s asks for what would book the same thing', async (booking, types) => {
    enqueue({ data: [], error: null })
    await ask(booking)
    expect(findCalls('journal_entries', 'in')).toEqual([['source_id', ['inv-1']], ['source_type', types]])
  })

  it.each([
    ['the verifikat', [{ data: null, error: { message: 'timeout' } }]],
    ['the payment rows', [{ data: [entry], error: null }, { data: null, error: { message: 'timeout' } }]],
    ['the invoice', [{ data: [entry], error: null }, { data: [], error: null }, { data: null, error: { message: 'timeout' } }]],
  ])('throws when %s cannot be read: that is not "none"', async (_what, answers) => {
    answers.forEach((answer) => enqueue(answer))
    await expect(ask('payment')).rejects.toThrow()
  })

  describe('for a supplier invoice', () => {
    const payment = { id: 'je-1', source_id: 'si-1', source_type: 'supplier_invoice_paid', voucher_series: 'B', voucher_number: 4 }
    const row = (id: string, amount: number, created_at: string) =>
      ({ journal_entry_id: id, invoice_id: 'si-1', amount, created_at, journal_entry: { ...payment, id, status: 'posted' } })
    const invoice = (paid: number, named: string | null = null) => ({ id: 'si-1', payment_journal_entry_id: named, paid_amount: paid })

    it.each([
      ['refuses a payment nothing names', [], invoice(0), 'je-1'],
      ['lets an earlier part payment its row names through', [row('je-1', 500, '2026-03-10')], invoice(500), null],
      ['lets a payment the invoice itself names through, row or no row', [], invoice(500, 'je-1'), null],
      ['refuses a payment whose row the invoice never counted', [row('je-0', 500, '2026-03-10'), row('je-1', 300, '2026-03-11')], invoice(500, 'je-0'), 'je-1'],
      ['lets a counted supplier credit below zero through', [row('je-1', -500, '2026-03-10')], invoice(-500), null],
    ])('%s', async (_label, rows, paid, named) => {
      enqueue({ data: [payment], error: null })
      enqueue({ data: rows, error: null })
      enqueue({ data: [paid], error: null })
      expect((await ask('supplier_payment', ['si-1']))?.details.journal_entry_id ?? null).toBe(named)
      expect(findCalls('journal_entries', 'in')).toEqual([
        ['source_id', ['si-1']],
        ['source_type', ['supplier_invoice_paid', 'supplier_invoice_cash_payment']],
      ])
    })

    it('answers every invoice that has one, for the doors that take many', async () => {
      enqueue({ data: [payment, { ...payment, id: 'je-2', source_id: 'si-2', voucher_number: 5 }], error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: [], error: null })
      const standing = await unlinkedVerifikat(supabase as never, 'company-1', ['si-1', 'si-2', 'si-3'], 'supplier_payment')
      expect([...standing].map(([id, details]) => [id, details.voucher])).toEqual([['si-1', 'B4'], ['si-2', 'B5']])
    })

    it.each([
      ['the payment rows', [{ data: null, error: { message: 'timeout' } }]],
      ['the supplier invoice', [{ data: [], error: null }, { data: null, error: { message: 'timeout' } }]],
    ])('throws when %s cannot be read', async (_what, answers) => {
      enqueue({ data: [payment], error: null })
      answers.forEach((answer) => enqueue(answer))
      await expect(ask('supplier_payment', ['si-1'])).rejects.toThrow()
    })
  })

  it('reads nothing for no invoices', async () => {
    expect(await ask('payment', [])).toBeNull()
    expect(findCalls('journal_entries', 'select')).toEqual([])
  })
})
