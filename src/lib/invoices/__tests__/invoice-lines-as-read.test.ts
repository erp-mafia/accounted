import { beforeEach, describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { invoiceLinesAsRead, sameInvoiceLines } from '../invoice-lines-as-read'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const lines = (...ids: string[]) => ids.map((id) => ({ id }))

describe('sameInvoiceLines', () => {
  it('is the same lines in any order, and none is the same as none', () => {
    expect(sameInvoiceLines(lines('a', 'b'), lines('b', 'a'))).toBe(true)
    expect(sameInvoiceLines([], [])).toBe(true)
  })

  it.each([
    ['replaced, as a save of the draft leaves them', lines('a', 'b'), lines('c', 'd')],
    ['one more', lines('a'), lines('a', 'b')],
    ['one less', lines('a', 'b'), lines('a')],
    ['none left', lines('a'), []],
    ['the first ones', [], lines('a')],
  ])('is not the same: %s', (_case, read, now) => {
    expect(sameInvoiceLines(read, now)).toBe(false)
  })
})

describe('invoiceLinesAsRead', () => {
  beforeEach(() => reset())

  it('reads the lines of this invoice again and compares them', async () => {
    enqueue({ data: lines('a', 'b'), error: null })
    enqueue({ data: lines('c'), error: null })

    expect(await invoiceLinesAsRead(supabase as never, 'inv-1', lines('a', 'b'))).toBe(true)
    expect(await invoiceLinesAsRead(supabase as never, 'inv-1', lines('a', 'b'))).toBe(false)
    expect(findCalls('invoice_items', 'eq')).toEqual([['invoice_id', 'inv-1'], ['invoice_id', 'inv-1']])
  })

  it('throws when they cannot be read: that is not an invoice without lines', async () => {
    enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })

    await expect(invoiceLinesAsRead(supabase as never, 'inv-1', [])).rejects.toMatchObject({ code: '57014' })
  })
})
