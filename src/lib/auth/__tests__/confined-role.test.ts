import { describe, expect, it } from 'vitest'
import { ATTESTER_HOME, ATTESTER_PAGES } from '../attester-role'
import { UNCONFINED_ROLES, confinedPageRedirect, confinementOf, isConfinedRole, roleOpensPage } from '../confined-role'
import { INVOICER_HOME, INVOICER_PAGES } from '../invoicer-role'
import { roleMayWrite } from '../role-may-write'
import { GRANTABLE_COMPANY_ROLES } from '@/lib/company/member-roles'

const ID = '7f3c2a10-1b2c-4d5e-8f90-123456789abc'
const UNCONFINED = [...UNCONFINED_ROLES, '', null, undefined]

describe('the confined roles', () => {
  it('are the invoicer and the attester, each with a refusal of its own', () => {
    expect(isConfinedRole('invoicer')).toBe(true)
    expect(isConfinedRole('attester')).toBe(true)
    for (const role of UNCONFINED) expect(isConfinedRole(role), String(role)).toBe(false)
    // Every role but the owner's is granted under Användare (member-roles.ts).
    expect([...UNCONFINED_ROLES].sort()).toEqual(['owner', ...GRANTABLE_COMPANY_ROLES].filter((role) => !isConfinedRole(role)).sort())
    expect(confinementOf('invoicer')?.refusal.code).toBe('INVOICER_ROUTE_NOT_ALLOWED')
    expect(confinementOf('attester')?.refusal.code).toBe('ATTESTER_ROUTE_NOT_ALLOWED')
  })

  it('never reach each other’s routes or pages', () => {
    expect(confinementOf('attester')?.routeAccess('GET', '/api/invoices')).toBeNull()
    expect(confinementOf('invoicer')?.routeAccess('POST', '/api/supplier-invoices/attest-queue/decisions')).toBeNull()
    expect(roleOpensPage('attester', '/invoices')).toBe(false)
    expect(roleOpensPage('invoicer', '/att-attestera')).toBe(false)
  })
})

describe('confinedPageRedirect', () => {
  it('sends an invoicer from any other page to the invoices', () => {
    // A lost pathname sends the role home, never further in.
    for (const path of ['/', '/inkorg', '/settings/anpassa', '/invoices/autogiro', '/att-attestera', '']) {
      expect(confinedPageRedirect('invoicer', path), path).toBe(INVOICER_HOME)
    }
  })

  it('sends an attester from any other page to the invoices that wait', () => {
    for (const path of ['/', '/inkorg', '/salary', '/bookkeeping', '/supplier-invoices', `/supplier-invoices/${ID}`, '/invoices', '/settings/members', '']) {
      expect(confinedPageRedirect('attester', path), path).toBe(ATTESTER_HOME)
    }
  })

  it('lets each stay on its own pages, so the redirect cannot loop', () => {
    for (const path of INVOICER_PAGES) expect(confinedPageRedirect('invoicer', path.replace('[id]', ID)), path).toBeNull()
    for (const path of ATTESTER_PAGES) expect(confinedPageRedirect('attester', path), path).toBeNull()
  })

  it('never moves any other role', () => {
    for (const role of UNCONFINED) {
      expect(confinedPageRedirect(role, '/')).toBeNull()
      expect(confinedPageRedirect(role, '/salary')).toBeNull()
      expect(roleOpensPage(role, '/salary')).toBe(true)
    }
  })
})

describe('roleMayWrite', () => {
  it('leaves out the viewer, the attester and a person without a role', () => {
    for (const role of ['owner', 'admin', 'member', 'invoicer']) expect(roleMayWrite(role), role).toBe(true)
    for (const role of ['viewer', 'attester', null, undefined]) expect(roleMayWrite(role), String(role)).toBe(false)
  })
})
