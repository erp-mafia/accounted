import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { markMaybeSigned, maybeSignedOrders, readSignedTogether } from '../maybe-signed'

const COMPANY = 'company-1'

/** A payment the bank last reported unsigned, in signing 'signing-1'. */
const payment = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  company_id: COMPANY,
  batch_id: 'signing-1',
  status: 'submitted',
  signed_at: null,
  provider_payment_id: `pay-${id}`,
  provider_status_at: '2026-12-18T13:00:00Z',
  provider_not_found_at: null,
  ...overrides,
})

/** One the bank stopped finding an hour after it last answered about it. */
const lost = (id: string, overrides: Record<string, unknown> = {}) => payment(id, { provider_not_found_at: '2026-12-18T14:00:00Z', ...overrides })

const moved = (orderId: string, from: string) => ({
  company_id: COMPANY,
  payment_order_id: orderId,
  event_type: 'rebatched',
  detail: { from_batch_id: from },
})

type Payment = ReturnType<typeof payment>

async function maybe(orders: Payment[], beside: Payment[], events: Record<string, unknown>[] = []) {
  const { supabase } = createRowsMockSupabase({ payment_orders: [...orders, ...beside], payment_order_events: events })
  return [...(await maybeSignedOrders(supabase as never, COMPANY, orders))].sort()
}

describe('maybeSignedOrders', () => {
  it.each([
    ['one that was signed', payment('b', { status: 'awaiting_signature', signed_at: '2026-12-18T13:30:00Z' })],
    ['one that waits for a second signature', payment('b', { status: 'awaiting_second_signer', signed_at: '2026-12-18T13:30:00Z' })],
    ['one the bank paid', payment('b', { status: 'executed' })],
    ['one signed, and then let go here', payment('b', { status: 'cancelled', signed_at: '2026-12-18T13:30:00Z' })],
    ['one the bank does not find', lost('b')],
  ])('takes a payment the bank calls unsigned for one that may be signed beside %s', async (_case, other) => {
    expect(await maybe([payment('a')], [other])).toEqual(['a'])
  })

  it.each([
    ['another nobody signed', payment('b')],
    ['one the bank rejected before anyone signed', payment('b', { status: 'rejected' })],
    ['one cancelled unsigned', payment('b', { status: 'cancelled' })],
    ['one the bank finds again', lost('b', { provider_status_at: '2026-12-18T15:00:00Z' })],
    ['a signed one of another signing', payment('b', { batch_id: 'signing-2', status: 'accepted', signed_at: '2026-12-18T13:30:00Z' })],
    ['a signed one of another company', payment('b', { company_id: 'company-2', status: 'accepted', signed_at: '2026-12-18T13:30:00Z' })],
  ])('leaves it unsigned beside %s', async (_case, other) => {
    expect(await maybe([payment('a')], [other])).toEqual([])
  })

  it('reads the signings it was in before it was signed again as well: their BankID may have signed it', async () => {
    const again = payment('a', { batch_id: 'signing-2' })
    const left = payment('b', { status: 'accepted', signed_at: '2026-12-18T13:30:00Z' })
    expect(await maybe([again], [left], [moved('a', 'signing-1')])).toEqual(['a'])
    expect(await maybe([again], [left])).toEqual([])
  })

  it.each([
    ['one signed as far as we know', payment('a', { status: 'awaiting_signature' })],
    ['one the bank does not find itself', lost('a')],
    ['one the bank was never given', payment('a', { provider_payment_id: null })],
    ['one that has ended', payment('a', { status: 'cancelled' })],
  ])('says nothing of %s: it has a state of its own', async (_case, order) => {
    expect(await maybe([order], [payment('b', { status: 'accepted', signed_at: '2026-12-18T13:30:00Z' })])).toEqual([])
  })
})

describe('readSignedTogether', () => {
  it('answers the others of each payment, never the payment itself', async () => {
    const { supabase } = createRowsMockSupabase({ payment_orders: [payment('a'), payment('b'), payment('c', { batch_id: 'signing-2' })], payment_order_events: [] })
    const together = await readSignedTogether(supabase as never, COMPANY, [payment('a'), payment('b'), payment('c', { batch_id: 'signing-2' })])
    expect([...together].map(([id, others]) => [id, others.map((o) => o.id)])).toEqual([['a', ['b']], ['b', ['a']], ['c', []]])
  })

  it('reads nothing for payments in no signing', async () => {
    const db = createTableMockSupabase({})
    expect((await readSignedTogether(db.supabase as never, COMPANY, [{ id: 'a', batch_id: null }, { id: 'b' }])).size).toBe(0)
    expect(db.findCalls('payment_orders', 'select')).toEqual([])
    expect(db.findCalls('payment_order_events', 'select')).toEqual([])
  })

  it.each(['payment_orders', 'payment_order_events'])('throws a failed read of %s: not known is not none', async (table) => {
    const db = createTableMockSupabase({ payment_orders: { data: [] }, payment_order_events: { data: [] }, [table]: { data: null, error: { message: 'boom' } } })
    await expect(readSignedTogether(db.supabase as never, COMPANY, [payment('a')])).rejects.toMatchObject({ message: 'boom' })
  })
})

describe('markMaybeSigned', () => {
  it('marks those that may be signed, and leaves the others as they are', async () => {
    const [a, b, c] = [payment('a'), lost('b'), payment('c', { batch_id: null })]
    const { supabase } = createRowsMockSupabase({ payment_orders: [a, b, c], payment_order_events: [] })
    expect(await markMaybeSigned(supabase as never, COMPANY, [a, b, c])).toEqual([{ ...a, maybe_signed: true }, b, c])
  })
})
