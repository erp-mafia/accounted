/**
 * An inbox item id that is not a UUID, over a real PostgREST. Postgres refuses
 * it as a uuid (22P02), and the item routes that read the item themselves
 * answered that as a 500. Each now reads it as a miss and answers 404, as it
 * answers an id that names no item. The fake gateway of the unit tests cannot
 * show this: it does not type its columns, so it answers such an id with no
 * row. (/credit-target answers it 400 VALIDATION_ERROR through the generic
 * mapping of 22P02, a 4xx already, and is left as it is.)
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { ExtensionContext } from '@/lib/extensions/types'
import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import { createMockRequest, testRoutes } from '@/tests/helpers'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const NOT_A_UUID = 'not-a-uuid'

function route(method: string, path: string) {
  const found = testRoutes(invoiceInboxExtension).find((r) => r.method === method && r.path === path)
  if (!found) throw new Error(`no route ${method} ${path}`)
  return found
}

function buildCtx() {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const ctx = {
    userId: randomUUID(),
    companyId: randomUUID(),
    extensionId: 'invoice-inbox',
    supabase,
    emit: vi.fn(),
    settings: { get: vi.fn(), set: vi.fn() },
    log,
    services: {},
  } as unknown as ExtensionContext
  return { ctx, log }
}

const request = (method: string, suffix: string, body?: unknown) =>
  createMockRequest(`/items/${NOT_A_UUID}${suffix}?_id=${NOT_A_UUID}`, { method, ...(body ? { body } : {}) })

/** A body each write route parses before it reads the item, so the read is what answers. */
const BOOK_DIRECT_BODY = {
  fiscal_period_id: randomUUID(),
  entry_date: '2026-03-02',
  description: 'Kontorsmaterial',
  lines: [
    { account_number: '6110', debit_amount: 500, credit_amount: 0 },
    { account_number: '1930', debit_amount: 0, credit_amount: 500 },
  ],
}

describe('an inbox item id that is not a UUID', () => {
  it('reaches PostgREST as a uuid Postgres refuses (22P02): what the routes met', async () => {
    const { error } = await supabase.from('invoice_inbox_items').select('id').eq('id', NOT_A_UUID).maybeSingle()
    expect(error?.code).toBe('22P02')
  })

  it('GET /items/:id answers 404 INBOX_ITEM_NOT_FOUND, with no error logged', async () => {
    const { ctx, log } = buildCtx()
    const response = await route('GET', '/items/:id').handler(request('GET', ''), ctx)
    expect(response.status).toBe(404)
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('INBOX_ITEM_NOT_FOUND')
    expect(log.error).not.toHaveBeenCalled()
  })

  it('POST /items/:id/suggest-booking answers its 404', async () => {
    const { ctx, log } = buildCtx()
    const response = await route('POST', '/items/:id/suggest-booking').handler(request('POST', '/suggest-booking', {}), ctx)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Posten hittades inte' })
    expect(log.error).not.toHaveBeenCalled()
  })

  it('POST /items/:id/book-direct answers its 404 and books nothing', async () => {
    const { ctx, log } = buildCtx()
    const response = await route('POST', '/items/:id/book-direct').handler(request('POST', '/book-direct', BOOK_DIRECT_BODY), ctx)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Inbox item not found' })
    expect(log.error).not.toHaveBeenCalled()
  })
})
