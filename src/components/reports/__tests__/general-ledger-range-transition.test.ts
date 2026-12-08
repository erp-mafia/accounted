/**
 * Which account range the huvudbok applies when what it shows changes.
 *
 * A date window that resolved after mount re-applied a drill-down's account
 * over a range the user had cleared (and saved as empty), and a window change
 * applied whatever was typed in the range fields without saving it, so a
 * return to the ledger restored a different range than the one shown.
 */
import { describe, expect, it } from 'vitest'
import { ledgerRangeTransition } from '@/components/reports/lazy-views/GeneralLedgerView'

const cleared = { from: '', to: '' }

describe('the huvudbok account range on a transition', () => {
  it('applies a new drill-down account', () => {
    expect(ledgerRangeTransition({ drillDown: '1930', newDrillDown: true, savedRange: cleared, rangeArrived: false }))
      .toEqual({ from: '1930', to: '1930' })
  })

  it('keeps a cleared range when only the window changes under a drill-down', () => {
    // The saved clear arrived first; the window resolving after it is no new drill-down.
    expect(ledgerRangeTransition({ drillDown: '1930', newDrillDown: false, savedRange: cleared, rangeArrived: false })).toBeNull()
  })

  it('applies the saved range when it arrives under the same drill-down', () => {
    expect(ledgerRangeTransition({ drillDown: '1930', newDrillDown: false, savedRange: cleared, rangeArrived: true }))
      .toEqual(cleared)
  })

  it('keeps the applied range, not the typed fields, on a window change', () => {
    expect(ledgerRangeTransition({ drillDown: '', newDrillDown: false, savedRange: { from: '3000', to: '3999' }, rangeArrived: false })).toBeNull()
  })

  it('applies a newly read saved range when the drill-down is left', () => {
    expect(ledgerRangeTransition({ drillDown: '', newDrillDown: true, savedRange: { from: '4000', to: '4999' }, rangeArrived: true }))
      .toEqual({ from: '4000', to: '4999' })
  })
})
