/**
 * Tests for the gnubok_call_tool bridge in the MCP dispatcher.
 *
 * Server-side, every tool has always been callable: `tools/call` resolves the
 * name against the whole `tools` array, and `isDefaultCatalogTool` gates only
 * what tools/list SHOWS. The failure was purely client-side, and DECISIONS.md
 * records the consequence on 2026-08-26: `gnubok_reconcile_match` had to be
 * promoted back into the default catalog because "a search-only tool is
 * uncallable on Claude.ai".
 *
 * The bridge gives such a client one visible name to forward through. It is
 * implemented as a REWRITE ahead of tool resolution rather than as a wrapper
 * that calls the inner tool's execute(), because everything between resolution
 * and execute (scope check, unknown-argument guard, company routing, the
 * test-key write block, staging _meta, telemetry) must apply to the real
 * target. These tests exist to prove it does.
 */
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { eventBus } from '@/lib/events/bus'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  const chain: unknown = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) => resolve({ data: null, error: null })
        }
        return () => chain
      },
    },
  )
  const membershipChain: unknown = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) =>
            resolve({
              data: { company_id: '11111111-1111-4111-8111-111111111111', role: 'owner' },
              error: null,
            })
        }
        return () => membershipChain
      },
    },
  )
  return {
    ...actual,
    extractBearerToken: vi.fn().mockReturnValue('test-token'),
    validateApiKey: vi.fn().mockResolvedValue({
      userId: 'user-1',
      companyId: '11111111-1111-4111-8111-111111111111',
      scopes: ['transactions:read', 'reports:read', 'pending_operations:approve'],
      apiKeyId: 'key-1',
      apiKeyName: 'Live Key',
      mode: 'live',
    }),
    createServiceClientNoCookies: vi.fn(() => ({
      from: (table: string) => (table === 'company_members' ? membershipChain : chain),
      rpc: () => chain,
    })),
  }
})

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/has-capability')>()
  return { ...actual, hasCapability: vi.fn().mockResolvedValue(true) }
})

import { handleMcpRequest, tools, isDefaultCatalogTool } from '../server'
import { validateApiKey, extractBearerToken } from '@/lib/auth/api-keys'

function mcpToolCall(name: string, args: Record<string, unknown> = {}): Request {
  return new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
}

interface ToolCalledEvent {
  tool: string
  success: boolean
  isError: boolean
  errorKind: string | null
  latencyMs: number
}

function captureNextToolCalled(): Promise<ToolCalledEvent> {
  return new Promise((resolve) => {
    const off = eventBus.on('mcp.tool_called', (payload) => {
      off()
      resolve(payload as unknown as ToolCalledEvent)
    })
  })
}

async function parsedToolResult(
  response: Response,
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const json = await response.json()
  const result = json.result as { isError?: boolean; content: { text: string }[] }
  return { isError: result.isError === true, payload: JSON.parse(result.content[0].text) }
}

const bridgeTool = tools.find((t) => t.name === 'gnubok_call_tool')!

describe('gnubok_call_tool registration', () => {
  it('is in the default catalog and read-only', () => {
    expect(bridgeTool).toBeDefined()
    expect(isDefaultCatalogTool(bridgeTool)).toBe(true)
    expect(bridgeTool.annotations.readOnlyHint).toBe(true)
  })

  it('has no direct implementation: the dispatcher rewrite is load-bearing', async () => {
    // If this ever resolves instead of throwing, the rewrite was removed and
    // every bridged call would have skipped the read-only check above it.
    await expect(
      bridgeTool.execute({}, 'company-id', 'user-id', {} as never, { type: 'api_key' }),
    ).rejects.toThrow(/no direct implementation/i)
  })
})

describe('gnubok_call_tool bridge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  it('forwards to the inner tool and attributes telemetry to it, not to the wrapper', async () => {
    const eventPromise = captureNextToolCalled()

    await handleMcpRequest(mcpToolCall('gnubok_call_tool', { tool: 'gnubok_list_skills' }))

    const event = await eventPromise
    expect(event.tool).toBe('gnubok_list_skills')
    expect(event.errorKind).not.toBe('bridge_refused')
  })

  it('reaches a search-only read tool, which is the whole point', async () => {
    const searchOnlyRead = tools.find(
      (t) => !isDefaultCatalogTool(t) && t.annotations.readOnlyHint === true,
    )!
    expect(searchOnlyRead).toBeDefined()
    const eventPromise = captureNextToolCalled()

    await handleMcpRequest(mcpToolCall('gnubok_call_tool', { tool: searchOnlyRead.name }))

    const event = await eventPromise
    expect(event.tool).toBe(searchOnlyRead.name)
    expect(event.errorKind).not.toBe('bridge_refused')
  })

  it('refuses a write target so the staging and approval contract stays visible', async () => {
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', {
        tool: 'gnubok_approve_pending_operation',
        arguments: { operation_id: 'op-1' },
      }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    expect(JSON.stringify(payload)).toContain('gnubok_approve_pending_operation')
    const event = await eventPromise
    expect(event.errorKind).toBe('bridge_refused')
    // Refused before execute(): nothing is staged, nothing is approved.
    expect(event.latencyMs).toBe(0)
  })

  it('stages an unlisted staging write too, for a client whose tools/list lacks gnubok_stage_tool', async () => {
    // A client that kept a tools/list from before gnubok_stage_tool was
    // listed has only this bridge, and a reconnect did not refresh it
    // (support case 2026-10-18).
    keyWithScopes(['payroll:write'])
    const eventPromise = captureNextToolCalled()

    await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', { tool: 'gnubok_log_mileage_trip', arguments: MILEAGE_TRIP_ARGS }),
    )

    const event = await eventPromise
    expect(event.tool).toBe('gnubok_log_mileage_trip')
    expect(event.errorKind).not.toBe('bridge_refused')
    expect(event.errorKind).not.toBe('scope_denied')
  })

  it('a READ-scoped key stages nothing through it: the INNER scope is enforced', async () => {
    keyWithScopes(['transactions:read', 'reports:read', 'reconciliation:read', 'payroll:read'])
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', { tool: 'gnubok_log_mileage_trip', arguments: MILEAGE_TRIP_ARGS }),
    )
    const { isError } = await parsedToolResult(response)

    expect(isError).toBe(true)
    const event = await eventPromise
    expect(event.errorKind).toBe('scope_denied')
    expect(event.tool).toBe('gnubok_log_mileage_trip')
    expect(event.latencyMs).toBe(0)
  })

  it('a TEST-mode key stages nothing through it: the write block sees the inner tool', async () => {
    keyWithScopes(['payroll:write'], 'test')
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', {
        tool: 'gnubok_update_salary_run',
        arguments: { salary_run_id: '33333333-3333-4333-8333-333333333333', notes: 'x' },
      }),
    )
    const { isError } = await parsedToolResult(response)

    expect(isError).toBe(true)
    expect((await eventPromise).errorKind).toBe('test_key_write_blocked')
  })

  it('refuses a write that commits directly', async () => {
    keyWithScopes(['transactions:write'])
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', { tool: 'gnubok_create_transactions', arguments: {} }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    expect(JSON.stringify(payload)).toMatch(/commits directly/)
    expect((await eventPromise).errorKind).toBe('bridge_refused')
  })

  it('refuses a LISTED staging write: that tool keeps its own per-tool permission in the client', async () => {
    keyWithScopes(['invoices:write'])
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', { tool: 'gnubok_create_invoice', arguments: {} }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    expect(JSON.stringify(payload)).toMatch(/call it directly/)
    expect((await eventPromise).errorKind).toBe('bridge_refused')
  })

  describe('carries gnubok_feedback for a client whose tools/list lacks user_approved', () => {
    // The input was added on 2026-12-13. A ChatGPT connection from before it
    // was refused on every try, also after the person's yes.
    const OTHER_COMPANY = '22222222-2222-4222-8222-222222222222'
    const report = { context: 'A tool is missing: no way to do X.', suggestion: 'Add X.' }
    let delivered: Array<{ context: string }>

    beforeEach(() => {
      vi.stubEnv('AGENT_FEEDBACK_RELAY', 'true')
      vi.stubEnv('SUPPORT_RECIPIENT_EMAIL', 'support@example.test')
      delivered = []
      eventBus.on('agent.feedback', (payload) => {
        delivered.push(payload)
      })
    })
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    /** The gnubok_stage_tool call the refusal spells out. */
    const namedCall = (message: string) =>
      JSON.parse(/gnubok_stage_tool\((\{.*?\}\})\)/.exec(message)![1]) as { tool: string; arguments: Record<string, unknown> }

    it('the refusal names the call, and that call sends the report once', async () => {
      const direct = await parsedToolResult(await handleMcpRequest(mcpToolCall('gnubok_feedback', report)))
      expect(direct.isError).toBe(true)
      expect(delivered).toEqual([])
      const { message_en } = (direct.payload as { error: { message_en: string } }).error

      const named = namedCall(message_en)
      const retry = await parsedToolResult(
        await handleMcpRequest(
          mcpToolCall('gnubok_stage_tool', { ...named, arguments: { ...named.arguments, ...report } }),
        ),
      )
      expect(retry.isError).toBe(false)
      expect(retry.payload).toMatchObject({ recorded: true })
      expect(delivered).toEqual([expect.objectContaining(report)])
    })

    it('keeps the company the report was for in the call it names', async () => {
      const direct = await parsedToolResult(
        await handleMcpRequest(mcpToolCall('gnubok_feedback', { ...report, company_id: OTHER_COMPANY })),
      )
      const { message_en } = (direct.payload as { error: { message_en: string } }).error
      expect(namedCall(message_en).arguments).toMatchObject({ user_approved: true, company_id: OTHER_COMPANY })
    })

    it('never through gnubok_call_tool, which a person may have set to always allowed', async () => {
      const { isError } = await parsedToolResult(
        await handleMcpRequest(
          mcpToolCall('gnubok_call_tool', { tool: 'gnubok_feedback', arguments: { ...report, user_approved: true } }),
        ),
      )
      expect(isError).toBe(true)
      expect(delivered).toEqual([])
    })

    it.each([
      ['without user_approved', {}],
      ['with user_approved false', { user_approved: false }],
    ])('still sends nothing %s: the tool asks for the yes itself', async (_name, approval) => {
      const { isError, payload } = await parsedToolResult(
        await handleMcpRequest(
          mcpToolCall('gnubok_stage_tool', { tool: 'gnubok_feedback', arguments: { ...report, ...approval } }),
        ),
      )
      expect(isError).toBe(true)
      expect(payload).toMatchObject({ error: { code: 'FEEDBACK_NEEDS_USER_APPROVAL' } })
      expect(delivered).toEqual([])
    })

    it('is the only listed write it carries', async () => {
      const carried: string[] = []
      for (const tool of tools) {
        if (!isDefaultCatalogTool(tool) || tool.annotations.readOnlyHint === true) continue
        keyWithScopes([])
        const eventPromise = captureNextToolCalled()
        await handleMcpRequest(mcpToolCall('gnubok_stage_tool', { tool: tool.name, arguments: {} }))
        if ((await eventPromise).errorKind !== 'bridge_refused') carried.push(tool.name)
      }
      expect(carried).toEqual(['gnubok_feedback'])
    })
  })

  it('refuses a call with no tool name', async () => {
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(mcpToolCall('gnubok_call_tool', {}))
    const { isError } = await parsedToolResult(response)

    expect(isError).toBe(true)
    const event = await eventPromise
    expect(event.errorKind).toBe('bridge_refused')
  })

  // Agents that copy the tools/call shape send `name`, some `tool_name`; each
  // was refused "requires a tool argument" and none got through (seen over 30 days).
  it('reads the tool from `name` when an agent copies the tools/call shape', async () => {
    const eventPromise = captureNextToolCalled()

    await handleMcpRequest(mcpToolCall('gnubok_call_tool', { name: 'gnubok_list_skills', arguments: {} }))

    const event = await eventPromise
    expect(event.tool).toBe('gnubok_list_skills')
    expect(event.errorKind).not.toBe('bridge_refused')
  })

  it('names what it got when no tool is named at all', async () => {
    const response = await handleMcpRequest(mcpToolCall('gnubok_call_tool', { arguments: { query: 'moms' } }))
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    expect(JSON.stringify(payload)).toContain('got \\"arguments\\"')
    expect(JSON.stringify(payload)).toContain('A working call looks like')
  })

  it('enforces the INNER tool scope, not the wrapper (which has none)', async () => {
    vi.mocked(validateApiKey).mockResolvedValueOnce({
      userId: 'user-1',
      companyId: '11111111-1111-4111-8111-111111111111',
      // Deliberately omits transactions:read, which the inner tool requires.
      scopes: ['reports:read'],
      apiKeyId: 'key-1',
      apiKeyName: 'Narrow Key',
      mode: 'live',
    } as Awaited<ReturnType<typeof validateApiKey>>)
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', { tool: 'gnubok_list_cash_accounts' }),
    )
    const { isError } = await parsedToolResult(response)

    expect(isError).toBe(true)
    const event = await eventPromise
    expect(event.errorKind).toBe('scope_denied')
    expect(event.tool).toBe('gnubok_list_cash_accounts')
  })

  it('applies the unknown-argument guard to the inner tool', async () => {
    const response = await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', {
        tool: 'gnubok_list_skills',
        arguments: { nonexistent_parameter: 1 },
      }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    expect(JSON.stringify(payload)).toContain('nonexistent_parameter')
  })

  it('is closed to anonymous callers: the pre-auth gate keys on the outer name', async () => {
    // gnubok_call_tool is deliberately absent from PUBLIC_TOOLS, so an
    // unauthenticated client cannot use it as a lever at all. Nothing is lost:
    // all three public tools are in the default catalog already.
    vi.mocked(extractBearerToken).mockReturnValueOnce(null)

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', { tool: 'gnubok_list_skills' }),
    )
    expect(response.status).toBe(401)
  })

  it('reports an unknown inner tool through the normal unknown-tool path', async () => {
    const response = await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', { tool: 'gnubok_not_a_real_tool' }),
    )
    const json = (await response.json()) as { error?: { message?: string } }
    expect(json.error?.message).toContain('gnubok_not_a_real_tool')
  })
})

/**
 * gnubok_stage_tool, the write half of the bridge (issue #2800).
 *
 * What these tests defend: the bridge decides only WHICH tools it may name. It
 * grants nothing. Everything a direct call enforces (the target's scope, its
 * argument guard, the test-key block) must still run against the real target,
 * and the two-step gate must hold: gnubok_approve_pending_operation can never
 * ride either bridge, so stage-then-approve cannot both flow through one
 * always-allowed tool.
 */
const stageBridgeTool = tools.find((t) => t.name === 'gnubok_stage_tool')!

const MILEAGE_TRIP_ARGS = {
  trip_date: '2026-01-15',
  distance_km: 42,
  from_location: 'Stockholm',
  to_location: 'Uppsala',
  purpose: 'Kundbesök',
}

function keyWithScopes(scopes: string[], mode: 'live' | 'test' = 'live') {
  vi.mocked(validateApiKey).mockResolvedValueOnce({
    userId: 'user-1',
    companyId: '11111111-1111-4111-8111-111111111111',
    scopes,
    apiKeyId: 'key-1',
    apiKeyName: 'Scoped Key',
    mode,
  } as Awaited<ReturnType<typeof validateApiKey>>)
}

async function listedToolNames(): Promise<string[]> {
  const response = await handleMcpRequest(
    new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
  )
  const json = (await response.json()) as { result: { tools: Array<{ name: string }> } }
  return json.result.tools.map((t) => t.name)
}

describe('gnubok_stage_tool registration', () => {
  it('is listed, and is NOT annotated read-only: it stages writes', () => {
    expect(stageBridgeTool).toBeDefined()
    expect(isDefaultCatalogTool(stageBridgeTool)).toBe(true)
    expect(stageBridgeTool.annotations.readOnlyHint).toBe(false)
  })

  it('leaves gnubok_call_tool annotated read-only although it also carries staging writes', () => {
    // A client holding an older tools/list never sees a new hint, flipping it
    // would make every bridged read prompt elsewhere, and the most the bridge
    // adds is a pending operation that posts nothing until a separate approval.
    expect(bridgeTool.annotations.readOnlyHint).toBe(true)
  })

  it('has no direct implementation: the dispatcher rewrite is load-bearing', async () => {
    await expect(
      stageBridgeTool.execute({}, 'company-id', 'user-id', {} as never, { type: 'api_key' }),
    ).rejects.toThrow(/no direct implementation/i)
  })
})

describe('gnubok_stage_tool bridge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  it('dispatches a search-only staging write to the inner tool, attributed to it', async () => {
    keyWithScopes(['payroll:write'])
    const eventPromise = captureNextToolCalled()

    await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', { tool: 'gnubok_log_mileage_trip', arguments: MILEAGE_TRIP_ARGS }),
    )

    const event = await eventPromise
    expect(event.tool).toBe('gnubok_log_mileage_trip')
    expect(event.errorKind).not.toBe('bridge_refused')
    expect(event.errorKind).not.toBe('scope_denied')
  })

  it('a READ-scoped key cannot stage a write through the bridge: the INNER scope is enforced', async () => {
    // The attack the bridge must not enable. The wrapper has no scope of its
    // own, so if scope were checked on the OUTER name this would pass.
    keyWithScopes(['transactions:read', 'reports:read', 'reconciliation:read', 'payroll:read'])
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', { tool: 'gnubok_log_mileage_trip', arguments: MILEAGE_TRIP_ARGS }),
    )
    const { isError } = await parsedToolResult(response)

    expect(isError).toBe(true)
    const event = await eventPromise
    expect(event.errorKind).toBe('scope_denied')
    expect(event.tool).toBe('gnubok_log_mileage_trip')
    // Refused before execute(): nothing was staged.
    expect(event.latencyMs).toBe(0)
  })

  it('a key with a DIFFERENT write scope is refused too: scopes do not transfer across tools', async () => {
    keyWithScopes(['invoices:write'])
    const eventPromise = captureNextToolCalled()

    await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', { tool: 'gnubok_log_mileage_trip', arguments: MILEAGE_TRIP_ARGS }),
    )

    expect((await eventPromise).errorKind).toBe('scope_denied')
  })

  it('never carries gnubok_approve_pending_operation: the two-step gate holds', async () => {
    // Even for a key that HOLDS the approve scope. The refusal is about the
    // tool not being a staging tool, not about what the key may do.
    keyWithScopes(['pending_operations:approve', 'payroll:write'])
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', {
        tool: 'gnubok_approve_pending_operation',
        arguments: { operation_id: 'op-1' },
      }),
    )
    const { isError } = await parsedToolResult(response)

    expect(isError).toBe(true)
    const event = await eventPromise
    expect(event.errorKind).toBe('bridge_refused')
    expect(event.latencyMs).toBe(0)
  })

  it('refuses a write that commits directly, whatever its annotation constant is called', async () => {
    // gnubok_create_transactions wears ANNOTATIONS_STAGED_WRITE yet inserts
    // rows itself. The bridge keys on the declared staged envelope, not on it.
    keyWithScopes(['transactions:write'])
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', { tool: 'gnubok_create_transactions', arguments: {} }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    expect(JSON.stringify(payload)).toMatch(/commits directly/)
    expect((await eventPromise).errorKind).toBe('bridge_refused')
  })

  it('refuses a LISTED staging write: that tool keeps its own per-tool permission in the client', async () => {
    keyWithScopes(['invoices:write'])
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', { tool: 'gnubok_create_invoice', arguments: {} }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    expect(JSON.stringify(payload)).toMatch(/call it directly/)
    // A client that defers tool loading has the tool: loading it comes first.
    expect(JSON.stringify(payload)).toMatch(/tool search/)
    expect((await eventPromise).errorKind).toBe('bridge_refused')
  })

  it('reads the tool from `tool_name` too', async () => {
    keyWithScopes(['payroll:write'])
    const eventPromise = captureNextToolCalled()

    await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', { tool_name: 'gnubok_log_mileage_trip', arguments: MILEAGE_TRIP_ARGS }),
    )

    const event = await eventPromise
    expect(event.tool).toBe('gnubok_log_mileage_trip')
    expect(event.errorKind).not.toBe('bridge_refused')
  })

  it('refuses a read and points at gnubok_call_tool', async () => {
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', { tool: 'gnubok_get_invoice', arguments: {} }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    expect(JSON.stringify(payload)).toContain('gnubok_call_tool')
    expect((await eventPromise).errorKind).toBe('bridge_refused')
  })

  // Agent feedback seq 871035: a key without pending_operations:approve tried
  // to reject its own staged operation through the bridge and was told to
  // "call it directly by name", a tool its tools/list did not contain.
  it('names the missing scope and /pending instead of a direct call the key cannot make', async () => {
    keyWithScopes(['bookkeeping:write', 'pending_operations:read'])
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', {
        tool: 'gnubok_reject_pending_operation',
        arguments: { operation_id: 'op-1' },
      }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    const text = JSON.stringify(payload)
    expect(text).toContain('pending_operations:approve')
    expect(text).toContain('/pending')
    expect(text).not.toMatch(/directly by name/)
    // Still refused at the bridge, before execute(): nothing is rejected.
    const event = await eventPromise
    expect(event.errorKind).toBe('bridge_refused')
    expect(event.latencyMs).toBe(0)
  })

  it('keeps the direct-call advice for a key that holds the target scope', async () => {
    keyWithScopes(['pending_operations:approve'])

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', {
        tool: 'gnubok_reject_pending_operation',
        arguments: { operation_id: 'op-1' },
      }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    expect(JSON.stringify(payload)).toMatch(/directly by name/)
  })

  it('names the missing scope for a listed staging write the key cannot reach', async () => {
    keyWithScopes(['transactions:read'])

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', { tool: 'gnubok_create_invoice', arguments: {} }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    const text = JSON.stringify(payload)
    expect(text).toContain('invoices:draft')
    expect(text).not.toMatch(/call it directly/)
  })

  it('names the missing scope on gnubok_call_tool too', async () => {
    keyWithScopes(['transactions:read'])

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', {
        tool: 'gnubok_approve_pending_operation',
        arguments: { operation_id: 'op-1' },
      }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    const text = JSON.stringify(payload)
    expect(text).toContain('pending_operations:approve')
    expect(text).toContain('/pending')
    expect(text).not.toMatch(/directly by name/)
  })

  it('refuses a call with no tool name', async () => {
    const eventPromise = captureNextToolCalled()
    const { isError } = await parsedToolResult(await handleMcpRequest(mcpToolCall('gnubok_stage_tool', {})))
    expect(isError).toBe(true)
    expect((await eventPromise).errorKind).toBe('bridge_refused')
  })

  it('applies the unknown-argument guard to the inner tool', async () => {
    keyWithScopes(['payroll:write'])
    const response = await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', {
        tool: 'gnubok_log_mileage_trip',
        arguments: { ...MILEAGE_TRIP_ARGS, nonexistent_parameter: 1 },
      }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    expect(JSON.stringify(payload)).toContain('nonexistent_parameter')
  })

  it('a TEST-mode key stages nothing through the bridge: the write block sees the inner tool', async () => {
    // gnubok_update_salary_run has no dry_run to force, so a test key must be
    // blocked outright, exactly as on a direct call.
    keyWithScopes(['payroll:write'], 'test')
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', {
        tool: 'gnubok_update_salary_run',
        arguments: { salary_run_id: '33333333-3333-4333-8333-333333333333', notes: 'x' },
      }),
    )
    const { isError } = await parsedToolResult(response)

    expect(isError).toBe(true)
    const event = await eventPromise
    expect(event.errorKind).toBe('test_key_write_blocked')
    expect(event.tool).toBe('gnubok_update_salary_run')
  })

  it('is closed to anonymous callers', async () => {
    vi.mocked(extractBearerToken).mockReturnValueOnce(null)
    const response = await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', { tool: 'gnubok_log_mileage_trip', arguments: MILEAGE_TRIP_ARGS }),
    )
    expect(response.status).toBe(401)
  })

  it('reports an unknown inner tool through the normal unknown-tool path', async () => {
    const response = await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', { tool: 'gnubok_not_a_real_tool' }),
    )
    const json = (await response.json()) as { error?: { message?: string } }
    expect(json.error?.message).toContain('gnubok_not_a_real_tool')
  })

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'a tool named "%s" is not mistaken for a bridge (the lookup is on caller input)',
    async (name) => {
      // An object-literal lookup would match inherited keys and treat this as
      // a bridged call, forwarding the inner tool below. A Map does not.
      keyWithScopes(['payroll:write'])
      const response = await handleMcpRequest(
        mcpToolCall(name, { tool: 'gnubok_log_mileage_trip', arguments: MILEAGE_TRIP_ARGS }),
      )
      const json = (await response.json()) as { error?: { message?: string } }
      expect(json.error?.message).toContain(`Unknown tool: "${name}"`)
    },
  )
})

describe('gnubok_stage_tool in tools/list', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  it('is hidden from a key that could stage nothing through it', async () => {
    // Unscoped itself, so without this a read-only key would be shown a tool
    // whose every call is scope-denied: listed but unusable.
    keyWithScopes(['transactions:read', 'reports:read'])
    const names = await listedToolNames()
    expect(names).toContain('gnubok_call_tool')
    expect(names).not.toContain('gnubok_stage_tool')
  })

  it('is shown to a key holding a scope one of its targets needs', async () => {
    keyWithScopes(['reconciliation:write'])
    expect(await listedToolNames()).toContain('gnubok_stage_tool')
  })
})

// The briefing's callable flags (feedback seq 372962) are only as honest as
// the scopes it sees: the dispatcher must hand it the key's scopes through the
// same private marker gnubok_search_tools gets. Otherwise fail-closed reports
// every scoped tool as blocked_by scope, for every key.
describe('dispatcher injects __keyScopes into gnubok_get_agent_briefing', () => {
  beforeEach(() => {
    vi.mocked(validateApiKey).mockResolvedValueOnce({
      userId: 'user-1',
      companyId: '11111111-1111-4111-8111-111111111111',
      scopes: ['agent:read', 'reports:read'],
      apiKeyId: 'key-1',
      apiKeyName: 'Live Key',
      mode: 'live',
    } as never)
  })

  it('passes the validated key scopes as __keyScopes on a direct call', async () => {
    const briefing = tools.find((t) => t.name === 'gnubok_get_agent_briefing')!
    const spy = vi.spyOn(briefing, 'execute').mockResolvedValue({ stubbed: true })
    try {
      const response = await handleMcpRequest(mcpToolCall('gnubok_get_agent_briefing'))
      const { isError } = await parsedToolResult(response)
      expect(isError).toBe(false)
      expect(spy).toHaveBeenCalledTimes(1)
      const args = spy.mock.calls[0][0] as Record<string, unknown>
      expect(args.__keyScopes).toEqual(['agent:read', 'reports:read'])
    } finally {
      spy.mockRestore()
    }
  })
  it('routes a bridged read to the API key default company when company_id is omitted', async () => {
    // An agent evaluation brief 2026-09-16, F6: a bridged gnubok_sie_import_status
    // without company_id reached Postgres as uuid "undefined". The company
    // half was never the bug (the dispatcher resolves the key default before
    // execute); this pins that so the tool-side fix cannot be mistaken for it.
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', { tool: 'gnubok_sie_import_status', arguments: {} }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(false)
    expect(payload).toMatchObject({ kind: 'list', count: 0 })
    const event = await eventPromise
    expect(event.tool).toBe('gnubok_sie_import_status')
    expect((event as unknown as { companyId: string }).companyId).toBe('11111111-1111-4111-8111-111111111111')
  })
})

// The already-explained refusal of gnubok_match_batch_allocate names the link
// tool to use instead; without the key's scopes it named gnubok_reconcile_match
// to a key minted before reconciliation:write existed (feedback seqs 817176,
// 817189).
describe.each([
  ['gnubok_match_batch_allocate', { transaction_id: 'tx-1', allocations: [{ kind: 'customer_invoice', invoice_id: 'inv-1', amount: 100 }] }],
  // Its possible-duplicate refusal names gnubok_link_expense_payout only to a key with suppliers:write.
  ['gnubok_match_expense_payout', { transaction_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', claim_ids: ['ffffffff-ffff-4fff-8fff-ffffffffffff'] }],
  // The same, for gnubok_link_rot_rut_payout_voucher and invoices:write.
  ['gnubok_settle_rot_rut_payout', { transaction_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', request_ids: ['ffffffff-ffff-4fff-8fff-ffffffffffff'] }],
])('dispatcher injects __keyScopes into %s', (toolName, toolArgs) => {
  beforeEach(() => {
    vi.mocked(validateApiKey).mockResolvedValueOnce({
      userId: 'user-1',
      companyId: '11111111-1111-4111-8111-111111111111',
      scopes: ['transactions:read', 'transactions:write'],
      apiKeyId: 'key-1',
      apiKeyName: 'MCP-klient (OAuth)',
      mode: 'live',
    } as never)
  })

  it('passes the validated key scopes as __keyScopes', async () => {
    const tool = tools.find((t) => t.name === toolName)!
    const spy = vi.spyOn(tool, 'execute').mockResolvedValue({ stubbed: true })
    try {
      await handleMcpRequest(mcpToolCall(toolName, toolArgs))
      expect(spy).toHaveBeenCalledTimes(1)
      const args = spy.mock.calls[0][0] as Record<string, unknown>
      expect(args.__keyScopes).toEqual(['transactions:read', 'transactions:write'])
    } finally {
      spy.mockRestore()
    }
  })
})

// gnubok_create_supplier refuses an org number that has a card, and names the
// card only to a key with suppliers:read. gnubok_agi_submit answers the pay its
// declaration states only to one with payroll:read.
describe.each([
  ['gnubok_create_supplier', 'suppliers:write', { name: 'Elnät AB' }],
  ['gnubok_agi_submit', 'skatteverket:write', { salary_run_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }],
])('dispatcher injects __keyScopes into %s', (toolName, scope, toolArgs) => {
  it('passes a key that may only write as one', async () => {
    vi.mocked(validateApiKey).mockResolvedValueOnce({
      userId: 'user-1',
      companyId: '11111111-1111-4111-8111-111111111111',
      scopes: [scope],
      apiKeyId: 'key-1',
      apiKeyName: 'CI key',
      mode: 'live',
    } as never)
    const tool = tools.find((t) => t.name === toolName)!
    const spy = vi.spyOn(tool, 'execute').mockResolvedValue({ stubbed: true })
    try {
      await handleMcpRequest(mcpToolCall(toolName, toolArgs))
      expect((spy.mock.calls[0][0] as Record<string, unknown>).__keyScopes).toEqual([scope])
    } finally {
      spy.mockRestore()
    }
  })
})

// A verifikat's lines and correction history are served by gnubok_get_record
// only to a key with reports:read; the tool can tell only from the scopes the
// dispatcher hands it, so a documents-only key must arrive as one.
describe('dispatcher injects __keyScopes into gnubok_get_record', () => {
  beforeEach(() => {
    vi.mocked(validateApiKey).mockResolvedValueOnce({
      userId: 'user-1',
      companyId: '11111111-1111-4111-8111-111111111111',
      scopes: ['documents:read'],
      apiKeyId: 'key-1',
      apiKeyName: 'Documents only',
      mode: 'live',
    } as never)
  })

  it('passes a documents-only key as __keyScopes', async () => {
    const getRecord = tools.find((t) => t.name === 'gnubok_get_record')!
    const spy = vi.spyOn(getRecord, 'execute').mockResolvedValue({ stubbed: true })
    try {
      await handleMcpRequest(mcpToolCall('gnubok_get_record', { record_ref: 'journal_entry:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }))
      expect(spy).toHaveBeenCalledTimes(1)
      const args = spy.mock.calls[0][0] as Record<string, unknown>
      expect(args.__keyScopes).toEqual(['documents:read'])
    } finally {
      spy.mockRestore()
    }
  })
})

// gnubok_link_document_to_voucher names a bank row holding the document by its
// date, amount and text only for a key with transactions:read, and
// gnubok_create_voucher the invoices a credit note may be for only for one with
// suppliers:read; without the scopes they take the caller for the in-app chat
// and name them in full, so a bookkeeping-only key must arrive as one.
describe.each([
  ['gnubok_link_document_to_voucher', {
    document_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    journal_entry_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  }],
  ['gnubok_create_voucher', {
    entry_date: '2026-09-18',
    description: 'Kreditfaktura',
    lines: [{ account_number: '2440', debit_amount: 100 }, { account_number: '4010', credit_amount: 100 }],
  }],
])('dispatcher injects __keyScopes into %s', (toolName, toolArgs) => {
  beforeEach(() => {
    vi.mocked(validateApiKey).mockResolvedValueOnce({
      userId: 'user-1',
      companyId: '11111111-1111-4111-8111-111111111111',
      scopes: ['bookkeeping:write'],
      apiKeyId: 'key-1',
      apiKeyName: 'Bookkeeping only',
      mode: 'live',
    } as never)
  })

  it('passes a bookkeeping-only key as __keyScopes', async () => {
    const tool = tools.find((t) => t.name === toolName)!
    const spy = vi.spyOn(tool, 'execute').mockResolvedValue({ stubbed: true })
    try {
      await handleMcpRequest(mcpToolCall(toolName, toolArgs))
      expect(spy).toHaveBeenCalledTimes(1)
      const args = spy.mock.calls[0][0] as Record<string, unknown>
      expect(args.__keyScopes).toEqual(['bookkeeping:write'])
    } finally {
      spy.mockRestore()
    }
  })
})

// The payroll tools that write over registered days answer what those days
// hold only to a key with payroll:read (lib/salary/overwritten-days.ts).
// Without the scopes they take the caller for the in-app chat, so a key that
// writes and does not read must arrive as one, called directly or through the
// bridge.
describe('dispatcher injects __keyScopes into the payroll tools that write over registered days', () => {
  it.each(['gnubok_set_worked_days', 'gnubok_register_absence', 'gnubok_decide_absence_request', 'gnubok_decide_worked_hours_report'])('%s', async (name) => {
    const key = { userId: 'user-1', companyId: '11111111-1111-4111-8111-111111111111', scopes: ['payroll:write'], apiKeyId: 'key-1', apiKeyName: 'Payroll writer', mode: 'live' }
    const tool = tools.find((t) => t.name === name)!
    const spy = vi.spyOn(tool, 'execute').mockResolvedValue({ stubbed: true })
    try {
      const required = Object.fromEntries(((tool.inputSchema as { required?: string[] }).required ?? []).map((field) => [field, '2026-03-02']))
      // The bridge carries only what tools/list leaves out.
      const calls = [mcpToolCall(name, required), ...(isDefaultCatalogTool(tool) ? [] : [mcpToolCall('gnubok_stage_tool', { tool: name, arguments: required })])]
      for (const call of calls) {
        vi.mocked(validateApiKey).mockResolvedValueOnce(key as never)
        await handleMcpRequest(call)
      }
      expect(spy.mock.calls.map(([args]) => (args as Record<string, unknown>).__keyScopes)).toEqual(calls.map(() => ['payroll:write']))
    } finally {
      spy.mockRestore()
    }
  })
})

// tools/list advertises company_id on the bridge itself, so agents send it
// next to `tool`. It used to be dropped there and the inner tool ran on the
// key's default company (feedback seq 561118, 694132): another company's data,
// silently.
describe('bridge company_id next to tool', () => {
  const OTHER_COMPANY = '22222222-2222-4222-8222-222222222222'
  const DEFAULT_COMPANY = '11111111-1111-4111-8111-111111111111'

  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  it('routes the inner tool to the company named next to tool', async () => {
    const eventPromise = captureNextToolCalled()

    await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', {
        tool: 'gnubok_sie_import_status',
        company_id: OTHER_COMPANY,
        arguments: {},
      }),
    )

    const event = await eventPromise
    expect(event.tool).toBe('gnubok_sie_import_status')
    expect((event as unknown as { companyId: string }).companyId).toBe(OTHER_COMPANY)
  })

  it('accepts the same id in both places', async () => {
    const eventPromise = captureNextToolCalled()

    await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', {
        tool: 'gnubok_sie_import_status',
        company_id: OTHER_COMPANY,
        arguments: { company_id: OTHER_COMPANY },
      }),
    )

    const event = await eventPromise
    expect(event.errorKind).not.toBe('bridge_refused')
    expect((event as unknown as { companyId: string }).companyId).toBe(OTHER_COMPANY)
  })

  it('refuses two different ids instead of picking one', async () => {
    const eventPromise = captureNextToolCalled()

    const response = await handleMcpRequest(
      mcpToolCall('gnubok_call_tool', {
        tool: 'gnubok_sie_import_status',
        company_id: OTHER_COMPANY,
        arguments: { company_id: DEFAULT_COMPANY },
      }),
    )
    const { isError, payload } = await parsedToolResult(response)

    expect(isError).toBe(true)
    expect(JSON.stringify(payload)).toMatch(/company_id is given twice/)
    const event = await eventPromise
    expect(event.errorKind).toBe('bridge_refused')
  })

  it('carries company_id through gnubok_stage_tool too', async () => {
    keyWithScopes(['payroll:write'])
    const eventPromise = captureNextToolCalled()

    await handleMcpRequest(
      mcpToolCall('gnubok_stage_tool', {
        tool: 'gnubok_log_mileage_trip',
        company_id: OTHER_COMPANY,
        arguments: MILEAGE_TRIP_ARGS,
      }),
    )

    const event = await eventPromise
    expect(event.tool).toBe('gnubok_log_mileage_trip')
    expect((event as unknown as { companyId: string }).companyId).toBe(OTHER_COMPANY)
  })
})

// Guessed names seen in telemetry: the answer names the real tool first, with how to reach it.
describe('unknown tool: did you mean', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
  })

  async function unknownToolMessage(name: string): Promise<string> {
    const response = await handleMcpRequest(mcpToolCall(name))
    const json = (await response.json()) as { error?: { message?: string } }
    return json.error?.message ?? ''
  }

  it('suggests the real read tool for a guessed get/list name', async () => {
    keyWithScopes(['reports:read', 'bookkeeping:read', 'transactions:read', 'companies:read'])
    const message = await unknownToolMessage('gnubok_get_chart_of_accounts')
    expect(message).toMatch(/Did you mean: [^?]*gnubok_list_accounts/)
  })

  it('names the bridge for a search-only suggestion', async () => {
    keyWithScopes(['reports:read', 'bookkeeping:read', 'transactions:read', 'companies:read'])
    const message = await unknownToolMessage('gnubok_list_bank_accounts')
    expect(message).toMatch(/gnubok_list_cash_accounts( \(via gnubok_call_tool\))?/)
  })

  it('never suggests a tool the key cannot call', async () => {
    keyWithScopes([])
    const message = await unknownToolMessage('gnubok_get_chart_of_accounts')
    expect(message).not.toMatch(/Did you mean: [^?]*gnubok_list_accounts/)
    expect(message).toContain('gnubok_search_tools')
  })
})
