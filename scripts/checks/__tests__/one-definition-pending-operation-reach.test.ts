/**
 * The pending-operation reach guard catches a call site that narrows a
 * cross-company read of pending operations by the role itself, and leaves a
 * call to the home, the role gate of a single company and a comment.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/pending-operation-reach.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('pending-operation-reach', () => {
  it.each([
    "const reach = await listAccessibleCompanies(supabase, userId, restriction, { roleScope: 'pending_operations:read' })",
    "    roleScope: 'pending_operations:approve',",
    "const inReach = memberships.filter((m) => roleAllowsScope(m.role, 'pending_operations:read'))",
    'if (!roleAllowsScope(membership.role, "pending_operations:approve")) continue',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const accessible = await listPendingOperationCompanies(supabase, userId, effectiveCompanyRestriction(actor))',
    "assertMcpCompanyWriteAccess(context, 'pending_operations:approve')",
    'if (!roleAllowsScope(context.role, scope)) return ROLE_SCOPE_LIMITED',
    "// listPendingOperationCompanies asks roleAllowsScope(role, 'pending_operations:read')",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
