/**
 * What the result of an SIE import says of an opening balance that was not
 * booked: a year after the first opens on last year's closing balance, and a
 * year with nothing before it on zero until its own is booked.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { makeNotice } from '@/lib/import/notices'
import type { ImportResult } from '@/lib/import/types'
import ImportResultStep from '../ImportResultStep'

// A closed popover is not in the HTML: inline here, so what the "?" says is read with the rest.
vi.mock('@/components/ui/help-popover', () => ({
  HelpPopover: ({ children }: { children: ReactNode }) => createElement('div', null, children),
}))
vi.mock('@/contexts/CompanyContext', () => {
  const useCompany = () => ({ company: { id: 'company-1' }, isSandbox: false })
  return { useCompany, useCompanyOptional: useCompany }
})

const t = createTranslator({ locale: 'sv', messages: sv })
const result = (code: string, openingBalanceSkipped: NonNullable<ImportResult['details']>['openingBalanceSkipped']): ImportResult => ({
  success: true, importId: 'import-1', fiscalPeriodId: 'period-1', openingBalanceEntryId: null, journalEntriesCreated: 3, journalEntryIds: [],
  errors: [], warnings: [], notices: [makeNotice(code, 'action', { count: 1, amount: '1 000 kr' })],
  details: { retriedBatches: 0, failedBatches: 0, fiscalYear: { start: '2026-01-01', end: '2026-12-31' }, openingBalanceSkipped,
    openingBalanceDifferences: [{ account: '1930', file: 1000, books: 0, difference: -1000 }] },
})
const page = (shown: ImportResult) => renderInLocale(createElement(ImportResultStep, { result: shown, onNewImport: () => {} }), 'sv')
const wizard = t('import.preview_step.manual_opening_balances')

describe('the result of an import that booked no opening balance', () => {
  it('leads a year with nothing before it to booking one, and does not call it carried forward', () => {
    const html = page(result('sie_ib_opens_on_zero', 'nothing_before'))
    const said = visibleText(html).join('\n')
    expect(said).toContain(t('import_notices.sie_ib_opens_on_zero', { count: 1 }))
    // On the file's year: the guide picks another one by itself when a later year is open too.
    expect(html).toMatch(new RegExp(`href="/import\\?mode=csv_data&amp;entity=opening_balance&amp;year=2026-01-01"[^>]*>${wizard}`))
    expect(said).toContain(t('import.sie_result.opening_balances_none'))
    expect(said).not.toContain(t('import.sie_result.opening_balances_derived'))
    expect(said).not.toContain('föregående års')
    // The accounts, once, and the sentence once.
    expect(said.split('1930')).toHaveLength(2)
    expect(said.split(t('import_notices.sie_ib_opens_on_zero', { count: 1 }))).toHaveLength(2)
  })

  it('names the verifikat a first opening balance is typed in already, and sends nobody to book another', () => {
    const why = { count: 1, voucher: 'A7', date: '2026-01-01' }
    const html = page({ ...result('sie_ib_already_typed', 'nothing_before'), notices: [makeNotice('sie_ib_already_typed', 'action', why)] })
    const said = visibleText(html).join('\n')
    expect(said.split(t('import_notices.sie_ib_already_typed', why))).toHaveLength(2)
    expect(said).toContain('Verifikat A7 den 2026-01-01')
    expect(said).not.toContain(wizard)
    expect(html).not.toContain('mode=csv_data')
    expect(said).not.toContain('föregående års')
  })

  it('tells any other year what it opens on, and sends nobody to book another', () => {
    const html = page(result('sie_ib_differs_from_file', 'prior_activity'))
    const said = visibleText(html).join('\n')
    expect(said).toContain(t('import.ib_differs_result_body', { count: 1 }))
    expect(said).toContain(t('import.sie_result.opening_balances_derived_hint'))
    expect(html).not.toContain('mode=csv_data')
  })

  it('says that a year had its own opening balance already, and not that it was worked out', () => {
    const differing = result('sie_ib_differs_from_file', 'own_opening_balance')
    const html = page(differing)
    const said = visibleText(html).join('\n')
    expect(said).toContain(t('import.sie_result.opening_balances_own'))
    expect(said).toContain(t('import_notices.sie_ib_exists_skipped'))
    // What differs is then the booked one's to correct.
    expect(said).toContain(t('import.ib_differs_result_title'))
    expect(said).toContain(t('import.ib_continuity_booked_advice'))
    expect(said).not.toContain(t('import.sie_result.opening_balances_derived'))
    expect(said).not.toContain('föregående års')
    expect(html).not.toContain('mode=csv_data')
    // The same when it is what the file has: booked in the guide first, as the preview advises.
    const agreeing = visibleText(page({ ...differing, notices: [], details: { ...differing.details!, openingBalanceDifferences: undefined } })).join('\n')
    expect(agreeing).toContain(t('import.sie_result.opening_balances_own'))
    expect(agreeing).not.toContain(t('import.ib_continuity_booked_advice'))
    // It closes on the file's last year: then the file is the side that is off, whoever booked it.
    const fileOff = visibleText(page(result('sie_ib_file_differs_from_previous_year', 'own_opening_balance'))).join('\n')
    expect(fileOff).toContain(t('import.ib_file_off_result_body', { count: 1 }))
    expect(fileOff).not.toContain(t('import.ib_continuity_booked_advice'))
  })
})
