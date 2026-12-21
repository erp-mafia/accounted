import { describe, expect, it } from 'vitest'
import { connectionPermissionStates, connectionReach, effectiveScopes, groupAlikeConnections, levelsWith, limitAtClient, limitedState, limitedStates, withClientPause, managesByra, readOnlyEverywhere, withinGrant } from '../access-model'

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

describe('what the byrå limits', () => {
  const granted = connectionPermissionStates({ kind: 'manual', scopes: ['reports:read', 'transactions:write', 'payroll:read'] })

  it('only narrows: a limit never gives what the key does not', () => {
    expect(limitedState('self', 'propose')).toBe('propose')
    expect(limitedState('self', 'never')).toBe('no')
    expect(limitedState('no', 'propose')).toBe('no')
    expect(limitedState('propose', 'propose')).toBe('propose')
    expect(limitedState('yes', undefined)).toBe('yes')
    expect(withinGrant('propose', 'self')).toBe(false)
    expect(withinGrant('propose', 'no')).toBe(true)
  })

  it('a pause leaves nothing', () => {
    expect(new Set(Object.values(limitedStates(granted, { paused: true, levels: {} })))).toEqual(new Set(['no']))
    expect(limitedStates(granted, { paused: false, levels: { 'bookkeeping.write': 'propose' } })).toEqual({ ...granted, 'bookkeeping.write': 'propose' })
  })

  it('stores a level only below what the key gives, so a limit lifted is no limit', () => {
    expect(levelsWith({}, 'bookkeeping.write', 'self', 'propose')).toEqual({ 'bookkeeping.write': 'propose' })
    expect(levelsWith({ 'bookkeeping.write': 'never', invoicing: 'never' }, 'bookkeeping.write', 'self', 'self')).toEqual({ invoicing: 'never' })
    expect(levelsWith({}, 'bookkeeping.write', 'propose', 'propose')).toEqual({})
    expect(levelsWith({}, 'payroll.read', 'yes', 'no')).toEqual({ 'payroll.read': 'never' })
  })

  it('a client’s own levels replace the ones for every client, and a pause for every client holds there too', () => {
    const levels = { 'bookkeeping.write': 'propose' as const }
    const exceptions = [{ companyId: 'c1', paused: false, levels: { invoicing: 'never' as const } }]
    expect(limitAtClient({ paused: false, levels, exceptions }, 'c1')).toEqual({ paused: false, levels: { invoicing: 'never' } })
    expect(limitAtClient({ paused: false, levels, exceptions }, 'c2')).toEqual({ paused: false, levels })
    expect(limitAtClient({ paused: true, levels, exceptions }, 'c1').paused).toBe(true)
  })

  it('lifting a client’s pause never gives more than applies at every client', () => {
    const levels = { 'bookkeeping.write': 'propose' as const }
    const onlyPaused = { paused: false, levels, exceptions: [{ companyId: 'c1', paused: true, levels: {} }] }
    expect(withClientPause(onlyPaused, 'c1', false)).toEqual({ paused: false, levels })
    const ownLevels = { paused: false, levels, exceptions: [{ companyId: 'c1', paused: true, levels: { invoicing: 'never' as const } }] }
    expect(withClientPause(ownLevels, 'c1', false)).toEqual({ paused: false, levels: { invoicing: 'never' } })
    expect(withClientPause({ ...onlyPaused, exceptions: [] }, 'c1', true)).toEqual({ paused: true, levels })
  })
})

describe('groupAlikeConnections', () => {
  const connection = (id: string, over: Partial<{ name: string; actorType: string; reach: 'self' | 'propose' | 'read' | 'none'; companyIds: string[]; paused: boolean; test: boolean; personName: string | null }> = {}) => ({
    id,
    name: 'Claude åt Anna',
    actorType: 'mcp_oauth',
    reach: 'propose' as const,
    companyIds: ['c1', 'c2'],
    paused: false,
    test: false,
    personName: 'Anna',
    ...over,
  })
  const nameOf = (c: { name: string }) => c.name

  it('folds the sign-ins that read alike into one entry, in the order the first came', () => {
    const groups = groupAlikeConnections(
      [connection('a'), connection('b', { name: 'Byråportalen åt Anna' }), connection('c', { companyIds: ['c2', 'c1'] }), connection('d')],
      nameOf,
    )
    expect(groups.map((g) => g.map((c) => c.id))).toEqual([['a', 'c', 'd'], ['b']])
  })

  it('keeps apart what the line would say differently: reach, clients, a pause or a test key', () => {
    const groups = groupAlikeConnections(
      [
        connection('a'),
        connection('b', { reach: 'read' }),
        connection('c', { companyIds: ['c1'] }),
        connection('d', { paused: true }),
        connection('e', { test: true }),
        connection('f', { actorType: 'api_key' }),
      ],
      nameOf,
    )
    expect(groups).toHaveLength(6)
  })
})
