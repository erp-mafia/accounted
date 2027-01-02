/**
 * The review step of an SIE file with rows dated in another month than their
 * verifikat: when it offers to book them there, what it says happens to them
 * either way, and what the answer sends. The file does not say what such a
 * date means, so nothing is sent unless the importer has switched it on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { control, drawn, type Page } from '@/tests/drawn'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { renderHook } from '@/tests/render-hook'

vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ company: { id: 'company-1' } }) }))
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/lib/hooks/use-unsaved-changes', () => ({ useUnsavedChanges: () => {} }))
vi.mock('@/lib/reference-data/hooks', () => ({ useCompanySettings: () => ({ settings: null }) }))
vi.mock('@/lib/supabase/client', () => {
  const none = Promise.resolve({ data: [], error: null })
  const query: object = new Proxy({}, { get: (_, key) => (key === 'then' ? none.then.bind(none) : () => query) })
  return { createClient: () => ({ from: () => query }) }
})
// The page is read as elements, where a key stands for its text; the texts themselves are rendered below.
vi.mock('next-intl', async (importOriginal) => {
  const real = await importOriginal<typeof import('next-intl')>()
  const byKey = Object.assign((key: string) => key, { rich: (key: string) => key })
  return { ...real, useTranslations: (namespace: string) => (reading.keys ? byKey : real.useTranslations(namespace)), useLocale: () => 'sv' }
})
const reading = vi.hoisted(() => ({ keys: true }))

import type { ImportPreview, SIEVoucherMonths } from '@/lib/import/types'
import ImportReviewStep from '../ImportReviewStep'
import { RowMonthsChoice } from '../RowMonthsChoice'

const months = (counts: Partial<SIEVoucherMonths> = {}): SIEVoucherMonths => ({
  vouchers: 5, movable: 4, split: 3, added: 4, kept: 1, outside: 0, keptVouchers: ['K1'],
  examples: [{ voucher: 'T1', date: '2026-05-31', rowDates: ['2026-06-01', '2026-06-30'] }], ...counts,
})
const preview = (voucherMonths?: SIEVoucherMonths): ImportPreview => ({
  companyName: 'Exempel AB', orgNumber: null, fiscalYearStart: '2026-01-01', fiscalYearEnd: '2026-12-31',
  accountCount: 40, voucherCount: 12, transactionLineCount: 40, openingBalanceTotal: 0,
  trialBalance: { totalDebit: 0, totalCredit: 0, isBalanced: true }, mappingStatus: { total: 40, mapped: 40, unmapped: 0, lowConfidence: 0 },
  excludedSystemAccounts: [], issues: [], voucherMonths,
})

const execute = vi.fn()
let pages: Page[] = []
async function review(voucherMonths?: SIEVoucherMonths, props: Partial<ComponentProps<typeof ImportReviewStep>> = {}) {
  const page = await renderHook(ImportReviewStep, { preview: preview(voucherMonths), mappings: [], onExecute: execute, onBack: () => {}, isLoading: false,
    differencesSeen: false, onDifferencesSeen: () => {}, ...props })
  pages.push(page)
  const choice = () => drawn(page.current).find((el) => el.type === RowMonthsChoice)?.props
  return {
    choice,
    choose: (byMonth: boolean) => page.act(() => choice()!.onChange(byMonth)),
    switchVouchers: (on: boolean) => page.act(() => control(page, 'import-transactions', 0, 'onCheckedChange').props.onCheckedChange(on)),
    begin: async () => {
      await page.act(() => control(page, 'start_import').props.onClick())
      return execute.mock.lastCall![0] as Record<string, unknown>
    },
  }
}

beforeEach(() => { execute.mockClear(); reading.keys = true })
afterEach(async () => {
  for (const page of pages) await page.unmount()
  pages = []
})

describe('offering to book the rows in their own month', () => {
  it('is off until switched on, and sends nothing until then', async () => {
    const step = await review(months())
    expect(step.choice()).toMatchObject({ months: months(), byMonth: false })
    expect(await step.begin()).not.toHaveProperty('splitVouchersByMonth')
    await step.choose(true)
    expect(step.choice()!.byMonth).toBe(true)
    expect((await step.begin()).splitVouchersByMonth).toBe(true)
    await step.choose(false)
    expect(await step.begin()).not.toHaveProperty('splitVouchersByMonth')
  })

  it('is about the vouchers: without them it is neither asked nor sent', async () => {
    const step = await review(months())
    await step.choose(true)
    await step.switchVouchers(false)
    expect(step.choice()).toBeUndefined()
    expect(await step.begin()).not.toHaveProperty('splitVouchersByMonth')
  })

  it('is no choice when no row can move: it is said where they go, and nothing is sent', async () => {
    const stay = months({ movable: 0, split: 0, added: 0, kept: 5 })
    const step = await review(stay)
    await step.choose(true)
    expect(await step.begin()).not.toHaveProperty('splitVouchersByMonth')
    expect(drawn(RowMonthsChoice({ months: stay, byMonth: false, onChange: () => {} })).map((el) => el.props.children)).toEqual(['rows_by_month_off'])
  })

  it('is not made for a file without such rows, or for vouchers added to an imported year', async () => {
    expect((await review()).choice()).toBeUndefined()
    expect((await review(months(), { appending: true })).choice()).toBeUndefined()
  })
})

describe('what it says', () => {
  const said = (counts: Partial<SIEVoucherMonths>, byMonth: boolean, locale: 'sv' | 'en') => {
    reading.keys = false
    return visibleText(renderInLocale(createElement(RowMonthsChoice, { months: months(counts), byMonth, onChange: () => {} }), locale)).join(' | ')
  }

  it('is where the rows are booked, off and on', () => {
    expect(said({}, false, 'sv')).toContain('5 verifikat har rader daterade i en annan månad än verifikatet. De bokförs på verifikatets datum.')
    expect(said({}, true, 'sv')).toContain('3 verifikat delas upp i ett per månad. 1 verifikat flyttas i sin helhet till den månad raderna är daterade i. ' +
      '1 verifikat har rader som inte kan flyttas: månadens rader eller hela verifikatet går inte jämnt upp, eller så ligger raderna utanför räkenskapsåret. De raderna bokförs på verifikatets datum.')
    expect(said({}, false, 'en')).toContain("5 vouchers have lines dated in another month than the voucher. They are booked on the voucher's date.")
    expect(said({}, true, 'en')).toContain('3 vouchers are split into one per month. 1 voucher moves as a whole to the month its lines are dated in. 1 voucher has lines that cannot move')
  })

  it('is that a verifikat which is in the year only by its rows stops the import, until they are booked there', () => {
    expect(said({ outside: 1 }, false, 'sv')).toContain('1 verifikat är daterat utanför räkenskapsåret, men raderna är daterade i det. ' +
      'Filen kan bara importeras om raderna bokförs i den månad de är daterade. | 4 verifikat har rader daterade')
    expect(said({ vouchers: 2, outside: 2 }, false, 'en')).toMatch(/\| 2 vouchers are dated outside the fiscal year, but their lines are dated within it\..*in the month they are dated\.( \||$)/)
    expect(said({ outside: 1 }, true, 'sv')).not.toContain('utanför räkenskapsåret, men')
  })

  it('leaves out what does not happen', () => {
    expect(said({ split: 0, added: 0, kept: 0 }, true, 'sv')).toMatch(/\| 4 verifikat flyttas i sin helhet till den månad raderna är daterade i\.( \||$)/)
    expect(said({ split: 4, kept: 0 }, true, 'sv')).toMatch(/\| 4 verifikat delas upp i ett per månad\.( \||$)/)
  })
})
