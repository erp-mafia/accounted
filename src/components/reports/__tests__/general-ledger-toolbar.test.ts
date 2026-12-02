/**
 * The huvudbok's account range and its one fact line.
 *
 * Above the first account the page stacked four rows: the period picker, the
 * account range, "Period ... till ... · N konton" and "N rader i perioden.
 * Öppna ett konto för att se dess rader.". The range now sits at toolbar
 * height in the picker row (FocusedReport's REPORT_FILTER_SLOT_ID), and the
 * two lines are one muted fact line at its end.
 *
 * Vitest runs in the node environment: the view renders to static markup,
 * where the picker row does not exist, so this reads the row the view draws
 * without it (the same elements the slot receives).
 */
import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const reportData = vi.hoisted(() => ({ value: null as unknown }))
vi.mock('@/components/reports/ReportExportMenu', () => ({ ReportExportMenu: () => null }))
vi.mock('@/lib/hooks/use-report-data', () => ({ useReportData: () => reportData.value }))

import GeneralLedgerView from '@/components/reports/lazy-views/GeneralLedgerView'
import { TooltipProvider } from '@/components/ui/info-tooltip'

const MESSAGES = { sv, en }
type Locale = keyof typeof MESSAGES

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

const account = (account_number: string, line_count: number) => ({
  account_number,
  account_name: `Konto ${account_number}`,
  opening_balance: 0,
  closing_balance: 0,
  total_debit: 0,
  total_credit: 0,
  line_count,
})

function render(
  locale: Locale,
  accounts: ReturnType<typeof account>[],
  initialAccountFilter: string | null = null,
): string {
  reportData.value = {
    data: { period: { start: '2026-01-01', end: '2026-11-30' }, lines_included: false, accounts },
    loading: false,
    error: null,
    refetch: () => {},
  }
  return renderToStaticMarkup(
    createElement(
      IntlProvider,
      { locale, messages: MESSAGES[locale], timeZone: 'Europe/Stockholm' },
      createElement(TooltipProvider, null, createElement(GeneralLedgerView, { periodId: 'p', initialAccountFilter })),
    ),
  )
}

/** The opening tag of the first element whose attributes contain `needle`. */
function tagWith(html: string, needle: string): string {
  const at = html.indexOf(needle)
  expect(at, needle).toBeGreaterThan(-1)
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1)
}

describe('the huvudbok toolbar', () => {
  it('says the accounts and rows in one muted 12px line, without the period or an instruction', () => {
    const html = render('sv', [account('1930', 3000), account('2440', 50)])
    expect(html).toMatch(/<p class="[^"]*\btext-xs\b[^"]*\btext-muted-foreground\b[^"]*">2 konton · 3\s050 rader<\/p>/u)
    expect(html).not.toContain('Period 2026-01-01')
    expect(html).not.toContain('Öppna ett konto')
  })

  it('counts one account and one row in the singular, in English too', () => {
    expect(render('sv', [account('1930', 1)])).toContain('1 konto · 1 rad<')
    expect(render('en', [account('1930', 3000), account('2440', 50)])).toMatch(/2 accounts · 3,050 lines</)
  })

  it.each(['sv', 'en'] as const)('draws the range at toolbar height with its words from the messages (%s)', (locale) => {
    const html = render(locale, [account('1930', 2)])
    const messages = MESSAGES[locale].general_ledger
    expect(tagWith(html, `placeholder="${messages.account_from}"`)).toContain(`aria-label="${messages.account_from}"`)
    expect(tagWith(html, `placeholder="${messages.account_to}"`)).toContain(`aria-label="${messages.account_to}"`)
    // The toolbar button (32px) beside the 32px fields, not the 28px row button.
    const button = html.slice(html.lastIndexOf('<button', html.indexOf(`>${messages.apply_account_range}<`)))
    expect(button.slice(0, button.indexOf('>'))).toMatch(/\bh-8\b/)
  })

  it('keeps the range and its way out when the range holds no account, with no fact line', () => {
    const html = render('sv', [], '9999')
    expect(html).toContain(`placeholder="${sv.general_ledger.account_from}"`)
    expect(html).toContain('Inga konton i intervallet 9999-9999.')
    expect(html).toContain(sv.general_ledger.clear_account_range)
    expect(html).not.toMatch(/konton · /)
  })
})
