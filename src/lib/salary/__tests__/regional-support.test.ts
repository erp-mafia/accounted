import { describe, it, expect } from 'vitest'
import {
  computeRegionalSupport,
  regionalSupportEnabled,
  regionalSupportForRun,
  regionalSupportSnapshot,
  supportAreaChanges,
  worksInSupportArea,
  REGIONAL_SUPPORT_MAX_PER_PERIOD,
  type RegionalSupportRunRow,
} from '../regional-support'
import { declaredAvgifterForRun } from '../declared-avgifter'

// Regionalt stöd (PH 208): lag (2001:1170) 2 §, Skatteverket kontroller
// S_106/S_108/S_109 and B_002. 10 % of the underlag, at most 7 100 kr per
// redovisningsperiod; only rows above the ålderspensionsavgift form underlag.

const row = (over: Partial<Parameters<typeof computeRegionalSupport>[0][number]> = {}) => ({
  basis: 30000,
  rate: 0.3142,
  category: 'standard' as string | null,
  overrideAmount: null as number | null,
  ...over,
})

describe('computeRegionalSupport', () => {
  it('deducts 10 % of the underlag, öretal dropped', () => {
    expect(computeRegionalSupport([row({ basis: 30000 }), row({ basis: 12345.67 })])).toEqual({
      underlag: 42345,
      deduction: 4234,
    })
  })

  it('caps the avdrag at 7 100 kr per period but declares the whole underlag', () => {
    const support = computeRegionalSupport([row({ basis: 50000 }), row({ basis: 40000 })])
    expect(support).toEqual({ underlag: 90000, deduction: REGIONAL_SUPPORT_MAX_PER_PERIOD })
    expect(REGIONAL_SUPPORT_MAX_PER_PERIOD).toBe(7100)
  })

  it('counts youth-rate rows (B_002 allows full-rate plus youth underlag)', () => {
    expect(computeRegionalSupport([row({ basis: 20000, rate: 0.2081, category: 'youth' })])).toEqual({
      underlag: 20000,
      deduction: 2000,
    })
  })

  it('leaves out rows where only ålderspensionsavgift is paid (67+ at the start of the year)', () => {
    const support = computeRegionalSupport([
      row({ basis: 30000 }),
      row({ basis: 25000, rate: 0.1021, category: 'reduced_65plus' }),
      // Legacy row without a category: resolved by rate, like the AGI does.
      row({ basis: 25000, rate: 0.1021, category: null }),
    ])
    expect(support).toEqual({ underlag: 30000, deduction: 3000 })
  })

  it('leaves out rows with no avgift and rows with a manual avgift', () => {
    expect(
      computeRegionalSupport([
        row({ basis: 30000, rate: 0, category: 'exempt' }),
        row({ basis: 0 }),
        row({ basis: 30000, overrideAmount: 6426 }),
        row({ basis: -5000 }),
      ]),
    ).toBeNull()
  })

  it('is null when nothing qualifies, so HU carries neither field (S_106/S_108)', () => {
    expect(computeRegionalSupport([])).toBeNull()
    // 9 kr underlag gives a 0 kr avdrag: nothing to declare.
    expect(computeRegionalSupport([row({ basis: 9 })])).toBeNull()
  })
})

describe('regionalSupportForRun', () => {
  const runRow = (over: Partial<RegionalSupportRunRow> = {}): RegionalSupportRunRow => ({
    employee_id: 'a',
    avgifter_basis: 30000,
    avgifter_rate: 0.3142,
    avgifter_category: 'standard',
    ...over,
  })
  const on = { avgifterTotal: 0.3142, salary_regional_support: true }

  it('is off unless the run snapshot says so', () => {
    expect(regionalSupportEnabled(null)).toBe(false)
    expect(regionalSupportEnabled({ avgifterTotal: 0.3142 })).toBe(false)
    expect(regionalSupportEnabled({ salary_regional_support: 'true' })).toBe(false)
    expect(regionalSupportForRun([runRow()], { avgifterTotal: 0.3142 })).toBeNull()
    expect(regionalSupportForRun([runRow()], on)).toEqual({ underlag: 30000, deduction: 3000 })
  })

  it('reads the rows FK487 reads: no borttag tombstones, no F-skatt payees', () => {
    const rows = [
      runRow(),
      runRow({ removed_from_agi: true }),
      runRow({ avgifter_basis: 0, avgifter_rate: 0, avgifter_category: 'exempt' }),
    ]
    expect(regionalSupportForRun(rows, on)).toEqual({ underlag: 30000, deduction: 3000 })
    // The declared underlag of the same rows is the same 30 000.
    expect(declaredAvgifterForRun(rows, on).totalUnderlag).toBe(30000)
  })
})

describe('regionalt stöd per employee', () => {
  // 5 § second paragraph: only pay for work at the driftställe in the stödområde.
  const row = (employee_id: string | null, avgifter_basis: number): RegionalSupportRunRow => ({
    employee_id,
    avgifter_basis,
    avgifter_rate: 0.3142,
    avgifter_category: 'standard',
  })
  const run = (employeeIds: string[]) => ({ avgifterTotal: 0.3142, ...regionalSupportSnapshot(true, employeeIds) })

  it('counts only the employees the run names, while FK487 still reads every row', () => {
    const rows = [row('inside', 30000), row('outside', 40000)]
    expect(regionalSupportForRun(rows, run(['inside']))).toEqual({ underlag: 30000, deduction: 3000 })
    expect(declaredAvgifterForRun(rows, run(['inside'])).totalUnderlag).toBe(70000)
  })

  it('caps the avdrag on the named employees alone', () => {
    const rows = [row('a', 50000), row('b', 40000), row('outside', 60000)]
    expect(regionalSupportForRun(rows, run(['a', 'b']))).toEqual({ underlag: 90000, deduction: 7100 })
  })

  it('declares nothing when the run names nobody', () => {
    expect(regionalSupportForRun([row('a', 30000)], run([]))).toBeNull()
  })

  it('counts every employee in a run calculated before the list existed', () => {
    const legacy = { avgifterTotal: 0.3142, salary_regional_support: true }
    expect(regionalSupportForRun([row('a', 30000), row('b', 20000)], legacy)).toEqual({ underlag: 50000, deduction: 5000 })
  })

  it('never counts a row that cannot say whose it is, nor anyone when the list is unreadable', () => {
    expect(regionalSupportForRun([row(null, 30000)], run(['a']))).toBeNull()
    expect(
      regionalSupportForRun([row('a', 30000)], {
        salary_regional_support: true,
        salary_regional_support_employee_ids: null,
      }),
    ).toBeNull()
  })

  it('leaves the snapshot alone when the company has it off', () => {
    expect(regionalSupportSnapshot(false, ['a'])).toEqual({})
  })

  it('names the employees a correction counts differently from the run it corrects', () => {
    const rows = [{ employee_id: 'a' }, { employee_id: 'b' }]
    const changes = (corrected: Record<string, unknown> | null, correction: Record<string, unknown>) =>
      supportAreaChanges({ calculation_params: corrected, rows }, correction)
    expect(changes(run(['a', 'b']), run(['b']))).toEqual(['a'])
    expect(changes(run(['a']), run(['a', 'b']))).toEqual(['b'])
    expect(changes(run(['a']), run(['a']))).toEqual([])
    // Somebody added in the correction was not in the corrected run.
    expect(changes(run(['a']), run(['a', 'new']))).toEqual([])
    // Calculated before the list existed: everybody counted.
    expect(changes({ salary_regional_support: true }, run(['a']))).toEqual(['b'])
    // The company's setting switched on, or off, in between.
    expect(changes({}, run(['a']))).toEqual(['a'])
    expect(changes(run(['a']), {})).toEqual(['a'])
    expect(changes(null, {})).toEqual([])
  })

  it('reads the tick: yes, no, and a row from before the column', () => {
    expect(worksInSupportArea({ regional_support: true })).toBe(true)
    expect(worksInSupportArea({ regional_support: false })).toBe(false)
    expect(worksInSupportArea({ regional_support: null })).toBe(false)
    expect(worksInSupportArea({})).toBe(true)
  })
})
