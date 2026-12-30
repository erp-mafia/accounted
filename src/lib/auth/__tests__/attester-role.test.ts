import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ATTESTER_HOME,
  ATTESTER_PAGES,
  ATTESTER_ROUTES,
  attesterRouteAccess,
  isAttesterPagePath,
  isAttesterRole,
} from '../attester-role'
import {
  isAttestRole,
  isBookkeepingWriterRole,
  isExpenseClaimAttestRole,
  roleAllowsApiOperation,
  roleAllowsMcpTool,
  roleAllowsScope,
  roleMayIssueInvoicePaid,
  roleReachesRoute,
  roleReadsMcpResources,
} from '../invoicer-role'
import { ALL_SCOPES } from '../scope-catalog'

const ID = '7f3c2a10-1b2c-4d5e-8f90-123456789abc'
const ROOT = process.cwd()

describe('the attester allowlist', () => {
  // The guard: a route or page joins the role's reach only by editing this
  // test, so every widening is a reviewed line in a diff.
  it('is exactly this list of routes', () => {
    expect(ATTESTER_ROUTES).toEqual({
      'POST /api/supplier-invoices/attest-queue/decisions': 'session',
      'GET /api/supplier-invoices/attest-queue/document/[id]': 'session',
    })
  })

  it('is exactly this list of pages', () => {
    expect(ATTESTER_PAGES).toEqual(['/att-attestera', '/settings/account'])
    expect(ATTESTER_PAGES).toContain(ATTESTER_HOME)
  })

  it('names only routes and pages that exist', () => {
    for (const key of Object.keys(ATTESTER_ROUTES)) {
      const [method, path] = key.split(' ')
      const file = join(ROOT, 'src/app', path, 'route.ts')
      expect(existsSync(file), key).toBe(true)
      expect(readFileSync(file, 'utf8'), key).toMatch(new RegExp(`export const ${method}\\b`))
    }
    for (const page of ATTESTER_PAGES) expect(existsSync(join(ROOT, 'src/app/(dashboard)', page, 'page.tsx')), page).toBe(true)
  })

  it('refuses every other route, the invoice routes and the ones beside its own included', () => {
    expect(attesterRouteAccess('POST', '/api/supplier-invoices/attest-queue/decisions')).toBe('session')
    expect(attesterRouteAccess('GET', `/api/supplier-invoices/attest-queue/document/${ID}`)).toBe('session')
    for (const [method, path] of [
      ['GET', '/api/supplier-invoices/attest-queue/decisions'],
      ['GET', '/api/supplier-invoices/attest-queue/document/not-an-id'],
      ['GET', '/api/supplier-invoices'],
      ['GET', `/api/supplier-invoices/${ID}`],
      ['POST', `/api/supplier-invoices/${ID}/approve`],
      ['POST', `/api/supplier-invoices/${ID}/reject`],
      ['PUT', '/api/supplier-invoices/attest-policy'],
      ['POST', '/api/supplier-invoices/attest-policy/substitutes'],
      ['GET', `/api/documents/${ID}/inline`],
      ['GET', '/api/salary/runs'],
      ['GET', '/api/transactions'],
      ['GET', '/api/bookkeeping/journal-entries'],
      ['POST', `/api/expense-claims/${ID}/attest`],
      ['GET', '/api/invoices'],
      ['GET', '/api/events'],
    ]) expect(attesterRouteAccess(method, path), `${method} ${path}`).toBeNull()
  })

  it('opens only its own pages', () => {
    expect(isAttesterPagePath('/att-attestera')).toBe(true)
    expect(isAttesterPagePath('/settings/account')).toBe(true)
    for (const path of ['', '/', '/salary', '/bookkeeping', '/supplier-invoices', `/supplier-invoices/${ID}`, '/invoices', '/settings', '/settings/members', '/transactions', '/reports']) {
      expect(isAttesterPagePath(path), path).toBe(false)
    }
  })
})

describe('what the attester may do elsewhere', () => {
  it('holds no scope of the API or of an agent, a key with none named included', () => {
    for (const scope of ALL_SCOPES) expect(roleAllowsScope('attester', scope), scope).toBe(false)
    expect(roleAllowsScope('attester', undefined)).toBe(false)
  })

  it('reaches no API operation, MCP tool or resource', () => {
    expect(roleAllowsApiOperation('attester', 'invoices.list')).toBe(false)
    expect(roleAllowsApiOperation('attester', 'supplier-invoices.approve')).toBe(false)
    expect(roleAllowsMcpTool('attester', { name: 'gnubok_approve_supplier_invoice', stages: true })).toBe(false)
    expect(roleAllowsMcpTool('attester', { name: 'gnubok_list_customers', operation: 'customers.list', stages: false })).toBe(false)
    expect(roleReadsMcpResources('attester')).toBe(false)
  })

  it('reaches a route only through its allowlist', () => {
    expect(roleReachesRoute('attester', 'POST /api/supplier-invoices/attest-queue/decisions')).toBe(false)
    expect(roleReachesRoute('attester', 'POST /api/invoices')).toBe(false)
  })

  it('is no writer of the bookkeeping, and issues no paid invoice', () => {
    expect(isBookkeepingWriterRole('attester')).toBe(false)
    expect(roleMayIssueInvoicePaid('attester')).toBe(false)
  })

  it('may be an attester of supplier invoices, never of an utlägg', () => {
    // A viewer too: the attest policy may name one.
    for (const role of ['owner', 'admin', 'member', 'viewer']) {
      expect(isAttestRole(role), role).toBe(true)
      expect(isExpenseClaimAttestRole(role), role).toBe(true)
    }
    expect(isAttestRole('attester')).toBe(true)
    expect(isExpenseClaimAttestRole('attester')).toBe(false)
    for (const role of ['invoicer', null, undefined]) {
      expect(isAttestRole(role), String(role)).toBe(false)
      expect(isExpenseClaimAttestRole(role), String(role)).toBe(false)
    }
  })

  it('is told apart from every other role', () => {
    expect(isAttesterRole('attester')).toBe(true)
    for (const role of ['owner', 'admin', 'member', 'viewer', 'invoicer', '', null, undefined]) expect(isAttesterRole(role), String(role)).toBe(false)
  })
})
