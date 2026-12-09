import { describe, expect, it } from 'vitest'
import { agmDateIssues, agmDateIssueText, isAgmHeld, parseIsoDate, type AgmDateFacts } from '../agm-date-checks'

const base: Omit<AgmDateFacts, 'agmDate'> = { periodEnd: '2026-12-31', signedAt: ['2027-03-01T09:00:00Z'], today: '2027-05-10' }
const codes = (agmDate: string | null, overrides: Partial<typeof base> = {}) =>
  agmDateIssues({ ...base, ...overrides, agmDate }).map((issue) => issue.code)

describe('agmDateIssues', () => {
  it('says nothing without a date, and nothing about a good one', () => {
    expect(codes(null)).toEqual([])
    expect(codes('')).toEqual([])
    expect(codes('2027-04-20')).toEqual([])
  })

  it('stops a date it cannot read, and checks nothing else', () => {
    expect(codes('2027-02-30')).toEqual(['AR-AGM-DATE-INVALID'])
    expect(codes('20 april')).toEqual(['AR-AGM-DATE-INVALID'])
  })

  it('stops a stämma on or before the year end, after today, or before the last signature', () => {
    expect(codes('2026-12-31', { signedAt: [] })).toEqual(['AR-AGM-BEFORE-PERIOD-END'])
    expect(codes('2027-05-11')).toEqual(['AR-AGM-IN-FUTURE'])
    expect(codes('2027-02-28')).toEqual(['AR-AGM-BEFORE-SIGNATURES'])
    expect(codes('2027-03-01')).toEqual([])
  })

  it("reads a signature's day in Sweden, not its first ten UTC characters", () => {
    // 23:30 UTC on 1 March is 2 March in Stockholm: a stämma on 1 March came first.
    expect(codes('2027-03-01', { signedAt: ['2027-03-01T23:30:00Z'] })).toEqual(['AR-AGM-BEFORE-SIGNATURES'])
    expect(codes('2027-03-02', { signedAt: ['2027-03-01T23:30:00Z', null] })).toEqual([])
  })

  it('flags a stämma held after the six months as a warning with what to do, not a stop', () => {
    const issues = agmDateIssues({ ...base, today: '2027-08-01', agmDate: '2027-07-01' })
    expect(issues).toEqual([
      {
        code: 'AR-AGM-DEADLINE-PASSED',
        severity: 'warning',
        message: 'Årsstämman hölls senare än sex månader efter räkenskapsårets slut.',
        remediation: 'Dokumentera förseningen. En sen årsredovisning ska ändå lämnas in så snart som möjligt.',
      },
    ])
    expect(codes('2027-06-30', { today: '2027-08-01' })).toEqual([])
  })

  it('lists every issue that holds, in the order the completeness check does', () => {
    expect(codes('2027-09-01', { signedAt: ['2027-09-02T08:00:00Z'], today: '2027-08-01' })).toEqual([
      'AR-AGM-IN-FUTURE',
      'AR-AGM-BEFORE-SIGNATURES',
      'AR-AGM-DEADLINE-PASSED',
    ])
  })
})

describe('agmDateIssueText', () => {
  it('shows the message, then what to do when there is something', () => {
    expect(agmDateIssueText({ message: 'Fel.' })).toBe('Fel.')
    expect(agmDateIssueText({ message: 'Sent.', remediation: 'Dokumentera.' })).toBe('Sent. Dokumentera.')
  })
})

describe('parseIsoDate', () => {
  it('reads the day of a date or a timestamp and refuses an impossible one', () => {
    expect(parseIsoDate('2027-03-01')?.toISOString()).toBe('2027-03-01T00:00:00.000Z')
    expect(parseIsoDate('2027-03-01T23:30:00Z')?.toISOString()).toBe('2027-03-01T00:00:00.000Z')
    expect(parseIsoDate('2027-02-29')).toBeNull()
    expect(parseIsoDate(null)).toBeNull()
  })
})

describe('isAgmHeld', () => {
  const decided = (agm_date: string | null) => ({
    agm_date,
    agm_disposition_outcome: 'proposal_approved',
    agm_disposition_decision: null,
  })

  it('holds a recorded stämma whose date passes its checks, a late one included', () => {
    expect(isAgmHeld(decided('2027-04-20'), base)).toBe(true)
    // Held after the six months ÅRL gives it: a warning, still held.
    expect(isAgmHeld(decided('2027-07-15'), { ...base, today: '2027-08-01' })).toBe(true)
  })

  it('does not hold a saved date the filing would refuse: one in the future, or before the last signature', () => {
    expect(isAgmHeld(decided('2027-05-11'), base)).toBe(false)
    expect(isAgmHeld(decided('2027-02-28'), base)).toBe(false)
  })

  it('does not hold a stämma whose date or decision is not saved', () => {
    expect(isAgmHeld(decided(null), base)).toBe(false)
    expect(isAgmHeld({ ...decided('2027-04-20'), agm_disposition_outcome: null }, base)).toBe(false)
    expect(isAgmHeld({ ...decided('2027-04-20'), agm_disposition_outcome: 'alternative_decision' }, base)).toBe(false)
  })
})
