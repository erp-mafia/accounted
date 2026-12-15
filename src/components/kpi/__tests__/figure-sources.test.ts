import { describe, it, expect } from 'vitest'
import { figureSource } from '@/components/kpi/KPIStory'
import { KPI_DEFINITIONS } from '@/lib/reports/kpi-definitions'
import { getReport } from '@/lib/reports/catalog'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

describe('figureSource', () => {
  it('links every Nyckeltal figure to a report of its own', () => {
    for (const def of KPI_DEFINITIONS) {
      const source = figureSource(def.id)
      expect(source, def.id).not.toBeNull()
      const slug = source!.href.replace(/^\/reports\//, '')
      const report = getReport(slug)
      expect(report, def.id).toBeDefined()
      // A report page, not a route elsewhere: it opens in the focused-report
      // shell for everyone who can open Rapporter.
      expect(report!.route, def.id).toBeUndefined()
      expect(report!.labelKey).toBe(source!.nameKey)
    }
  })

  it('names each linked report in both languages', () => {
    for (const def of KPI_DEFINITIONS) {
      const { nameKey } = figureSource(def.id)!
      expect((sv.reports as Record<string, unknown>)[nameKey], `sv ${nameKey}`).toBeTruthy()
      expect((en.reports as Record<string, unknown>)[nameKey], `en ${nameKey}`).toBeTruthy()
    }
  })

  it('has no link for an id that is not a figure', () => {
    expect(figureSource('monthlyTable')).toBeNull()
  })
})
