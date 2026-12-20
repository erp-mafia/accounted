import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'

/**
 * What a byrå lets a connection do at its clients, at the dispatcher
 * (connection_limits, lib/permissions/connection-limits.ts). The key reaches
 * three companies: one without limits, one where it may only propose, one
 * where it is paused.
 *   - a tool that stages passes where the key may only propose, one that acts
 *     at once is refused before it runs;
 *   - a permission switched off refuses the staging too;
 *   - a paused company answers CONNECTION_PAUSED, also for a read;
 *   - the same holds per company in cross-company staging.
 */

// Hoisted: the api-keys mock factory below reads the ids at hoist time.
const { FREE, LIMITED, PAUSED } = vi.hoisted(() => ({
  FREE: '11111111-1111-4111-8111-111111111111',
  LIMITED: '22222222-2222-4222-8222-222222222222',
  PAUSED: '33333333-3333-4333-8333-333333333333',
}))
const ENDPOINT = 'http://localhost:3000/api/extensions/ext/mcp-server/mcp'

const mocks = vi.hoisted(() => ({
  memberships: {} as Record<string, { role: string; name: string }>,
  tablesTouched: [] as string[],
  getUserCompanies: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getUserCompanies: (...args: unknown[]) => mocks.getUserCompanies(...args),
}))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/entitlements/multi-user', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/multi-user')>()
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'entitled', graceEndsAt: null }) }
})

function serviceClient() {
  const membershipChain: Record<string, ReturnType<typeof vi.fn>> = {}
  let requested: string | null = null
  Object.assign(membershipChain, {
    select: vi.fn(() => membershipChain),
    eq: vi.fn((column: string, value: string) => {
      if (column === 'company_id') requested = value
      return membershipChain
    }),
    is: vi.fn(() => membershipChain),
    maybeSingle: vi.fn(async () => {
      const id = requested
      requested = null
      const membership = id ? mocks.memberships[id] : undefined
      return {
        data: membership && id
          ? { company_id: id, role: membership.role, companies: { archived_at: null, name: 'Legal', company_settings: { company_name: membership.name } } }
          : null,
        error: null,
      }
    }),
  })
  const pendingChain: Record<string, ReturnType<typeof vi.fn>> = {}
  Object.assign(pendingChain, {
    select: vi.fn(() => pendingChain),
    eq: vi.fn(() => pendingChain),
    in: vi.fn(() => pendingChain),
    order: vi.fn(() => pendingChain),
    range: vi.fn(async () => ({ data: [], error: null, count: 0 })),
    maybeSingle: vi.fn(async () => ({ data: null, error: null })),
  })
  const settingsChain = {
    select: vi.fn(() => ({ in: vi.fn(() => ({ order: vi.fn(() => ({ range: vi.fn().mockResolvedValue({ data: [], error: null }) })) })) })),
  }
  return {
    from: vi.fn((table: string) => {
      mocks.tablesTouched.push(table)
      if (table === 'company_members') return membershipChain
      if (table === 'pending_operations') return pendingChain
      if (table === 'company_settings') return settingsChain
      throw new Error(`Unexpected table: ${table}`)
    }),
  }
}

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    validateApiKey: vi.fn().mockResolvedValue({
      userId: 'user-1',
      companyId: FREE,
      scopes: ['companies:read', 'pending_operations:read', 'customers:write', 'transactions:write'],
      apiKeyId: 'key-1',
      apiKeyName: 'Limited key',
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: [FREE, LIMITED],
      readOnlyCompanyIds: null,
      pausedCompanyIds: [PAUSED],
      connectionLimits: new Map([[LIMITED, { 'bookkeeping.write': 'propose', invoicing: 'never' }]]),
    }),
    createServiceClientNoCookies: vi.fn(() => serviceClient()),
  }
})

import { handleMcpRequest } from '../server'

function toolCall(name: string, args: Record<string, unknown>): Request {
  return new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_test-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
}

async function parseTool(response: Response) {
  const json = await response.json()
  const result = json.result as { isError?: boolean; content: Array<{ text: string }> }
  return {
    isError: result.isError === true,
    text: JSON.parse(result.content[0].text) as Record<string, unknown>,
  }
}

function errorOf(text: Record<string, unknown>) {
  return text.error as { code: string; message_en?: string; message?: string }
}

const company = (id: string, name: string) => ({
  company_id: id,
  role: 'owner',
  companies: { id, name, archived_at: null, org_number: null, entity_type: 'aktiebolag', team_id: null },
})

describe('what the byrå limits, at the dispatcher', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    mocks.tablesTouched.length = 0
    mocks.memberships = { [FREE]: { role: 'owner', name: 'Fri AB' }, [LIMITED]: { role: 'owner', name: 'Begränsad AB' }, [PAUSED]: { role: 'owner', name: 'Pausad AB' } }
    mocks.getUserCompanies.mockResolvedValue([company(FREE, 'Fri AB'), company(LIMITED, 'Begränsad AB'), company(PAUSED, 'Pausad AB')])
  })

  const codeOf = async (name: string, args: Record<string, unknown>) => {
    const result = await parseTool(await handleMcpRequest(toolCall(name, args)))
    return result.isError ? errorOf(result.text).code : null
  }

  it('refuses a tool that acts at once where the connection may only propose, before it runs', async () => {
    expect(await codeOf('gnubok_auto_match_period', { company_id: LIMITED })).toBe('CONNECTION_LIMIT_PROPOSE')
    expect(mocks.tablesTouched).not.toContain('transactions')
  })

  it('refuses a permission that is switched off, staged or not', async () => {
    expect(await codeOf('gnubok_create_customer', { company_id: LIMITED, name: 'Kund AB' })).toBe('CONNECTION_LIMIT_NEVER')
    expect(mocks.tablesTouched).not.toContain('customers')
  })

  it('limits nothing at a company without limits', async () => {
    expect(await codeOf('gnubok_create_customer', { company_id: FREE, name: 'Kund AB' })).not.toMatch(/^CONNECTION_/)
  })

  it('still reads where it is limited', async () => {
    expect(await codeOf('gnubok_list_pending_operations', { company_id: LIMITED })).toBeNull()
  })

  it('answers a paused company by what happened, for a read too, and reads nothing there', async () => {
    expect(await codeOf('gnubok_list_pending_operations', { company_id: PAUSED })).toBe('CONNECTION_PAUSED')
    expect(mocks.tablesTouched).not.toContain('pending_operations')
  })

  it('refuses per company in cross-company staging', async () => {
    const result = await parseTool(
      await handleMcpRequest(toolCall('gnubok_stage_across_companies', { tool: 'gnubok_create_customer', arguments: { name: 'Kund AB' }, scope: [LIMITED] })),
    )
    const rows = result.text.results as Array<{ ok: boolean; error?: { code: string } }>
    expect(rows.map((row) => row.error?.code)).toEqual(['CONNECTION_LIMIT_NEVER'])
    expect(result.text.staged_count).toBe(0)
  })
})
