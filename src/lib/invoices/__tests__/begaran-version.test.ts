import { describe, it, expect } from 'vitest'
import { BEGARAN_ANSWERS_FROM, begaranRequiresAnswers } from '../begaran-version'

describe('begaranRequiresAnswers', () => {
  // SFS 2026:1905 and 2026:1906: "Denna lag träder i kraft den 1 januari
  // 2027"; Begaran.xsd V1.1 has effectiveFrom 2027-01-01.
  it('switches on 1 January 2027, the day the two laws and Begaran.xsd V1.1 take effect', () => {
    expect(BEGARAN_ANSWERS_FROM).toBe('2027-01-01')
    expect(begaranRequiresAnswers('2026-12-31')).toBe(false)
    expect(begaranRequiresAnswers('2027-01-01')).toBe(true)
    expect(begaranRequiresAnswers('2027-02-01')).toBe(true)
  })
})
