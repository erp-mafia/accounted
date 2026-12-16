import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { yearEndLinkHref } from '../year-end-link'

const FY = '11111111-1111-4111-8111-111111111111'

describe('yearEndLinkHref', () => {
  it('names the year on a year-end page, which is linked to per year', () => {
    expect(yearEndLinkHref('/bookkeeping/year-end/periodisering', FY)).toBe(
      `/bookkeeping/year-end/periodisering?period=${FY}`,
    )
    expect(yearEndLinkHref('/bookkeeping/year-end?step=accruals', FY)).toBe(
      `/bookkeeping/year-end?step=accruals&period=${FY}`,
    )
  })

  it('keeps a year the address already names, and its anchor', () => {
    const href = '/bookkeeping/year-end?period=other#k3'
    expect(yearEndLinkHref(href, FY)).toBe(href)
  })

  it('leaves the pages that show the app-wide year alone', () => {
    for (const href of ['/transactions', '/bookkeeping?status=draft', '/reconciliation?account=skattekonto', '/reports/trial-balance']) {
      expect(yearEndLinkHref(href, FY)).toBe(href)
    }
  })
})

// The lists these links open show the app-wide year. A plain link showed the
// new year's rows for a blocker about last year's.
describe("the Kontroll step's links", () => {
  const read = (file: string) =>
    readFileSync(join(process.cwd(), 'src/components/bookkeeping/year-end', file), 'utf8')

  it.each(['PreflightStep.tsx', 'BokslutChecklist.tsx'])('%s opens every page on the year being closed', (file) => {
    const source = read(file)
    expect(source).not.toMatch(/<Link\b/)
    const links = source.match(/<FiscalYearLink\b[^>]*>/g) ?? []
    expect(links.length).toBeGreaterThan(0)
    for (const link of links) expect(link).toContain('periodId=')
  })
})
