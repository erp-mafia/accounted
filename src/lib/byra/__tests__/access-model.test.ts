import { describe, expect, it } from 'vitest'
import { connectionPermissionStates, connectionReach, effectiveScopes, managesByra, readOnlyEverywhere } from '../access-model'

describe('connectionPermissionStates', () => {
  it('reads an AI sign-in that stages bookings as Föreslår, and its reads as Ja', () => {
    const states = connectionPermissionStates({ kind: 'oauth', scopes: ['reports:read', 'transactions:read', 'transactions:write'] })
    expect(states['bookkeeping.read']).toBe('yes')
    expect(states['bookkeeping.write']).toBe('propose')
    expect(states['payments.prepare']).toBe('no')
    expect(states['payroll.read']).toBe('no')
  })

  it('reads a sign-in that may approve what it stages as Gör själv', () => {
    const states = connectionPermissionStates({ kind: 'oauth', scopes: ['transactions:write', 'pending_operations:approve'] })
    expect(states['bookkeeping.write']).toBe('self')
  })

  it('reads a key a person made as Gör själv for its writes', () => {
    const states = connectionPermissionStates({ kind: 'manual', scopes: ['payroll:read', 'payroll:write'] })
    expect(states['payroll.read']).toBe('yes')
    expect(states['payroll.write']).toBe('self')
  })

  it('never lets a read scope alone propose anything', () => {
    const states = connectionPermissionStates({ kind: 'manual', scopes: ['invoices:read', 'reports:read'] })
    expect(states.invoicing).toBe('no')
    expect(states['bookkeeping.read']).toBe('yes')
  })

  it('gives nothing from write scopes where the key is read-only', () => {
    const states = connectionPermissionStates({ kind: 'manual', scopes: ['transactions:read', 'transactions:write'], companyAccess: 'read' })
    expect(states['bookkeeping.write']).toBe('no')
    expect(states['bookkeeping.read']).toBe('yes')
  })

  it('reads a key without recorded scopes as the read-only default', () => {
    expect(effectiveScopes(null)).toContain('reports:read')
    const states = connectionPermissionStates({ kind: 'manual', scopes: null })
    expect(connectionReach(states)).toBe('read')
  })
})

describe('connectionReach', () => {
  it('is the most the connection may do anywhere', () => {
    expect(connectionReach(connectionPermissionStates({ kind: 'manual', scopes: ['transactions:write'] }))).toBe('self')
    expect(connectionReach(connectionPermissionStates({ kind: 'oauth', scopes: ['transactions:write'] }))).toBe('propose')
    expect(connectionReach(connectionPermissionStates({ kind: 'oauth', scopes: ['reports:read'] }))).toBe('read')
    expect(connectionReach(connectionPermissionStates({ kind: 'oauth', scopes: [] }))).toBe('none')
  })
})

describe('readOnlyEverywhere', () => {
  it('is true only when every client reached is on the list as read', () => {
    const access = new Map<string, 'read' | 'write'>([
      ['a', 'read'],
      ['b', 'write'],
    ])
    expect(readOnlyEverywhere(['a'], access)).toBe(true)
    expect(readOnlyEverywhere(['A'], access)).toBe(true)
    expect(readOnlyEverywhere(['a', 'b'], access)).toBe(false)
    expect(readOnlyEverywhere(['a'], null)).toBe(false)
    expect(readOnlyEverywhere([], access)).toBe(false)
  })
})

describe('managesByra', () => {
  it('is the owners and admins', () => {
    expect(managesByra('owner')).toBe(true)
    expect(managesByra('admin')).toBe(true)
    expect(managesByra('member')).toBe(false)
  })
})
