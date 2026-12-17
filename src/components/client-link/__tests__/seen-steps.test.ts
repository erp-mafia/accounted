import { describe, expect, it } from 'vitest'
import { newlyDone, parseSeen } from '../seen-steps'

describe('newlyDone: the steps that land their check', () => {
  it('lands the steps done since they were last seen', () => {
    expect(newlyDone(['bank'], ['bank', 'skatteverket'])).toEqual(['skatteverket'])
    expect(newlyDone([], ['bank'])).toEqual(['bank'])
  })

  it('lands nothing on a first visit, or when nothing changed', () => {
    expect(newlyDone(null, ['bank', 'skatteverket'])).toEqual([])
    expect(newlyDone(['bank'], ['bank'])).toEqual([])
  })
})

describe('parseSeen: the stored list', () => {
  it('reads the steps written, and nothing else', () => {
    expect(parseSeen('["bank","kivra"]')).toEqual(['bank', 'kivra'])
    expect(parseSeen('["bank",3,null]')).toEqual(['bank'])
  })

  it('reads as nothing seen when absent or unreadable', () => {
    expect(parseSeen(null)).toBeNull()
    expect(parseSeen('{oops')).toBeNull()
    expect(parseSeen('{"bank":true}')).toBeNull()
  })
})
