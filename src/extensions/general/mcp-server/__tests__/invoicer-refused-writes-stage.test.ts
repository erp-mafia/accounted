/**
 * The writes an invoicing-role key is refused on v1 (lib/auth/invoicer-role.ts
 * INVOICER_API_OPERATION_ROUTES) only stage over MCP, and approving a staged
 * operation is outside the role, so an invoicer's agent can propose one and
 * only someone who may do it in the app commits it: the finding #4426 made
 * for paid_at_issue, held here for every one of them. That a staging tool
 * commits nothing is staging-behaviour.test.ts's to prove.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

import { TOOL_SCOPE_MAP } from '@/lib/auth/api-keys'
import { INVOICER_API_OPERATION_ROUTES } from '@/lib/auth/invoicer-role'
import { DIRECT_WRITE_SCOPES } from '@/lib/auth/scope-catalog'
import { ALL_OPERATIONS } from '@/lib/operations/registry'
import { mcpCompanyWriteRefusal, type McpCompanyContext } from '../company-routing'
import { isStagingTool, tools } from '../server'

/** The refused writes whose MCP tool is hand-written, not generated from an operation. */
const HAND_WRITTEN_TOOLS: Record<string, string> = {
  'invoices.mark-paid': 'gnubok_mark_invoice_as_paid',
}

describe('the MCP tools of the writes an invoicing-role key is refused on v1', () => {
  it('stage, every one', () => {
    for (const operation of Object.keys(INVOICER_API_OPERATION_ROUTES)) {
      const op = ALL_OPERATIONS.find((candidate) => candidate.id === operation)
      if (op) {
        // A generated tool stages unless it is a direct write (operation-tools.ts).
        expect(op.kind, operation).toBe('write')
        expect(op.mcp?.stage, operation).toBeDefined()
        expect(op.mcp && 'direct' in op.mcp ? op.mcp.direct : undefined, operation).toBeUndefined()
        expect(DIRECT_WRITE_SCOPES, operation).not.toContain(op.scope)
        continue
      }
      const name = HAND_WRITTEN_TOOLS[operation]
      expect(name, operation).toBeDefined()
      const tool = tools.find((candidate) => candidate.name === name)
      expect(tool && isStagingTool(tool), name).toBe(true)
    }
  })

  it('leave the approval outside the role: every tool that approves needs a scope the role is refused', () => {
    const invoicer: McpCompanyContext = {
      companyId: '11111111-1111-4111-8111-111111111111',
      companyName: 'Test AB',
      role: 'invoicer',
      isDefault: false,
      keyAccess: 'write',
    }
    const approving = Object.entries(TOOL_SCOPE_MAP)
      .filter(([, scope]) => scope === 'pending_operations:approve')
      .map(([name]) => name)
    expect(approving).toEqual(expect.arrayContaining(['gnubok_approve_pending_operation', 'gnubok_approve_from_view']))
    for (const name of approving) {
      expect(mcpCompanyWriteRefusal(invoicer, TOOL_SCOPE_MAP[name]), name).toBe('ROLE_SCOPE_LIMITED')
    }
  })
})
