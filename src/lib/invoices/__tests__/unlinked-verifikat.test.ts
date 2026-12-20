import { describe, it, expect, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { unlinkedVerifikatRefusal } from '../unlinked-verifikat'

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

  it('reads nothing for no invoices', async () => {
    expect(await ask('payment', [])).toBeNull()
    expect(findCalls('journal_entries', 'select')).toEqual([])
  })
})
