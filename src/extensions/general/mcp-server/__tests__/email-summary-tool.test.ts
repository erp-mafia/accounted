/**
 * gnubok_email_summary: a connection mails its own user the summary of what
 * it did. Reached by a client that only knows tools/list (the stage bridge),
 * open to whoever may start a routine, and the one write a scheduled run may
 * make while nobody is there.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  extractBearerToken: vi.fn().mockReturnValue('test-token'),
  validateApiKey: vi.fn(),
  createServiceClientNoCookies: vi.fn(),
}))
vi.mock('@/lib/auth/rate-limit-http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/rate-limit-http')>()),
  getRedis: vi.fn(() => null),
}))
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
const mocks = vi.hoisted(() => ({ sendAgentSummary: vi.fn() }))
vi.mock('@/lib/email/send-agent-summary', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/send-agent-summary')>()),
  sendAgentSummary: mocks.sendAgentSummary,
}))

import { createServiceClientNoCookies, validateApiKey } from '@/lib/auth/api-keys'
import { createTableMockSupabase } from '@/tests/helpers'
import { EMAIL_SUMMARY_TOOL_NAME } from '../email-summary-tool'
import { handleMcpRequest, isDefaultCatalogTool, isStagingTool, tools } from '../server'
import { allowedUnattended, resetUnattendedForTests } from '../unattended'

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const SUMMARY = { subject: 'Dagens bokföring', body: '3 förslag väntar.' }
const tool = tools.find((t) => t.name === EMAIL_SUMMARY_TOOL_NAME)!

function connection(scopes: string[], role = 'owner', mode = 'live') {
  vi.mocked(validateApiKey).mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    scopes,
    apiKeyId: 'key-1',
    apiKeyName: 'Claude',
    mode,
  } as never)
  const { supabase } = createTableMockSupabase({
    company_members: { data: { company_id: COMPANY_ID, role }, error: null },
  })
  vi.mocked(createServiceClientNoCookies).mockReturnValue(supabase as never)
}

async function call(name: string, args: Record<string, unknown>) {
  let errorKind: string | null = null
  const off = eventBus.on('mcp.tool_called', (payload) => {
    errorKind = (payload as unknown as { errorKind: string | null }).errorKind
  })
  const response = await handleMcpRequest(
    new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  )
  off()
  const json = (await response.json()) as { result?: { isError?: boolean; content: { text: string }[] }; error?: unknown }
  const text = json.result?.content.map((c) => c.text).join('\n') ?? JSON.stringify(json.error)
  return { isError: json.result?.isError === true || json.error !== undefined, text, errorKind }
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  resetUnattendedForTests()
  mocks.sendAgentSummary.mockResolvedValue({ outcome: 'sent' })
  connection(['agent:read'])
})

describe('gnubok_email_summary', () => {
  it('is an unlisted direct write that names no recipient', () => {
    expect(isDefaultCatalogTool(tool)).toBe(false)
    expect(isStagingTool(tool)).toBe(false)
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true })
    expect(Object.keys(tool.inputSchema.properties as object)).toEqual(['subject', 'body'])
    expect(tool.inputSchema.additionalProperties).toBe(false)
  })

  it.each(['gnubok_stage_tool', 'gnubok_call_tool'])("mails the connection's own user through %s", async (bridge) => {
    const result = await call(bridge, { tool: EMAIL_SUMMARY_TOOL_NAME, arguments: SUMMARY })
    expect(result.isError, result.text).toBe(false)
    expect(mocks.sendAgentSummary).toHaveBeenCalledTimes(1)
    expect(mocks.sendAgentSummary.mock.calls[0][1]).toMatchObject({
      companyId: COMPANY_ID,
      userId: 'user-1',
      connectionName: 'Claude',
      ...SUMMARY,
    })
  })

  it('refuses a recipient', async () => {
    const result = await call(EMAIL_SUMMARY_TOOL_NAME, { ...SUMMARY, to: 'annan@example.com' })
    expect(result.isError).toBe(true)
    expect(mocks.sendAgentSummary).not.toHaveBeenCalled()
  })

  it('is open to a viewer, who may run an analysis as a routine', async () => {
    connection(['agent:read'], 'viewer')
    expect((await call(EMAIL_SUMMARY_TOOL_NAME, SUMMARY)).isError).toBe(false)
  })

  it('needs the scope a routine starts with', async () => {
    connection(['reports:read'])
    expect((await call(EMAIL_SUMMARY_TOOL_NAME, SUMMARY)).errorKind).toBe('scope_denied')
    expect(mocks.sendAgentSummary).not.toHaveBeenCalled()
  })

  it('sends nothing for a test key', async () => {
    connection(['agent:read'], 'owner', 'test')
    expect((await call(EMAIL_SUMMARY_TOOL_NAME, SUMMARY)).errorKind).toBe('test_key_write_blocked')
    expect(mocks.sendAgentSummary).not.toHaveBeenCalled()
  })

  it('goes out from a scheduled run, where every other direct write is held', async () => {
    connection(['agent:read', 'agent:write', 'pending_operations:approve'])
    await call('gnubok_get_task', { kind: 'agent:bookkeep', client: 'claude', unattended: true })

    const held = await call('gnubok_approve_pending_operation', { operation_id: '22222222-2222-4222-8222-222222222222' })
    expect(held.errorKind).toBe('unattended_write_blocked')
    const mailed = await call('gnubok_stage_tool', { tool: EMAIL_SUMMARY_TOOL_NAME, arguments: SUMMARY })
    expect(mailed.isError, mailed.text).toBe(false)
    expect(mocks.sendAgentSummary).toHaveBeenCalledTimes(1)
  })

  it('is the only direct write let through unattended', () => {
    expect(tools.filter((t) => allowedUnattended(t.name)).map((t) => t.name)).toEqual([EMAIL_SUMMARY_TOOL_NAME])
  })

  it.each([
    ['a blank subject', { subject: ' ', body: 'x' }],
    ['an empty text', { subject: 'x', body: '' }],
    ['a long subject', { subject: 'x'.repeat(121), body: 'x' }],
    ['a long text', { subject: 'x', body: 'x'.repeat(10_001) }],
  ])('refuses %s', async (_case, args) => {
    const result = await call(EMAIL_SUMMARY_TOOL_NAME, args)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('VALIDATION_ERROR')
    expect(mocks.sendAgentSummary).not.toHaveBeenCalled()
  })

  it('answers a foreign link as an error in the text, naming the link', async () => {
    mocks.sendAgentSummary.mockResolvedValue({ outcome: 'foreign_link', link: 'https://evil.test' })
    const result = await call(EMAIL_SUMMARY_TOOL_NAME, SUMMARY)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('VALIDATION_ERROR')
    expect(result.text).toContain('https://evil.test')
  })

  it.each([
    ['rate_limited', 'Do not retry in this run'],
    ['no_address', 'Do not retry, for this or another company'],
    ['unavailable', 'Do not retry'],
    ['refused', 'Try once more, then leave it'],
  ])('answers %s as not sent, with one advice and none beside it', async (outcome, says) => {
    mocks.sendAgentSummary.mockResolvedValue({ outcome })
    const result = await call(EMAIL_SUMMARY_TOOL_NAME, SUMMARY)
    expect(result.isError).toBe(false)
    expect(result.text).toContain('"sent": false')
    expect(result.text).toContain('Nothing was sent')
    expect(result.text).toContain(says)
    expect(result.text).not.toMatch(/retryable|candidates/)
  })

  it('never calls an unconfirmed mail sent, and says not to send it again', async () => {
    mocks.sendAgentSummary.mockResolvedValue({ outcome: 'unknown' })
    const result = await call(EMAIL_SUMMARY_TOOL_NAME, SUMMARY)
    expect(result.isError).toBe(false)
    expect(result.text).toContain('"sent": false')
    expect(result.text).toContain('Do not send it again')
  })

  it.each([
    ['a key that can stage, through the stage bridge', ['agent:read', 'transactions:write'], 'stage_tool'],
    ['a read-only key, which is not shown that bridge, through the other', ['agent:read'], 'call_tool'],
  ])('is found by %s, and the hit says that it sends at once', async (_case, scopes, via) => {
    connection(scopes)
    const hits = await call('gnubok_search_tools', { query: 'mejla sammanfattning' })
    const hit = (JSON.parse(hits.text).tools as Record<string, string>[]).find((t) => t.name === EMAIL_SUMMARY_TOOL_NAME)!
    expect(hit.callable_via).toBe(via)
    expect(hit.note).toContain('It sends at once; no approval follows')
  })
})
