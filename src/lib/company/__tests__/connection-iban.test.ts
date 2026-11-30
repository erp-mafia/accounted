import { describe, expect, it } from 'vitest'
import { formatIbanGroups } from '../connection-iban'

const IBAN_A = 'SE3550000000054910000003'

describe('formatIbanGroups', () => {
  it('groups the IBAN in blocks of four', () => {
    expect(formatIbanGroups(IBAN_A)).toBe('SE35 5000 0000 0549 1000 0003')
  })

  it('leaves a trailing partial group intact', () => {
    expect(formatIbanGroups('SE355000')).toBe('SE35 5000')
    expect(formatIbanGroups('SE3550001')).toBe('SE35 5000 1')
  })
})
