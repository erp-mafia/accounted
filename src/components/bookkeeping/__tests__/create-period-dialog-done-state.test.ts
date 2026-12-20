/**
 * Creating a räkenskapsår while an earlier one is open answers with an
 * advisory, and the dialog holds on "created" so it is read. Creating also
 * refreshes the list of years, which moves the dialog's suggestion on to the
 * year after. The form reset that follows a new suggestion must wait until the
 * answer is closed: without that the dialog offered 2028 right after 2027 was
 * created, as if nothing had happened.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { computeSuggestedPeriod } from '@/lib/bookkeeping/suggest-fiscal-period'
import type { FiscalPeriod } from '@/types'

const DIALOG = readFileSync(join(__dirname, '..', 'CreatePeriodDialog.tsx'), 'utf8')

const year = (y: number) =>
  ({ id: `fy-${y}`, name: `Räkenskapsår ${y}`, period_start: `${y}-01-01`, period_end: `${y}-12-31` }) as FiscalPeriod

describe('CreatePeriodDialog after a year is created', () => {
  it('gets a new suggestion as soon as the year is in the list', () => {
    expect(computeSuggestedPeriod('2027-01-20', [year(2026)]).period_start).toBe('2027-01-01')
    expect(computeSuggestedPeriod('2027-01-20', [year(2027), year(2026)]).period_start).toBe('2028-01-01')
  })

  it('does not reset the form while it shows what was created', () => {
    const resets = DIALOG.match(/if \([^{]*suggested\.name !== lastSuggested\.name[^{]*\{/g)
    expect(resets).toHaveLength(1)
    expect(resets![0]).toMatch(/^if \(\s*!created &&\s*\(/)
  })
})
