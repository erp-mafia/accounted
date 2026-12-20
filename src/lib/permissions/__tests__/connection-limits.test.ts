import { describe, expect, it } from 'vitest'
import { limitRefusal, limitsAt, parseLimitLevels, type LimitLevels } from '../connection-limits'
import { DOOR_SPECS, OUTSIDE, type DoorClass } from '../doors'

const door = (spec: Omit<DoorClass, 'stageable'>, stageable = false): DoorClass => ({ ...spec, stageable })
const BOOK = door(DOOR_SPECS.BOOK)
const BOOK_STAGES = door(DOOR_SPECS.BOOK, true)

describe('parseLimitLevels', () => {
  it('reads known permissions at known levels', () => {
    expect(parseLimitLevels({ 'bookkeeping.write': 'propose', 'payroll.read': 'never' })).toEqual({ 'bookkeeping.write': 'propose', 'payroll.read': 'never' })
    expect(parseLimitLevels({})).toEqual({})
  })

  it.each([null, undefined, 'x', [], { 'bookkeeping.write': 'self' }, { unknown: 'never' }])('refuses %j, so the caller fails closed', (value) => {
    expect(parseLimitLevels(value)).toBeNull()
  })
})

describe('limitsAt', () => {
  it('reads the company whatever the case of its id, and nothing elsewhere', () => {
    const limits = new Map<string, LimitLevels>([['abc', { invoicing: 'never' }], ['def', {}]])
    expect(limitsAt(limits, 'ABC')).toEqual({ invoicing: 'never' })
    expect(limitsAt(limits, 'def')).toBeNull()
    expect(limitsAt(limits, 'other')).toBeNull()
    expect(limitsAt(null, 'abc')).toBeNull()
  })
})

describe('limitRefusal', () => {
  it('refuses nothing without limits, and nothing at a door whose permission has none', () => {
    expect(limitRefusal(null, BOOK)).toBeNull()
    expect(limitRefusal({ invoicing: 'never' }, BOOK)).toBeNull()
    expect(limitRefusal({ invoicing: 'never' }, BOOK, { action: 'approve' })).toBeNull()
  })

  it('never: refuses the write, its staging and its approval', () => {
    const limits: LimitLevels = { 'bookkeeping.write': 'never' }
    expect(limitRefusal(limits, BOOK)).toBe('CONNECTION_LIMIT_NEVER')
    expect(limitRefusal(limits, BOOK_STAGES, { staged: true })).toBe('CONNECTION_LIMIT_NEVER')
    expect(limitRefusal(limits, BOOK, { action: 'approve' })).toBe('CONNECTION_LIMIT_NEVER')
  })

  it('propose: lets a staged write through, and refuses one that acts at once or approves', () => {
    const limits: LimitLevels = { 'bookkeeping.write': 'propose' }
    expect(limitRefusal(limits, BOOK_STAGES, { staged: true })).toBeNull()
    expect(limitRefusal(limits, BOOK_STAGES)).toBe('CONNECTION_LIMIT_PROPOSE')
    expect(limitRefusal(limits, BOOK)).toBe('CONNECTION_LIMIT_PROPOSE')
    expect(limitRefusal(limits, BOOK_STAGES, { action: 'approve' })).toBe('CONNECTION_LIMIT_PROPOSE')
  })

  it('propose: still reads, and keeps house (uploads, links)', () => {
    expect(limitRefusal({ 'bookkeeping.write': 'propose' }, door(DOOR_SPECS.BOOK_HOUSE))).toBeNull()
    expect(limitRefusal({ 'bookkeeping.write': 'never' }, door(DOOR_SPECS.READ))).toBeNull()
  })

  it('never on reading pay refuses the read and nothing else', () => {
    const limits: LimitLevels = { 'payroll.read': 'never' }
    expect(limitRefusal(limits, door(DOOR_SPECS.PAYROLL_READ))).toBe('CONNECTION_LIMIT_NEVER')
    expect(limitRefusal(limits, door(DOOR_SPECS.READ))).toBeNull()
  })

  it('a door two permissions open stays open while one of them is not limited', () => {
    const read = door(DOOR_SPECS.INVOICING_READ)
    expect(limitRefusal({ invoicing: 'never' }, read)).toBeNull()
    expect(limitRefusal({ invoicing: 'never', 'bookkeeping.read': 'never' }, read)).toBe('CONNECTION_LIMIT_NEVER')
  })

  it('leaves a door outside every permission, and one no agent may hold, to the checks that know it', () => {
    const limits: LimitLevels = { settings: 'never', 'bookkeeping.write': 'never' }
    expect(limitRefusal(limits, OUTSIDE.approval)).toBeNull()
    expect(limitRefusal(limits, null)).toBeNull()
    expect(limitRefusal(limits, door(DOOR_SPECS.SETTINGS))).toBeNull()
  })
})
