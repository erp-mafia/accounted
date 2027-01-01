/**
 * What an invoicing-role key reaches over MCP (lib/auth/invoicer-role.ts
 * roleAllowsMcpTool), held to the dashboard's routes as on v1:
 *   - a tool that runs on the call (a read, or a direct write such as the
 *     ROT/RUT file) is refused where it does what a dashboard route the role
 *     does not reach does, with the dashboard's answer;
 *   - a tool that stages may stage, as #4426 found for paid_at_issue: what
 *     it stages is approved by someone the role is not, since every tool that
 *     approves needs a scope the role is refused. That a staging tool
 *     commits nothing is staging-behaviour.test.ts's to prove;
 *   - except one whose preview shows what the role reads nowhere (a
 *     verifikat's text, an archived file's name): its dry run reads it on
 *     the call, so it is refused like a read (INVOICER_MCP_PREVIEW_ROUTES).
 * Every tool of the role's scopes that runs on the call is classified below.
 * The data resources (the books, the bank, the archive, the company's
 * state) are refused to the role on both of their URIs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
// The role the membership row answers, and every client the calls used.
const membership = vi.hoisted(() => ({ role: 'invoicer', clients: [] as Array<{ tables: () => string[] }> }))

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  const { createRowsMockSupabase } = await import('@/tests/helpers')
  return {
    ...actual,
    extractBearerToken: vi.fn().mockReturnValue('test-token'),
    validateApiKey: vi.fn(),
    // One membership row; the tables the permitted calls below read hold none.
    createServiceClientNoCookies: vi.fn(() => {
      const mock = createRowsMockSupabase({
        company_members: [{ company_id: COMPANY_ID, user_id: 'user-1', role: membership.role }],
        invoices: [],
        journal_entries: [],
        transactions: [],
        rot_rut_payout_request_items: [],
      })
      membership.clients.push(mock)
      return mock.supabase
    }),
  }
})

/** Every table the calls so far read. */
const tablesRead = () => membership.clients.flatMap((client) => client.tables())

import { ALL_SCOPES, validateApiKey, TOOL_SCOPE_MAP, type ApiKeyScope } from '@/lib/auth/api-keys'
import {
  INVOICER_API_OPERATION_ROUTES,
  INVOICER_API_SCOPES,
  INVOICER_MCP_PREVIEW_ROUTES,
  INVOICER_MCP_TOOL_ROUTES,
  INVOICER_ROUTE_REFUSAL,
  roleAllowsMcpTool,
} from '@/lib/auth/invoicer-role'
import { DIRECT_WRITE_SCOPES } from '@/lib/auth/scope-catalog'
import { ALL_OPERATIONS } from '@/lib/operations/registry'
import { mcpCompanyWriteRefusal, type McpCompanyContext } from '../company-routing'
import { handleMcpRequest, isStagingTool, tools } from '../server'

const OPERATIONS = new Map(ALL_OPERATIONS.map((op) => [op.id, op]))
const OPERATION_BY_TOOL = new Map(ALL_OPERATIONS.flatMap((op) => (op.mcp ? [[op.mcp.name, op] as const] : [])))
const TOOLS = new Map(tools.map((tool) => [tool.name, tool]))

function useKey(scopes: readonly ApiKeyScope[]) {
  vi.mocked(validateApiKey).mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    scopes: [...scopes],
    apiKeyId: 'key-1',
    apiKeyName: 'Test Key',
  } as Awaited<ReturnType<typeof validateApiKey>>)
}

async function callTool(name: string, args: Record<string, unknown>) {
  const response = await handleMcpRequest(
    new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  )
  const body = (await response.json()) as {
    error?: { message?: string }
    result?: { isError?: boolean; content?: Array<{ text: string }> }
  }
  return {
    // A JSON-RPC error (a refused key, a malformed call) is not a tool result.
    protocolError: body.error?.message ?? null,
    isError: body.result?.isError === true,
    text: body.result?.content?.[0]?.text ?? '',
  }
}

async function readResource(uri: string) {
  const response = await handleMcpRequest(
    new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } }),
    }),
  )
  const body = (await response.json()) as { error?: { message?: string }; result?: { contents?: unknown[] } }
  return { error: body.error?.message ?? null, read: Array.isArray(body.result?.contents) }
}

/** A tool of the role's scopes as the rule reads it: its operation, and whether it stages. */
function reachOf(name: string) {
  const tool = TOOLS.get(name)
  const op = OPERATION_BY_TOOL.get(name)
  const stages = tool ? isStagingTool(tool) : op?.kind === 'write' && op.mcp?.stage !== undefined
  return { name, operation: op?.id, stages }
}

const invoicer: McpCompanyContext = {
  companyId: COMPANY_ID,
  companyName: 'Test AB',
  orgNumber: null,
  role: 'invoicer',
  isDefault: true,
  keyAccess: 'write',
}

describe('the MCP tools of the operations an invoicing-role key is refused on v1', () => {
  it('refuses the ones that run on the call and lets the writes stage', () => {
    for (const operation of Object.keys(INVOICER_API_OPERATION_ROUTES)) {
      const op = OPERATIONS.get(operation)
      if (!op) {
        // mark-paid's tool is hand-written: it stages.
        expect(operation).toBe('invoices.mark-paid')
        expect(isStagingTool(TOOLS.get('gnubok_mark_invoice_as_paid')!)).toBe(true)
        continue
      }
      // v1 only: no MCP door to hold.
      if (!op.mcp) continue
      const reach = reachOf(op.mcp.name)
      if (op.kind === 'write') {
        // A generated write stages unless it is a direct write (operation-tools.ts).
        expect(op.mcp?.stage, operation).toBeDefined()
        expect(DIRECT_WRITE_SCOPES, operation).not.toContain(op.scope)
        // One whose preview shows what the role reads nowhere is refused like a read.
        const refused = Object.hasOwn(INVOICER_MCP_PREVIEW_ROUTES, op.mcp.name)
        expect(roleAllowsMcpTool('invoicer', reach), operation).toBe(!refused)
        if (refused) expect(mcpCompanyWriteRefusal(invoicer, op.scope, reach), operation).toBe(INVOICER_ROUTE_REFUSAL.code)
      } else {
        expect(reach.stages, operation).toBe(false)
        expect(roleAllowsMcpTool('invoicer', reach), operation).toBe(false)
        expect(mcpCompanyWriteRefusal(invoicer, op.scope, reach), operation).toBe(INVOICER_ROUTE_REFUSAL.code)
      }
    }
  })

  it('leave the approval outside the role: every tool that approves needs a scope the role is refused', () => {
    const approving = Object.entries(TOOL_SCOPE_MAP)
      .filter(([, scope]) => scope === 'pending_operations:approve')
      .map(([name]) => name)
    expect(approving).toEqual(expect.arrayContaining(['gnubok_approve_pending_operation', 'gnubok_approve_from_view', 'gnubok_reject_from_view']))
    for (const name of approving) {
      expect(mcpCompanyWriteRefusal(invoicer, TOOL_SCOPE_MAP[name]), name).toBe('ROLE_SCOPE_LIMITED')
    }
  })
})

describe("the MCP tools of the role's scopes that run on the call", () => {
  // The guard: a tool that runs on the call joins the role's reach only by
  // an edit of this list (or of INVOICER_MCP_TOOL_ROUTES or
  // INVOICER_API_OPERATION_ROUTES to refuse it).
  it('leave exactly these to the role, each what its dashboard routes do', () => {
    const direct = Object.entries(TOOL_SCOPE_MAP)
      .filter(([, scope]) => (INVOICER_API_SCOPES as readonly string[]).includes(scope))
      .map(([name]) => reachOf(name))
      .filter((reach) => !reach.stages)
    const left = direct.filter((reach) => roleAllowsMcpTool('invoicer', reach)).map((reach) => reach.name).sort()
    expect(left).toEqual([
      'gnubok_get_customer',
      'gnubok_get_invoice',
      'gnubok_get_invoice_deliveries',
      'gnubok_get_invoice_pdf',
      'gnubok_get_sales_order',
      'gnubok_list_articles',
      'gnubok_list_customers',
      'gnubok_list_invoice_designs',
      'gnubok_list_invoices',
      'gnubok_list_sales_orders',
      'gnubok_set_quote_status',
    ])
    // Every hand-written tool the role is refused is one of the role's scopes, so the rule is reached.
    for (const name of Object.keys(INVOICER_MCP_TOOL_ROUTES)) {
      expect(direct.some((reach) => reach.name === name), name).toBe(true)
    }
  })
})

describe('the MCP dispatcher', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    membership.role = 'invoicer'
    membership.clients = []
    useKey(INVOICER_API_SCOPES)
  })

  it.each([
    ['gnubok_generate_rot_rut_file', { deduction_type: 'rot', list_only: true }],
    ['gnubok_import_rot_rut_beslut', { file_content: '{}' }],
    ['gnubok_list_rot_rut_payout_requests', {}],
    ['gnubok_list_invoice_underlag', { invoice_id: COMPANY_ID }],
  ])('refuses an invoicer key %s with the dashboard answer before it runs', async (name, args) => {
    const result = await callTool(name, args)

    expect(result.protocolError).toBeNull()
    expect(result.isError).toBe(true)
    expect(result.text).toContain('FORBIDDEN')
    expect(result.text).toContain(INVOICER_ROUTE_REFUSAL.code)
    expect(tablesRead().filter((table) => table !== 'company_members')).toEqual([])
  })

  it('lets a key of the owner role past the role rule on the same tool', async () => {
    membership.role = 'owner'

    const result = await callTool('gnubok_generate_rot_rut_file', { deduction_type: 'rot', list_only: true })

    expect(result.protocolError).toBeNull()
    expect(result.isError, result.text).toBe(false)
  })

  it('leaves an invoicer key the tools of its routes', async () => {
    const result = await callTool('gnubok_list_invoices', {})

    expect(result.protocolError).toBeNull()
    expect(result.isError, result.text).toBe(false)
    expect(tablesRead()).toContain('invoices')
  })

  it.each([
    ['gnubok_link_invoice_to_voucher', [{ invoice_id: COMPANY_ID, journal_entry_id: COMPANY_ID }]],
    [
      'gnubok_register_booked_invoice',
      [
        { customer_id: COMPANY_ID, invoice_number: '1042', invoice_date: '2026-03-02', due_date: '2026-04-01', journal_entry_id: COMPANY_ID, total: 1250 },
        { customer_id: COMPANY_ID, invoice_number: '1042', invoice_date: '2026-03-02', due_date: '2026-04-01', journal_entry_id: COMPANY_ID, total: 1250, dry_run: true },
      ],
    ],
    [
      'gnubok_attach_invoice_underlag',
      [
        { invoice_id: COMPANY_ID, document_ids: [COMPANY_ID] },
        { invoice_id: COMPANY_ID, document_ids: [COMPANY_ID], dry_run: true },
      ],
    ],
    [
      'gnubok_detach_invoice_underlag',
      [
        { invoice_id: COMPANY_ID, document_id: COMPANY_ID },
        { invoice_id: COMPANY_ID, document_id: COMPANY_ID, dry_run: true },
      ],
    ],
  ] as const)('refuses an invoicer key the staging of %s, whose preview shows a verifikat or a file, before it reads it', async (name, calls) => {
    for (const args of calls) {
      const result = await callTool(name, { ...args })

      expect(result.protocolError).toBeNull()
      expect(result.isError).toBe(true)
      expect(result.text).toContain(INVOICER_ROUTE_REFUSAL.code)
    }
    expect(tablesRead().filter((table) => table !== 'company_members')).toEqual([])
  })

  it('refuses it through the stage bridge too', async () => {
    const result = await callTool('gnubok_stage_tool', {
      tool: 'gnubok_attach_invoice_underlag',
      arguments: { invoice_id: COMPANY_ID, document_ids: [COMPANY_ID] },
    })

    expect(result.protocolError).toBeNull()
    expect(result.isError).toBe(true)
    expect(result.text).toContain(INVOICER_ROUTE_REFUSAL.code)
    expect(tablesRead().filter((table) => table !== 'company_members')).toEqual([])
  })

  it('lets a key of the owner role stage them past the role rule', async () => {
    membership.role = 'owner'

    // This company has no such invoice: refused for that, past the role rule.
    const result = await callTool('gnubok_link_invoice_to_voucher', { invoice_id: COMPANY_ID, journal_entry_id: COMPANY_ID })

    expect(result.protocolError).toBeNull()
    expect(result.text).not.toContain(INVOICER_ROUTE_REFUSAL.code)
    expect(tablesRead()).toContain('invoices')
  })

  it('lets an invoicer key reach a staging tool of an operation it is refused on v1', async () => {
    // The staging itself needs the invoice, which this company does not have:
    // it is refused for that, past the role rule.
    const result = await callTool('gnubok_book_invoice', { invoice_id: COMPANY_ID })

    expect(result.protocolError).toBeNull()
    expect(result.text).not.toBe('')
    expect(result.text).not.toContain(INVOICER_ROUTE_REFUSAL.code)
  })
})

describe('the MCP data resources', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    membership.clients = []
    // Every scope, so what refuses is the role rule: a key with the role's
    // own scopes is refused these resources by their scopes already
    // (resource-scopes.test.ts).
    useKey(ALL_SCOPES)
  })

  it.each(['Accounted://recent-activity', `Accounted://company/${COMPANY_ID}/recent-activity`, 'Accounted://company/current'])(
    'refuses an invoicer key %s with the dashboard answer',
    async (uri) => {
      membership.role = 'invoicer'

      const result = await readResource(uri)

      expect(result.read).toBe(false)
      expect(result.error).toContain(INVOICER_ROUTE_REFUSAL.messageEn)
      expect(tablesRead().filter((table) => table !== 'company_members')).toEqual([])
    },
  )

  it('lets a key of the owner role past the role rule', async () => {
    membership.role = 'owner'

    const result = await readResource('Accounted://recent-activity')

    expect(result.error).toBeNull()
    expect(result.read).toBe(true)
  })
})
