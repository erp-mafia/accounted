/**
 * The year-end preview's currency revaluation. The close refuses while a
 * closing rate is missing, so the step names the currency before it.
 */
import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'
import type { YearEndPreview } from '@/types'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { PreviewStep } from '../PreviewStep'

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

type Revaluation = NonNullable<YearEndPreview['currencyRevaluation']>

const USD_INVOICE: Revaluation['items'][number] = {
  type: 'receivable',
  source_id: 'inv-1',
  reference: '1042',
  currency: 'USD',
  amount_in_currency: 1_000,
  original_rate: 10,
  closing_rate: 11,
  difference_sek: 1_000,
} as Revaluation['items'][number]

function draw(currencyRevaluation: Revaluation | null, locale: 'sv' | 'en' = 'sv') {
  const preview: YearEndPreview = {
    netResult: 50_000,
    closingAccount: '2099',
    closingAccountName: 'Årets resultat',
    closingLines: [],
    resultAccountSummary: [],
    currencyRevaluation,
    bolagsskattMissing: false,
    uncarriedBalance: null,
    resultAppropriation: null,
  }
  const step = createElement(PreviewStep, {
    preview,
    isLoading: false,
    error: null,
    onRetry: () => {},
    draftReportHref: null,
    onBack: () => {},
    onContinue: () => {},
  })
  return renderToStaticMarkup(createElement(IntlProvider, { locale, messages: locale === 'sv' ? sv : en }, step))
}

function revaluation(over: Partial<Revaluation>): Revaluation {
  return { items: [], lines: [], closingRates: {}, totalGain: 0, totalLoss: 0, netEffect: 0, missingClosingRates: [], ...over }
}

describe('PreviewStep: a closing rate that is missing', () => {
  it('names the currencies when nothing could be valued', () => {
    const missingClosingRates: Revaluation['missingClosingRates'] = [
      { currency: 'EUR', date: '2026-12-31' },
      { currency: 'NOK', date: '2026-12-31' },
    ]
    expect(draw(revaluation({ missingClosingRates }))).toContain('Riksbankens kurs per 2026-12-31 saknas för EUR, NOK.')
    expect(draw(revaluation({ missingClosingRates }), 'en')).toContain('The Riksbanken rate for 2026-12-31 is missing for EUR, NOK.')
  })

  it('names the one that is missing beside the rows that were valued', () => {
    const html = draw(
      revaluation({ items: [USD_INVOICE], totalGain: 1_000, netEffect: 1_000, missingClosingRates: [{ currency: 'EUR', date: '2026-12-31' }] }),
    )
    expect(html).toContain('saknas för EUR.')
    expect(html).toContain('1042')
  })

  it('says nothing when every rate is there, or nothing is to be revalued', () => {
    expect(draw(revaluation({ items: [USD_INVOICE] }))).not.toContain('Riksbankens kurs')
    expect(draw(null)).not.toContain('Riksbankens kurs')
  })
})
