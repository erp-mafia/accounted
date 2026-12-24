import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { RESOLVER_FAILURES } from '@/tests/fixtures/company-resolver-failures'

// A database that does not answer says nothing about the key a request
// carries. Challenged with 401 invalid_token, a client drops a key that works
// and asks the person to sign in again. The whole door runs here, the real
// key check included, with every read behind the key failing.

const db = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn() }))

vi.mock('@/lib/supabase/service-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/service-client')>()),
  createServiceRoleClient: () => db,
}))

import { handleMcpRequest } from '../server'
import { KEY_UNREAD_ANSWER } from '@/lib/auth/api-keys'

const ENDPOINT = 'http://localhost:3000/api/extensions/ext/mcp-server/mcp'

function rpc(method: string, params?: Record<string, unknown>): Request {
  return new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_works' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, ...(params ? { params } : {}) }),
  })
}

describe('MCP with a key that could not be checked', () => {
  const toolCalled = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    eventBus.on('mcp.tool_called', toolCalled)
    db.from.mockImplementation(() => {
      throw new Error('nothing is read for a key that was not checked')
    })
  })

  it.each(RESOLVER_FAILURES)('tells a tool call that nothing was run and to repeat it: %s', async (_case, error) => {
    db.rpc.mockResolvedValue({ data: null, error })
    const response = await handleMcpRequest(rpc('tools/call', { name: 'gnubok_list_customers', arguments: {} }))

    expect(response.status).toBe(200)
    expect(response.headers.get('WWW-Authenticate')).toBeNull()
    const body = await response.json()
    expect(body.id).toBe(7)
    expect(body.result.isError).toBe(true)
    expect(JSON.parse(body.result.content[0].text).error).toEqual({
      code: 'TRANSIENT_ERROR',
      message_sv: KEY_UNREAD_ANSWER.messageSv,
      message_en: KEY_UNREAD_ANSWER.messageEn,
      remediation: KEY_UNREAD_ANSWER.remediation,
      retryable: true,
      details: { retry_after_seconds: 5 },
    })
    // Whose call it was is not known, so it is counted for nobody.
    expect(toolCalled).not.toHaveBeenCalled()
  })

  it.each(['initialize', 'tools/list', 'prompts/get'])('answers %s 503 with Retry-After and no sign-in challenge', async (method) => {
    db.rpc.mockResolvedValue({ data: null, error: RESOLVER_FAILURES[0][1] })
    const response = await handleMcpRequest(rpc(method, { protocolVersion: '2025-06-18', name: 'month-end-close' }))

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('5')
    expect(response.headers.get('WWW-Authenticate')).toBeNull()
    expect((await response.json()).error).toMatchObject({ code: 'TRANSIENT_ERROR', message_en: KEY_UNREAD_ANSWER.messageEn })
  })

  it('gives a stateless-core client its resultType', async () => {
    db.rpc.mockResolvedValue({ data: null, error: RESOLVER_FAILURES[0][1] })
    const response = await handleMcpRequest(
      rpc('tools/call', {
        name: 'gnubok_list_customers',
        arguments: {},
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
      }),
    )
    expect((await response.json()).result).toMatchObject({ resultType: 'complete', isError: true })
  })

  it('still challenges a key that is not there', async () => {
    db.rpc.mockResolvedValue({ data: [], error: null })
    const response = await handleMcpRequest(rpc('tools/call', { name: 'gnubok_list_customers', arguments: {} }))
    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toContain('error="invalid_token"')
  })
})
