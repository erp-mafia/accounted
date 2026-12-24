import { beforeEach, describe, expect, it } from 'vitest'
import { createQueuedMockSupabase, makeInvoice } from '@/tests/helpers'
import type { Invoice } from '@/types'
import { bookingRowsMadeFrom, invoiceLinesAsRead } from '../invoice-as-read'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const lines = (...ids: string[]) => ids.map((id) => ({ id }))

describe('invoiceLinesAsRead', () => {
  beforeEach(() => reset())

  const asRead = (read: Array<{ id: string }>, now: Array<{ id: string }>) => {
    enqueue({ data: now, error: null })
    return invoiceLinesAsRead(supabase as never, 'inv-1', read)
  }

  it('reads the lines of this invoice again: the same ones in any order, or still none', async () => {
    expect(await asRead(lines('a', 'b'), lines('b', 'a'))).toBe(true)
    expect(await asRead([], [])).toBe(true)
    expect(findCalls('invoice_items', 'eq')).toEqual([['invoice_id', 'inv-1'], ['invoice_id', 'inv-1']])
  })

  it.each([
    ['replaced, as a save of the draft leaves them', lines('a', 'b'), lines('c', 'd')],
    ['one more', lines('a'), lines('a', 'b')],
    ['one less', lines('a', 'b'), lines('a')],
    ['none left', lines('a'), []],
    ['the first ones', [], lines('a')],
  ])('tells other lines: %s', async (_case, read, now) => {
    expect(await asRead(read, now)).toBe(false)
  })

  it('throws when they cannot be read: that is not an invoice without lines', async () => {
    enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })

    await expect(invoiceLinesAsRead(supabase as never, 'inv-1', [])).rejects.toMatchObject({ code: '57014' })
  })
})

describe('bookingRowsMadeFrom', () => {
  const invoice = {
    ...makeInvoice({ vat_treatment: 'exempt', delivery_country: null, default_dimensions: { '1': 'KS1', '6': 'P1' } }),
    items: lines('a', 'b'),
  }
  const changed = (change: Partial<Omit<Invoice, 'items'>> & { items?: Array<{ id: string }> }) => bookingRowsMadeFrom({ ...invoice, ...change })

  it('is the same for the invoice read again, and after a send that was refused', () => {
    expect(changed({ items: lines('b', 'a'), default_dimensions: { '6': 'P1', '1': 'KS1' } })).toBe(bookingRowsMadeFrom(invoice))
    expect(
      changed({ invoice_number: 'F-1', ore_rounding: true, payment_link_url: 'https://pay.example/1' }),
    ).toBe(bookingRowsMadeFrom(invoice))
  })

  it.each<[string, Parameters<typeof changed>[0]]>([
    ['its lines', { items: lines('c', 'd') }],
    ['the VAT treatment, moved by a VIES check of the customer', { vat_treatment: 'reverse_charge' }],
    ['the country the goods go to', { delivery_country: 'DE' }],
    ['the dimensions', { default_dimensions: { '1': 'KS1' } }],
    ['the amounts', { total: 1 }],
    ['the rate', { currency: 'EUR', exchange_rate: 11.5 }],
  ])('is another one when the invoice was changed: %s', (_what, change) => {
    expect(changed(change)).not.toBe(bookingRowsMadeFrom(invoice))
  })
})
