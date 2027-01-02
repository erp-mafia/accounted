/**
 * What an agent sees of each representative company (tests/fixtures/
 * representative-companies.ts): the tools/list names for single-company,
 * multi-company, read-only and anonymous connections, and the briefing's
 * capabilities digest and recommended_tools reach.
 *
 * Written before tools/list and the briefing read the resolved capabilities
 * object (lib/modules/capabilities.ts) and kept byte-identical since: the
 * packages step changes how MCP decides, never what it lists. A diff here is
 * a visible change. Update the snapshot only when the catalog itself changes
 * (a tool added to or removed from the default catalog), never to absorb a
 * capabilities change.
 *
 * The rollout parts (ROLLOUT_PARTS) add an entry for an active module whose
 * part is off: year-end, whose Avtal och åtaganden none of these companies
 * has (BOLAGET_COMPANY_IDS is empty here). It is taken out before the
 * snapshot and pinned beside it, so the snapshot stays what it was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { ALL_SCOPES, DEFAULT_SCOPES } from '@/lib/auth/scope-catalog'
import { createTableMockSupabase } from '@/tests/helpers'
import {
  REPRESENTATIVE_COMPANIES,
  representativeCompanyTables,
  type RepresentativeCompany,
} from '@/tests/fixtures/representative-companies'

const mocks = vi.hoisted(() => ({
  getUserCompanies: vi.fn(),
  validateApiKey: vi.fn(),
  supabase: null as unknown,
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getUserCompanies: (...args: unknown[]) => mocks.getUserCompanies(...args),
}))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/entitlements/multi-user', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/multi-user')>()
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'entitled', graceEndsAt: null }) }
})
vi.mock('@/lib/auth/rate-limit-http', () => ({ checkRateLimit: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    validateApiKey: (...args: unknown[]) => mocks.validateApiKey(...args),
    createServiceClientNoCookies: vi.fn(() => mocks.supabase),
  }
})

import { handleMcpRequest, tools } from '../server'
import { resetReachableCompanyCountCache } from '../company-routing'

const OTHER_COMPANY_ID = 'b2b2b2b2-0000-4000-8000-000000000009'

const membership = (companyId: string, archivedAt: string | null = null) => ({
  company_id: companyId,
  companies: { id: companyId, name: 'X', archived_at: archivedAt },
})

function useCompany(company: RepresentativeCompany, opts: { scopes: readonly string[]; reach?: 'one' | 'two' }) {
  const { supabase } = createTableMockSupabase(representativeCompanyTables(company))
  mocks.supabase = supabase
  mocks.validateApiKey.mockResolvedValue({
    userId: 'user-1',
    companyId: company.id,
    scopes: [...opts.scopes],
    apiKeyId: 'key-1',
    apiKeyName: 'Snapshot key',
    mode: 'live',
  })
  mocks.getUserCompanies.mockResolvedValue(
    opts.reach === 'two'
      ? [membership(company.id, company.companies.archived_at), membership(OTHER_COMPANY_ID)]
      : [membership(company.id, company.companies.archived_at)],
  )
  return supabase
}

async function listTools(opts: { anonymous?: boolean; query?: string } = {}): Promise<Response> {
  const request = new Request(`http://localhost:3000/api/extensions/ext/mcp-server/mcp${opts.query ?? ''}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.anonymous ? {} : { Authorization: 'Bearer test-token' }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  return handleMcpRequest(request)
}

async function listedToolNames(opts: { anonymous?: boolean } = {}): Promise<string[]> {
  const json = await (await listTools(opts)).json()
  return (json.result.tools as Array<{ name: string }>).map((t) => t.name)
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  resetReachableCompanyCountCache()
  vi.stubEnv('BOLAGET_COMPANY_IDS', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('tools/list for each representative company', () => {
  it.each(REPRESENTATIVE_COMPANIES.map((c) => [c.name, c] as const))(
    'single-company key with every scope: %s',
    async (_name, company) => {
      useCompany(company, { scopes: ALL_SCOPES })
      expect(await listedToolNames()).toMatchSnapshot()
    },
  )

  it('single-company key with the default read-only scopes', async () => {
    useCompany(REPRESENTATIVE_COMPANIES[0], { scopes: DEFAULT_SCOPES })
    expect(await listedToolNames()).toMatchSnapshot()
  })

  it('a key that reaches two companies', async () => {
    useCompany(REPRESENTATIVE_COMPANIES[1], { scopes: ALL_SCOPES, reach: 'two' })
    expect(await listedToolNames()).toMatchSnapshot()
  })

  it('an anonymous connection', async () => {
    useCompany(REPRESENTATIVE_COMPANIES[0], { scopes: ALL_SCOPES })
    expect(await listedToolNames({ anonymous: true })).toMatchSnapshot()
  })

  // Each entry is written once per process and reused (listedToolJson), so a
  // connection must never get the one written for another kind of connection.
  it('gives each kind of connection its own tool names and company_id, whoever asked before', async () => {
    const kinds = (['gnubok', 'accounted'] as const).flatMap((namespace) =>
      (['one', 'two'] as const).map((reach) => ({ namespace, reach })))
    const first: string[] = []
    const connect = useCompany // not a React hook, whatever lint makes of its name in a loop
    // Every kind, then every kind again in the opposite order.
    for (const kind of [...kinds, ...kinds.toReversed()]) {
      resetReachableCompanyCountCache()
      connect(REPRESENTATIVE_COMPANIES[1], { scopes: ALL_SCOPES, reach: kind.reach })
      const response = await listTools({ query: kind.namespace === 'accounted' ? '?tool_namespace=accounted' : '' })
      expect(response.headers.get('content-type')).toBe('application/json')
      const text = await response.text()
      if (first.length < kinds.length) first.push(text)
      else expect(text).toBe(first[kinds.indexOf(kind)])
    }

    for (const [i, { namespace, reach }] of kinds.entries()) {
      const { jsonrpc, id, result } = JSON.parse(first[i])
      expect({ jsonrpc, id }).toEqual({ jsonrpc: '2.0', id: 1 })
      const listed = result.tools as Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>
      expect(listed.length).toBeGreaterThan(50)
      expect(listed.every((t) => t.name.startsWith(`${namespace}_`))).toBe(true)
      expect(listed.some((t) => t.inputSchema.properties?.company_id)).toBe(reach === 'two')
    }
  })
})

describe('the agent briefing for each representative company', () => {
  const briefing = () => tools.find((t) => t.name === 'gnubok_get_agent_briefing')!

  it.each(REPRESENTATIVE_COMPANIES.map((c) => [c.name, c] as const))('%s', async (_name, company) => {
    const supabase = useCompany(company, { scopes: ALL_SCOPES })
    const result = (await briefing().execute(
      { __keyScopes: ALL_SCOPES, __simpleCompanyMode: true },
      company.id,
      'user-1',
      supabase as never,
      { type: 'api_key', label: 'Snapshot key' },
    )) as { capabilities?: Array<{ id: string; parts?: unknown }>; recommended_tools: unknown }
    const capabilities = result.capabilities?.filter((entry) => !entry.parts)
    expect({ capabilities, recommended_tools: result.recommended_tools }).toMatchSnapshot()
    expect(result.capabilities?.filter((entry) => entry.parts)).toEqual([
      { id: 'year-end', status: 'active', reasons: [], parts: [{ id: 'commitments', status: 'off', reasons: ['switched_on_per_company'] }] },
    ])
  })
})
