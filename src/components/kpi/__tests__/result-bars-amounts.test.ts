import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, it, expect } from 'vitest'
import sv from '@/messages/sv.json'
import { KPIPanes } from '@/components/kpi/KPIStory'
import type { KPIPreferences, KPIReport } from '@/types'

/**
 * The exact amount per month is on the page once: in the month table when the
 * company shows it, otherwise in the list under the bars.
 */
const report = {
  months: [
    { label: '2026-1', income: 100, expenses: 60, net: 40 },
    { label: '2026-2', income: 200, expenses: 75, net: 125 },
  ],
} as unknown as KPIReport

const preferences: KPIPreferences = {
  visibleKpis: [],
  kpiOrder: [],
  accountOverrides: {},
  showMonthlyTable: true,
}

function render(monthsTable: boolean): string {
  return renderToStaticMarkup(
    createElement(
      NextIntlClientProvider,
      { locale: 'sv', messages: sv, timeZone: 'Europe/Stockholm' } as never,
      createElement(KPIPanes, { report, preferences, monthsTable }),
    ),
  )
}

describe('the exact amounts under Resultat per månad', () => {
  it('are listed when no month table follows', () => {
    expect(render(false).match(/<dt/g)).toHaveLength(2)
  })

  it('are left to the month table when it follows', () => {
    const html = render(true)
    expect(html).not.toContain('<dt')
    expect(html).toContain('<svg')
  })
})
