import { describe, expect, it } from 'vitest'
import { annualReportFlowRollout, isAnnualReportFlowEnabled } from '../annual-report-flow-switch'

// Letters, so the upper-cased forms really differ and the lowercasing is tested.
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

describe('annualReportFlowRollout', () => {
  it('is nobody when the variable is unset or blank', () => {
    expect(annualReportFlowRollout({})).toEqual([])
    expect(annualReportFlowRollout({ ANNUAL_REPORT_FLOW_COMPANY_IDS: '   ' })).toEqual([])
  })

  it('is everyone for a star', () => {
    expect(annualReportFlowRollout({ ANNUAL_REPORT_FLOW_COMPANY_IDS: ' * ' })).toBe('all')
  })

  it('lists each id once, trimmed and lowercased', () => {
    expect(annualReportFlowRollout({ ANNUAL_REPORT_FLOW_COMPANY_IDS: ` ${A.toUpperCase()}, ${B},,${A} ` })).toEqual([A, B])
  })
})

describe('isAnnualReportFlowEnabled', () => {
  it('is off without a company', () => {
    expect(isAnnualReportFlowEnabled(null, { ANNUAL_REPORT_FLOW_COMPANY_IDS: '*' })).toBe(false)
    expect(isAnnualReportFlowEnabled(undefined, { ANNUAL_REPORT_FLOW_COMPANY_IDS: '*' })).toBe(false)
  })

  it('is off for everyone while the variable is unset', () => {
    expect(isAnnualReportFlowEnabled(A, {})).toBe(false)
  })

  it('is on for a listed company, whatever the case of its id', () => {
    const env = { ANNUAL_REPORT_FLOW_COMPANY_IDS: A }
    expect(isAnnualReportFlowEnabled(A, env)).toBe(true)
    expect(isAnnualReportFlowEnabled(A.toUpperCase(), env)).toBe(true)
    expect(isAnnualReportFlowEnabled(B, env)).toBe(false)
  })

  it('is on for every company with a star', () => {
    expect(isAnnualReportFlowEnabled(B, { ANNUAL_REPORT_FLOW_COMPANY_IDS: '*' })).toBe(true)
  })
})
