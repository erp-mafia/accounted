import { describe, it, expect, vi } from 'vitest'
import {
  confirmFailure,
  createBeforeSend,
  numberBeforeCreate,
  type CreateBeforeSendInput,
} from '@/lib/invoices/create-before-send'

interface Call {
  url: string
  method: string
  body: unknown
}

/** A fetch stub answering each call in turn, recording what was asked. */
function stubFetch(responses: Array<{ status?: number; json: unknown } | Error>) {
  const calls: Call[] = []
  const queue = [...responses]
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    const next = queue.shift() ?? { status: 500, json: { error: { code: 'UNEXPECTED_CALL' } } }
    if (next instanceof Error) throw next
    return new Response(JSON.stringify(next.json), { status: next.status ?? 200 })
  })
  return { fetchImpl, calls }
}

const NOT_DRAFT = { status: 409, json: { error: { code: 'INVOICE_FINALIZE_NOT_DRAFT', message: 'x' } } }

function input(overrides: Partial<CreateBeforeSendInput> = {}): CreateBeforeSendInput {
  return {
    invoiceId: 'inv-1',
    invoiceNumber: null,
    continuation: null,
    reread: vi.fn(async () => null),
    ...overrides,
  }
}

describe('createBeforeSend', () => {
  it('creates an unnumbered draft through the finalize step and hands back its number', async () => {
    const { fetchImpl, calls } = stubFetch([{ json: { data: { id: 'inv-1', invoice_number: '1043' } } }])
    const result = await createBeforeSend(input(), fetchImpl)
    expect(calls.map((c) => [c.method, c.url])).toEqual([['POST', '/api/invoices/inv-1/finalize']])
    expect(result).toEqual({ ok: true, invoiceNumber: '1043', created: true })
  })

  it('continues the series first where the confirm said it would, then creates', async () => {
    const { fetchImpl, calls } = stubFetch([
      { json: { data: {} } },
      { json: { data: { invoice_number: 'F-2001' } } },
    ])
    const result = await createBeforeSend(
      input({ continuation: { number: 'F-2001', highest: 'F-2000', nextInvoiceNumber: 2001 } }),
      fetchImpl,
    )
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['PUT', '/api/settings'],
      ['POST', '/api/invoices/inv-1/finalize'],
    ])
    expect(calls[0].body).toEqual({ next_invoice_number: 2001 })
    expect(result).toEqual({ ok: true, invoiceNumber: 'F-2001', created: true })
  })

  it('stops before the create when the series cannot be continued', async () => {
    const refusal = { error: { code: 'FORBIDDEN' } }
    const { fetchImpl, calls } = stubFetch([{ status: 403, json: refusal }])
    const result = await createBeforeSend(
      input({ continuation: { number: 'F-2001', highest: 'F-2000', nextInvoiceNumber: 2001 } }),
      fetchImpl,
    )
    expect(calls).toHaveLength(1)
    expect(result).toEqual({ ok: false, stage: 'series', status: 0, error: refusal })
  })

  it('a refused create numbers nothing and says why', async () => {
    const refusal = { error: { code: 'INVOICE_CUSTOMER_MISSING' } }
    const { fetchImpl } = stubFetch([{ status: 400, json: refusal }])
    const reread = vi.fn(async () => null)
    const result = await createBeforeSend(input({ reread }), fetchImpl)
    expect(result).toEqual({ ok: false, stage: 'finalize', status: 400, error: refusal })
    expect(reread).not.toHaveBeenCalled()
  })

  it('a create that never answers is a failed create, not a throw', async () => {
    const { fetchImpl } = stubFetch([new TypeError('Failed to fetch')])
    const result = await createBeforeSend(input(), fetchImpl)
    expect(result).toMatchObject({ ok: false, stage: 'finalize', status: 0 })
  })

  it('the press after a failed send skips the create: the number is known, nothing is asked', async () => {
    const first = stubFetch([{ json: { data: { invoice_number: '1043' } } }])
    const created = await createBeforeSend(input(), first.fetchImpl)
    expect(created).toEqual({ ok: true, invoiceNumber: '1043', created: true })
    // The send failed; the retry carries the number the first press got.
    const retry = stubFetch([])
    const again = await createBeforeSend(input({ invoiceNumber: '1043' }), retry.fetchImpl)
    expect(retry.calls).toHaveLength(0)
    expect(again).toEqual({ ok: true, invoiceNumber: '1043', created: false })
  })

  it('a numbered draft (read again by the page) goes straight on, never continuing the series twice', async () => {
    const { fetchImpl, calls } = stubFetch([])
    const result = await createBeforeSend(
      input({ invoiceNumber: '1043', continuation: { number: 'F-2001', highest: 'F-2000', nextInvoiceNumber: 2001 } }),
      fetchImpl,
    )
    expect(calls).toHaveLength(0)
    expect(result).toEqual({ ok: true, invoiceNumber: '1043', created: false })
  })

  it('a double press or a second tab: the second create is refused and sends the number the first gave', async () => {
    const { fetchImpl, calls } = stubFetch([{ json: { data: { invoice_number: '1043' } } }, NOT_DRAFT])
    const reread = vi.fn(async () => ({ status: 'draft', invoice_number: '1043' }))
    const [a, b] = await Promise.all([
      createBeforeSend(input({ reread }), fetchImpl),
      createBeforeSend(input({ reread }), fetchImpl),
    ])
    expect(calls.filter((c) => c.url.endsWith('/finalize'))).toHaveLength(2)
    expect(a).toEqual({ ok: true, invoiceNumber: '1043', created: true })
    expect(b).toEqual({ ok: true, invoiceNumber: '1043', created: false })
  })

  it('a create refused because the invoice was already sent elsewhere stops', async () => {
    const { fetchImpl } = stubFetch([NOT_DRAFT])
    const reread = vi.fn(async () => ({ status: 'sent', invoice_number: '1043' }))
    const result = await createBeforeSend(input({ reread }), fetchImpl)
    expect(result).toEqual({ ok: false, stage: 'finalize', status: 409, error: NOT_DRAFT.json })
  })

  it('a create whose answer names no number reads the invoice for it', async () => {
    const { fetchImpl } = stubFetch([{ json: { data: {} } }])
    const reread = vi.fn(async () => ({ status: 'draft', invoice_number: '1043' }))
    expect(await createBeforeSend(input({ reread }), fetchImpl)).toEqual({ ok: true, invoiceNumber: '1043', created: true })
    const unread = vi.fn(async () => null)
    expect(await createBeforeSend(input({ reread: unread }), stubFetch([{ json: { data: {} } }]).fetchImpl)).toMatchObject({
      ok: false,
      stage: 'finalize',
    })
  })
})

describe('numberBeforeCreate and confirmFailure: what a press creates from, and what its footer says', () => {
  it('a press creates from the number an earlier press got, else the row', () => {
    expect(numberBeforeCreate(null, null)).toBeNull()
    expect(numberBeforeCreate(null, undefined)).toBeNull()
    expect(numberBeforeCreate(null, '1043')).toBe('1043')
    expect(numberBeforeCreate('1043', null)).toBe('1043')
  })

  it('names the failure by where it happened', () => {
    expect(confirmFailure('create', null)).toBe('create_failed')
    expect(confirmFailure('create', '1043')).toBe('create_failed')
    expect(confirmFailure('send', '1043')).toBe('saved_not_sent')
    // A numbered draft that only sends: the plain send's line.
    expect(confirmFailure('send', null)).toBe('send_failed')
  })

  it('a press that creates and whose send fails, then a second press: one finalize, then the send alone', async () => {
    const { fetchImpl, calls } = stubFetch([{ json: { data: { invoice_number: '1043' } } }])
    let gotHere: string | null = null

    // First press: created, then (in the dialog) the send fails.
    const first = await createBeforeSend(input({ invoiceNumber: numberBeforeCreate(gotHere, null) }), fetchImpl)
    expect(first).toEqual({ ok: true, invoiceNumber: '1043', created: true })
    if (first.ok) gotHere = first.invoiceNumber
    expect(confirmFailure('send', gotHere)).toBe('saved_not_sent')

    // Second press, before the page has read the invoice again.
    const second = await createBeforeSend(input({ invoiceNumber: numberBeforeCreate(gotHere, null) }), fetchImpl)
    expect(second).toEqual({ ok: true, invoiceNumber: '1043', created: false })
    expect(calls.filter((c) => c.url.endsWith('/finalize'))).toHaveLength(1)
  })

  it('a create that fails says so, and nothing was numbered', async () => {
    const { fetchImpl } = stubFetch([{ status: 400, json: { error: { code: 'INVOICE_CUSTOMER_MISSING' } } }])
    const result = await createBeforeSend(input({ invoiceNumber: numberBeforeCreate(null, null) }), fetchImpl)
    expect(result.ok).toBe(false)
    expect(confirmFailure('create', null)).toBe('create_failed')
  })
})
