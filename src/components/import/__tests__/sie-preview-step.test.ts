import { describe, expect, it } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import { NextIntlClientProvider, createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { visibleText } from '@/tests/i18n-render'
import type { ImportPreview } from '@/lib/import/types'
import SIEPreviewStep from '../SIEPreviewStep'

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

const preview: ImportPreview = {
  companyName: 'Exempel AB',
  orgNumber: null,
  fiscalYearStart: '2026-01-01',
  fiscalYearEnd: '2026-12-31',
  accountCount: 480,
  voucherCount: 12,
  transactionLineCount: 40,
  openingBalanceTotal: 0,
  trialBalance: { totalDebit: 0, totalCredit: 0, isBalanced: true },
  mappingStatus: { total: 480, mapped: 480, unmapped: 0, lowConfidence: 0 },
  excludedSystemAccounts: [],
  issues: [],
}

function render(props: Partial<ComponentProps<typeof SIEPreviewStep>>, locale: 'sv' | 'en' = 'sv'): string {
  const step = createElement(SIEPreviewStep, {
    preview,
    issues: [],
    missingAccounts: [],
    onCreateAccounts: async () => {},
    isCreatingAccounts: false,
    onContinue: () => {},
    onBack: () => {},
    differencesSeen: false,
    onDifferencesSeen: () => {},
    ...props,
  })
  return renderToString(createElement(IntlProvider, { locale, messages: locale === 'en' ? en : sv, timeZone: 'Europe/Stockholm' }, step))
}

// #63: a provider's export carries its whole chart in #KONTO.
describe('SIEPreviewStep: only the accounts the file uses', () => {
  it.each([['sv', sv], ['en', en]] as const)('offers the switch with how many accounts the file uses (%s)', (locale, messages) => {
    const t = createTranslator({ locale, messages, namespace: 'import' })
    const html = render({ onlyUsedAccounts: { on: false, onChange: () => {}, unused: 430, own: 5, total: 480 } }, locale)
    expect(html).toContain(t('only_used_accounts_label'))
    // The company's own unused accounts are kept, so they are not counted as left out.
    expect(html).toContain(t('only_used_accounts_hint', { used: 45, total: 480 }))
    expect(html).toContain('id="sie-only-used-accounts"')
  })

  // Users flipped the switch up to 20 times in 30 s: its only effect was a
  // count in the Kontoplan row above. The line under the label now changes.
  it.each([['sv', sv], ['en', en]] as const)('says what the switch does in its current position (%s)', (locale, messages) => {
    const t = createTranslator({ locale, messages, namespace: 'import' })
    const off = render({ onlyUsedAccounts: { on: false, onChange: () => {}, unused: 430, own: 5, total: 480 } }, locale)
    const on = render({ onlyUsedAccounts: { on: true, onChange: () => {}, unused: 430, own: 5, total: 480 } }, locale)
    const offLine = t('only_used_accounts_state_off', { unused: 430 })
    const onLine = t('only_used_accounts_state_on', { unused: 430 })
    expect(offLine).not.toBe(onLine)
    expect(off).toContain(offLine)
    expect(off).not.toContain(onLine)
    expect(on).toContain(onLine)
    expect(on).not.toContain(offLine)
    // The switch names the line, and a screen reader hears it change.
    expect(on).toContain('aria-describedby="sie-only-used-accounts-state"')
    expect(on).toMatch(/id="sie-only-used-accounts-state" aria-live="polite"/)
  })

  it('reads the one-account case in the singular', () => {
    const t = createTranslator({ locale: 'sv', messages: sv, namespace: 'import' })
    expect(t('only_used_accounts_state_on', { unused: 1 })).toContain('1 oanvänt BAS-konto läggs')
    expect(t('only_used_accounts_state_off', { unused: 1 })).toContain('Det oanvända BAS-kontot')
  })

  it('shows no switch when the file uses every account it defines', () => {
    const html = render({})
    expect(html).not.toContain('sie-only-used-accounts')
  })
})

// A later year whose file has other balances on some accounts than last year closed on.
describe('SIEPreviewStep: an opening balance that differs from the file', () => {
  const differing = (
    booking: NonNullable<ImportPreview['openingBalanceContinuity']>['booking'],
    movedBy?: { voucher: string; date: string },
  ): ImportPreview => ({
    ...preview,
    openingBalanceContinuity: {
      carriedForward: true,
      booking,
      movedBy,
      differences: [
        { account: '2350', file: -600, books: -1000, difference: -400 },
        { account: '2390', file: -400, books: 0, difference: 400 },
      ],
      sourceEdits: [],
      missingYears: [],
      noVouchers: false,
    },
  })
  /** The same of a year with nothing before it. */
  const onZero = (...why: Parameters<typeof differing>): ImportPreview => {
    const shown = differing(...why)
    return { ...shown, openingBalanceContinuity: { ...shown.openingBalanceContinuity!, opensOnZero: true } }
  }
  /** The last button of the step is the one that goes on. */
  const cannotContinue = (html: string) => {
    const button = html.slice(html.lastIndexOf('<button'))
    expect(button).toMatch(/Fortsätt|Continue/)
    return button.slice(0, button.indexOf('>')).includes(' disabled=""')
  }

  it.each([['sv', sv], ['en', en]] as const)('names the step that asks about one the import can book, and goes on to it (%s)', (locale, messages) => {
    const t = createTranslator({ locale, messages, namespace: 'import' })
    const html = render({ preview: differing('offered') }, locale)
    const said = visibleText(html)
    expect(said).toContain('2390')
    expect(said).toContain(t('ib_difference_asked_in_review'))
    // The step by the name the rail gives it.
    expect(t('ib_difference_asked_in_review')).toContain(t('sie_flow.step_review'))
    expect(said).not.toContain(t('ib_continuity_ack'))
    expect(cannotContinue(html)).toBe(false)
  })

  it('goes on once its accounts are acknowledged', () => {
    const html = render({ preview: differing('finished_year'), differencesSeen: true })
    expect(html).toMatch(/role="checkbox" aria-checked="true"/)
    expect(cannotContinue(html)).toBe(false)
  })

  it('asks nothing later about a year the file is added to: its difference is acknowledged here', () => {
    const t = createTranslator({ locale: 'sv', messages: sv, namespace: 'import' })
    const html = render({ preview: differing('offered'), comparisonHolds: false })
    const said = visibleText(html)
    expect(said).toContain('2390')
    expect(said).not.toContain(t('ib_difference_asked_in_review'))
    expect(said).toContain(t('ib_continuity_ack'))
    expect(cannotContinue(html)).toBe(true)
  })

  it.each(['difference', 'opening_balance'] as const)('is not told of a year the file is added to when that year\'s import booked it, but is when it is replaced (%s)', (what) => {
    const t = createTranslator({ locale: 'sv', messages: sv, namespace: 'import' })
    const booked = differing('offered')
    booked.openingBalanceContinuity!.bookedByReplacedImport = what
    const added = render({ preview: booked, comparisonHolds: false })
    expect(visibleText(added)).not.toContain(t('ib_continuity_title'))
    expect(cannotContinue(added)).toBe(false)
    const replaced = visibleText(render({ preview: booked }))
    expect(replaced).toContain('2390')
    expect(replaced).toContain(t('ib_difference_asked_in_review'))
    // Whether it is booked again is what is asked there.
    expect(replaced).not.toContain(t('ib_difference_goes_with_replaced'))
  })

  describe.each([['sv', sv], ['en', en]] as const)('one the import cannot book (%s)', (locale, messages) => {
    const t = createTranslator({ locale, messages, namespace: 'import' })
    const reasons = {
      result_transfer: 'ib_difference_result_transfer',
      missing_year: 'ib_difference_missing_year',
      finished_year: 'ib_difference_finished_year',
      last_year_differs: 'ib_difference_last_year_differs',
      unbalanced: 'ib_difference_unbalanced',
      not_a_split: 'ib_difference_not_a_split',
      declared_accounts: 'ib_difference_declared_accounts',
      already_moved: 'ib_difference_already_moved',
      locked: 'ib_difference_locked',
    } as const

    it.each(Object.entries(reasons) as [keyof typeof reasons, (typeof reasons)[keyof typeof reasons]][])(
      'says why and what to do, and is acknowledged here: %s', (booking, reason) => {
        // The verifikat that moved it has a day of its own; a lock is told of the day it would be booked.
        const movedBy = booking === 'already_moved' ? { voucher: 'A7', date: '2026-01-31' } : undefined
        const html = render({ preview: differing(booking, movedBy) }, locale)
        const said = visibleText(html)
        expect(said).toContain(t(reason, { voucher: 'A7', date: movedBy?.date ?? '2026-01-01', days: 50 }))
        expect(said).not.toContain(t('ib_difference_asked_in_review'))
        expect(said).toContain(t('ib_continuity_ack'))
        expect(cannotContinue(html)).toBe(true)
      })

    it.each(['finished_year', 'own_opening_balance'] as const)('says that a difference the replaced import had booked goes with it, and only then: %s', (booking) => {
      const preview = differing(booking)
      for (const what of [undefined, 'opening_balance'] as const) {
        preview.openingBalanceContinuity!.bookedByReplacedImport = what
        expect(visibleText(render({ preview }, locale))).not.toContain(t('ib_difference_goes_with_replaced'))
      }
      preview.openingBalanceContinuity!.bookedByReplacedImport = 'difference'
      expect(visibleText(render({ preview }, locale))).toContain(t('ib_difference_goes_with_replaced'))
    })

    it('names the verifikat and the day', () => {
      expect(t('ib_difference_already_moved', { voucher: 'A7', date: '2026-01-01' })).toMatch(/A7.*2026-01-01/)
      expect(t('ib_difference_locked', { date: '2026-01-01' })).toContain('2026-01-01')
      expect(t('ib_difference_finished_year', { days: 50 })).toContain(' 50 ')
    })

    it('advises no correction of last year\'s result, which the import moves itself', () => {
      const helps = (booking: 'result_transfer' | 'locked') =>
        render({ preview: differing(booking) }, locale).split('data-help-trigger').length - 1
      expect(helps('result_transfer')).toBe(helps('locked') - 1)
    })

    it('tells a year with nothing before it that it opens on zero, and leads to booking its opening balance', () => {
      const html = render({ preview: onZero('no_earlier_books'), onOpenManualOpeningBalances: () => {} }, locale)
      const said = visibleText(html)
      expect(said).toContain(t('ib_continuity_opens_on_zero', { count: 2 }))
      expect(said).toContain(t('ib_difference_no_earlier_books'))
      expect(said).toContain(t('preview_step.manual_opening_balances'))
      expect(said).toContain(t('ib_continuity_ack'))
      // Nothing about last year, in the text or behind its "?".
      expect(said).not.toContain(t('ib_continuity_carried', { count: 2 }))
      expect(html.split('data-help-trigger')).toHaveLength(render({ preview: differing('result_transfer') }, locale).split('data-help-trigger').length)
      // Nowhere to lead with several files at once, and no such way out of any other difference.
      expect(visibleText(render({ preview: onZero('no_earlier_books') }, locale))).not.toContain(t('preview_step.manual_opening_balances'))
      expect(visibleText(render({ preview: differing('last_year_differs'), onOpenManualOpeningBalances: () => {} }, locale)))
        .not.toContain(t('preview_step.manual_opening_balances'))
    })

    it.each([
      ['already_moved', { voucher: 'A7', date: '2026-01-01' }], ['locked', undefined],
    ] as const)('does not lead a year with nothing before it to a guide that would book it twice, or that refuses it: %s', (booking, movedBy) => {
      const html = render({ preview: onZero(booking, movedBy), onOpenManualOpeningBalances: () => {} }, locale)
      const said = visibleText(html)
      expect(said).toContain(t('ib_continuity_opens_on_zero', { count: 2 }))
      expect(said).toContain(t(reasons[booking], { voucher: 'A7', date: '2026-01-01', days: 50 }))
      expect(said).not.toContain(t('preview_step.manual_opening_balances'))
      expect(said).not.toContain(t('ib_difference_no_earlier_books'))
      expect(html.split('data-help-trigger')).toHaveLength(render({ preview: differing('result_transfer') }, locale).split('data-help-trigger').length)
      expect(said).toContain(t('ib_continuity_ack'))
    })

    // The text above the accounts says it: the year opens on its own IB.
    it.each(['own_opening_balance'] as const)('gives no reason of its own: %s', (booking) => {
      const said = visibleText(render({ preview: differing(booking) }, locale))
      for (const reason of Object.values(reasons)) {
        expect(said).not.toContain(t(reason, { voucher: '', date: '2026-01-01', days: 50 }))
      }
      expect(said).toContain(t('ib_continuity_ack'))
    })
  })
})
