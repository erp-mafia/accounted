import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'

/**
 * resources/read holds a key to its scopes. A data resource shows what tools
 * read (the books, the bank, the archive, the company's state), so a key reads
 * it only with the scope of every tool it names (McpResource.tools, through
 * TOOL_SCOPE_MAP), and is refused with the INSUFFICIENT_SCOPE answer
 * tools/call gives, on both URI forms, before the company is resolved or
 * anything is read. Before this every key read every resource: a key with
 * only the invoice scopes read the verifikat and bank rows of
 * Accounted://recent-activity.
 */

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const ENDPOINT = 'http://localhost:3000/api/extensions/ext/mcp-server/mcp'

const mocks = vi.hoisted(() => ({
  scopes: [] as string[],
  reads: [] as string[],
  tables: [] as string[],
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getUserCompanies: vi.fn(async () => [{ company_id: COMPANY_ID, companies: { id: COMPANY_ID, name: 'Test AB', archived_at: null } }]),
}))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/entitlements/multi-user', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/multi-user')>()
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'entitled', graceEndsAt: null }) }
})

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    validateApiKey: vi.fn(async () => ({
      userId: 'user-1',
      companyId: COMPANY_ID,
      scopes: [...mocks.scopes],
      apiKeyId: 'key-1',
      apiKeyName: 'Test Key',
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
    })),
    createServiceClientNoCookies: vi.fn(() => serviceClient()),
  }
})

// Each data resource records that it was read instead of reading the books.
vi.mock('../resources', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../resources')>()
  for (const resource of actual.dataResources) {
    resource.read = async () => {
      mocks.reads.push(resource.uri)
      return { read: resource.uri }
    }
  }
  return actual
})

/** The owner's membership row; every table the request touches is recorded. */
function serviceClient() {
  const chain: Record<string, ReturnType<typeof vi.fn>> = {}
  Object.assign(chain, {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    is: vi.fn(() => chain),
    maybeSingle: vi.fn(async () => ({
      data: {
        company_id: COMPANY_ID,
        role: 'owner',
        companies: { archived_at: null, name: 'Test AB', company_settings: { company_name: 'Test AB' } },
      },
      error: null,
    })),
  })
  return {
    from: vi.fn((table: string) => {
      mocks.tables.push(table)
      if (table === 'company_members') return chain
      throw new Error(`Unexpected table: ${table}`)
    }),
  }
}

import { ALL_SCOPES, TOOL_SCOPE_MAP, type ApiKeyScope } from '@/lib/auth/api-keys'
import { assertResourceScopes, dataResources, type McpResource } from '../resources'
import { handleMcpRequest } from '../server'

/**
 * The scopes each data resource needs, pinned: the scope of each tool that
 * reads what it shows. A change here is a change of who reads the resource.
 */
const REQUIRED: Record<string, readonly ApiKeyScope[]> = {
  'Accounted://company/current': ['companies:read', 'reports:read', 'customers:read', 'suppliers:read', 'invoices:read', 'transactions:read'],
  'Accounted://chart-of-accounts': ['reports:read'],
  'Accounted://period/active': ['reports:read', 'companies:read'],
  'Accounted://recent-activity': ['reports:read', 'invoices:read', 'transactions:read'],
  'Accounted://capabilities': ['reports:read', 'companies:read'],
  'Accounted://settings/vat-treatments': [],
  'Accounted://attention': [
    'transactions:read',
    'invoices:read',
    'suppliers:read',
    'pending_operations:read',
    'documents:read',
    'reports:read',
    'reconciliation:read',
    'companies:read',
  ],
  'Accounted://ledger/context': ['reports:read', 'transactions:read', 'companies:read'],
  'Accounted://booking-templates': [],
  'Accounted://reconciliation/summary': ['reconciliation:read'],
  'Accounted://arkiv/map': ['documents:read'],
  'Accounted://arkiv/missing': ['documents:read'],
  'Accounted://arkiv/graph': ['documents:read'],
}

/** The scopes of a key whose user may use INVOICER_API_SCOPES only: customers, invoices, articles. */
const INVOICE_ONLY_SCOPES: ApiKeyScope[] = [
  'customers:read',
  'customers:write',
  'invoices:read',
  'invoices:draft',
  'invoices:write',
  'articles:read',
  'articles:write',
]

const GUARDED = Object.entries(REQUIRED).filter(([, scopes]) => scopes.length > 0)
const OPEN = Object.entries(REQUIRED).filter(([, scopes]) => scopes.length === 0).map(([uri]) => uri)

/** The same resource for the company by id: Accounted://company/{id}/{resource}. */
function companyUri(uri: string): string {
  const path = uri === 'Accounted://company/current' ? 'context' : uri.slice('Accounted://'.length)
  return `Accounted://company/${COMPANY_ID}/${path}`
}

async function readResource(uri: string) {
  const response = await handleMcpRequest(
    new Request(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } }),
    }),
  )
  const body = (await response.json()) as { error?: { code: number; message: string }; result?: { contents?: unknown[] } }
  return { error: body.error ?? null, read: Array.isArray(body.result?.contents) }
}

function insufficient(scope: string): string {
  return `Insufficient scope: this API key does not have the "${scope}" scope`
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  mocks.reads.length = 0
  mocks.tables.length = 0
  mocks.scopes = [...ALL_SCOPES]
})

describe('the scopes a data resource needs', () => {
  it('pins every data resource', () => {
    expect(dataResources.map((resource) => resource.uri).sort()).toEqual(Object.keys(REQUIRED).sort())
  })

  it.each(dataResources.map((resource) => [resource.uri, resource] as const))(
    '%s needs the scopes of the tools it names, every one of them mapped',
    (uri, resource) => {
      for (const tool of resource.tools) expect(Object.hasOwn(TOOL_SCOPE_MAP, tool), tool).toBe(true)
      expect(new Set(resource.tools.map((tool) => TOOL_SCOPE_MAP[tool]))).toEqual(new Set(REQUIRED[uri]))
    },
  )

  it('refuses every key a resource that names a tool with no scope', () => {
    const resource: McpResource = {
      uri: 'Accounted://test',
      name: 'Test',
      description: 'A resource naming a tool that has no scope.',
      mimeType: 'application/json',
      tools: ['gnubok_list_invoices', 'gnubok_no_such_tool'],
      read: async () => ({}),
    }
    expect(() => assertResourceScopes(resource, [...ALL_SCOPES])).toThrow(/gnubok_no_such_tool, which has no scope assigned/)
    expect(() => assertResourceScopes(resource, [...ALL_SCOPES])).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }))
  })
})

describe('resources/read', () => {
  it.each(GUARDED.flatMap(([uri, scopes]) => scopes.map((scope) => [uri, scope] as const)))(
    'refuses %s to a key without %s, on both URIs, reading nothing',
    async (uri, scope) => {
      mocks.scopes = ALL_SCOPES.filter((held) => held !== scope)

      for (const asked of [uri, companyUri(uri)]) {
        const result = await readResource(asked)
        expect(result.read, asked).toBe(false)
        expect(result.error?.message, asked).toContain(insufficient(scope))
      }
      expect(mocks.reads).toEqual([])
      expect(mocks.tables).toEqual([])
    },
  )

  it.each(GUARDED)('reads %s with exactly the scopes it needs, on both URIs', async (uri, scopes) => {
    mocks.scopes = [...scopes]

    for (const asked of [uri, companyUri(uri)]) {
      const result = await readResource(asked)
      expect(result.error, asked).toBeNull()
      expect(result.read, asked).toBe(true)
    }
    expect(mocks.reads).toEqual([uri, uri])
  })

  it.each(OPEN)('reads %s, which shows no company data, with any scope', async (uri) => {
    mocks.scopes = ['events:read']

    const result = await readResource(uri)

    expect(result.error).toBeNull()
    expect(mocks.reads).toEqual([uri])
  })

  it('gives a key with only the invoice scopes no data resource but the catalogues', async () => {
    mocks.scopes = [...INVOICE_ONLY_SCOPES]

    for (const [uri] of GUARDED) {
      const result = await readResource(uri)
      expect(result.read, uri).toBe(false)
      expect(result.error?.message, uri).toContain('Insufficient scope')
    }
    expect(mocks.reads).toEqual([])
  })

  it('counts a refused read by its code on both URIs', async () => {
    mocks.scopes = ALL_SCOPES.filter((held) => held !== 'reports:read')
    const events: Array<{ uri: string; success: boolean; errorCode: string | null }> = []
    eventBus.on('mcp.resource_read', (payload) => {
      events.push(payload as { uri: string; success: boolean; errorCode: string | null })
    })

    await readResource('Accounted://recent-activity')
    await readResource(companyUri('Accounted://recent-activity'))
    await vi.waitFor(() => expect(events).toHaveLength(2))

    expect(events.map((event) => [event.success, event.errorCode])).toEqual([
      [false, 'INSUFFICIENT_SCOPE'],
      [false, 'INSUFFICIENT_SCOPE'],
    ])
  })
})
