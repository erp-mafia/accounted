import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import AccrualPeriodControl from '../AccrualPeriodControl'
import type { AccrualDirection } from '@/types'

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

function render(opts: {
  start?: string
  end: string
  account?: string
  direction?: AccrualDirection
  targetAccount?: string
  locale?: 'sv' | 'en'
  onApplyToAll?: ComponentProps<typeof AccrualPeriodControl>['onApplyToAll']
  amount?: number
  limitAmount?: number
}) {
  const locale = opts.locale ?? 'sv'
  return renderToStaticMarkup(createElement(IntlProvider, { locale, messages: locale === 'en' ? en : sv },
    createElement(AccrualPeriodControl, {
      direction: opts.direction ?? 'revenue',
      amount: opts.amount ?? 100000,
      limitAmount: opts.limitAmount,
      currency: 'SEK',
      value: { start: opts.start ?? '2026-09-01', end: opts.end, balanceAccount: opts.account ?? '2970' },
      onChange: vi.fn(),
      onRemove: vi.fn(),
      idPrefix: 'test',
      invoiceDate: '2026-10-26',
      targetAccount: opts.targetAccount ?? null,
      onApplyToAll: opts.onApplyToAll,
    }),
  ))
}

describe('AccrualPeriodControl, deferral before the invoice month (#113)', () => {
  it('refuses a one-month deferral that ends before the invoice month and names the upplupen account', () => {
    const html = render({ end: '2026-09-30' })
    expect(html).toContain('Välj 1790 (upplupen) i stället')
    expect(html).not.toContain('bokförs 2026-10-26')
    expect(html).not.toContain('Hela beloppet bokförs')
  })

  it('refuses a multi-month deferral that ends before the invoice month', () => {
    const html = render({ start: '2026-08-01', end: '2026-09-30' })
    expect(html).toContain('Välj 1790 (upplupen) i stället')
    expect(html).not.toContain('2 månader')
  })

  it('names the cost-side upplupen account for a supplier invoice line', () => {
    const html = render({ direction: 'expense', account: '1790', targetAccount: '5010', end: '2026-09-30' })
    expect(html).toContain('Välj 2990 (upplupen) i stället')
  })

  it('shows the actual posting date for earlier months in a straddling period', () => {
    const html = render({ end: '2026-11-30' })
    expect(html).toContain('3 månader')
    expect(html).toContain('september 2026 till november 2026')
    expect(html).toContain('Tidigare månader bokförs 2026-10-26')
  })

  it('leaves an upplupen intäkt before the invoice month alone', () => {
    const html = render({ account: '1790', end: '2026-09-30' })
    expect(html).toContain('Hela beloppet bokförs i september 2026')
    expect(html).not.toContain('i stället')
  })

  it('keeps the plain preview for a deferral that starts in the invoice month', () => {
    const html = render({ start: '2026-10-01', end: '2026-12-31' })
    expect(html).toContain('oktober 2026 till december 2026')
    expect(html).not.toContain('Tidigare månader')
  })

  it('says the same in English', () => {
    const html = render({ end: '2026-09-30', locale: 'en' })
    expect(html).toContain('Choose 1790 (accrued) instead')
  })
})

describe('AccrualPeriodControl, Använd på alla rader', () => {
  // The opening tag of the button whose label it is (its spinner sits between).
  const applyButton = (html: string, label = 'Använd på alla rader') => {
    const at = html.indexOf(label)
    if (at < 0) return null
    const open = html.lastIndexOf('<button', at)
    return html.slice(open, html.indexOf('>', open) + 1)
  }
  const isDisabled = (tag: string | null) => /\sdisabled=""/.test(tag ?? '')

  it('has no button when no other line can take the periodisering', () => {
    expect(applyButton(render({ start: '2026-10-01', end: '2026-12-31' }))).toBeNull()
  })

  it('offers the button for a complete period', () => {
    const button = applyButton(render({ start: '2026-10-01', end: '2026-12-31', onApplyToAll: vi.fn() }))
    expect(button).not.toBeNull()
    expect(isDisabled(button)).toBe(false)
  })

  it('keeps it disabled until the period is complete and valid', () => {
    expect(isDisabled(applyButton(render({ start: '2026-10-01', end: '', onApplyToAll: vi.fn() })))).toBe(true)
    // A deferral that ends before the invoice month is flagged by the panel.
    expect(isDisabled(applyButton(render({ end: '2026-09-30', onApplyToAll: vi.fn() })))).toBe(true)
    // A period lying only in the invoice month moves nothing.
    expect(isDisabled(applyButton(render({ start: '2026-10-01', end: '2026-10-31', onApplyToAll: vi.fn() })))).toBe(true)
  })

  it('says it in English', () => {
    const html = render({ start: '2026-10-01', end: '2026-12-31', onApplyToAll: vi.fn(), locale: 'en' })
    expect(applyButton(html, 'Apply to all lines')).not.toBeNull()
  })
})

describe('AccrualPeriodControl, the hint that an amount below the limit need not be deferred', () => {
  // No company in context and no fiscal year: K2's lower 5 000 kr.
  const hint = /Belopp under 5\s000\skr behöver normalt inte periodiseras \(K2\)/
  const supplierLine = { direction: 'expense' as const, account: '1790', targetAccount: '5420', start: '2026-10-01', end: '2026-12-31' }

  it('measures the line where it is all the caller has', () => {
    expect(render({ ...supplierLine, amount: 3000 })).toMatch(hint)
    expect(render({ ...supplierLine, amount: 5000 })).not.toMatch(hint)
  })

  it('measures the invoice where the caller has it: the limit is tested per faktura, never per line', () => {
    // A 3 000 kr line of an 8 000 kr invoice is not below the limit.
    expect(render({ ...supplierLine, amount: 3000, limitAmount: 8000 })).not.toMatch(hint)
    // A line of an invoice that is below it as a whole says so.
    expect(render({ ...supplierLine, amount: 3000, limitAmount: 4500 })).toMatch(hint)
  })
})
