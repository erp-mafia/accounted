/**
 * GET /items/:id for an id that names no item of the company: 404
 * INBOX_ITEM_NOT_FOUND, as the v1 read (inbox-items.get) and the item's other
 * routes answer it. A read that fails stays a 500, logged with its cause.
 *
 * Through supabase-js against the fake gateway (tests/gateway-supabase.ts),
 * so the read meets PostgREST's own answers: `.single()` over no row is a 406
 * PGRST116 error, not an empty result, and the route used to answer that
 * error as a 500 with the database's sentence.
 */
import { describe, expect, it, vi } from 'vitest'
import { createGatewaySupabase } from '@/tests/gateway-supabase'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse, testRoutes } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'
import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'

const COMPANY = '5b0c3c1e-0000-4000-8000-000000000001'
const OTHER_COMPANY = '5b0c3c1e-0000-4000-8000-000000000002'
const ITEM = 'aaaaaaaa-0000-4000-8000-000000000001'

const route = testRoutes(invoiceInboxExtension).find((r) => r.method === 'GET' && r.path === '/items/:id')!

function buildCtx(supabase: unknown) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const ctx = {
    userId: 'user-1',
    companyId: COMPANY,
    extensionId: 'invoice-inbox',
    supabase,
    emit: vi.fn(),
    settings: { get: vi.fn(), set: vi.fn() },
    log,
    services: {},
  } as unknown as ExtensionContext
  return { ctx, log }
}

const get = (id: string) => createMockRequest(`/items/${id}?_id=${id}`, { method: 'GET' })

type ErrorBody = { error: { code: string; message: string } }

describe('GET /items/:id: an id that names no item', () => {
  it('answers 404 INBOX_ITEM_NOT_FOUND for an id no item has, and logs no error', async () => {
    const { supabase } = createGatewaySupabase({ invoice_inbox_items: [] })
    const { ctx, log } = buildCtx(supabase)

    const { status, body } = await parseJsonResponse<ErrorBody>(await route.handler(get(ITEM), ctx))

    expect(status).toBe(404)
    expect(body.error.code).toBe('INBOX_ITEM_NOT_FOUND')
    expect(body.error.message).toBe('Inkorgsposten hittades inte.')
    expect(log.error).not.toHaveBeenCalled()
  })

  it("answers the same for another company's item", async () => {
    const { supabase } = createGatewaySupabase({ invoice_inbox_items: [{ id: ITEM, company_id: OTHER_COMPANY, status: 'ready' }] })
    const { ctx } = buildCtx(supabase)

    const { status, body } = await parseJsonResponse<ErrorBody>(await route.handler(get(ITEM), ctx))

    expect(status).toBe(404)
    expect(body.error.code).toBe('INBOX_ITEM_NOT_FOUND')
  })

  it('answers 404 INBOX_ITEM_NOT_FOUND for an id that is not a UUID, which Postgres refuses (22P02)', async () => {
    // The gateway does not type ids: this is the answer PostgREST gives
    // (tests/tool-pg/inbox-item-malformed-id.tool.test.ts asks a real one).
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid: "not-a-uuid"' } })
    const { ctx, log } = buildCtx(supabase)

    const { status, body } = await parseJsonResponse<ErrorBody>(await route.handler(get('not-a-uuid'), ctx))

    expect(status).toBe(404)
    expect(body.error.code).toBe('INBOX_ITEM_NOT_FOUND')
    expect(log.error).not.toHaveBeenCalled()
  })

  it('keeps a failed read a 500, logged with its cause', async () => {
    const { supabase } = createGatewaySupabase({ invoice_inbox_items: [] }, { refuse: (request) => request.table === 'invoice_inbox_items' })
    const { ctx, log } = buildCtx(supabase)

    const response = await route.handler(get(ITEM), ctx)

    expect(response.status).toBe(500)
    expect(log.error).toHaveBeenCalledWith('inbox item read failed', expect.objectContaining({ code: '57014' }))
  })
})
