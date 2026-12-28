import { describe, expect, it } from 'vitest'
import { createElement, type ComponentProps, type ReactElement } from 'react'
import { renderToString } from 'react-dom/server'
import { NextIntlClientProvider, createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { ensureBasLoaded } from '@/lib/bookkeeping/bas-lazy'
import OpeningBalanceEditStep from '../OpeningBalanceEditStep'
import OpeningBalanceUploadStep from '../OpeningBalanceUploadStep'

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

const locales = [['sv', sv], ['en', en]] as const

function render(locale: 'sv' | 'en', step: ReactElement): string {
  return renderToString(createElement(IntlProvider, { locale, messages: locale === 'en' ? en : sv, timeZone: 'Europe/Stockholm' }, step))
}

const upload = (props: Partial<ComponentProps<typeof OpeningBalanceUploadStep>> = {}) =>
  createElement(OpeningBalanceUploadStep, {
    onFileSelect: () => {},
    onStartWithoutFile: () => {},
    isLoading: false,
    error: null,
    ...props,
  })

const edit = (props: Partial<ComponentProps<typeof OpeningBalanceEditStep>> = {}) =>
  createElement(OpeningBalanceEditStep, { rows: [], withoutFile: true, onContinue: () => {}, onBack: () => {}, ...props })

const accountFields = (html: string) => html.match(/<input[^>]*placeholder="1930"[^>]*>/g) ?? []

/**
 * A new company with a handful of accounts has no file to upload, and the
 * wizard took nothing else. The app's own texts, which the support assistant
 * reads too, say that the balances can be entered by hand: these hold the way
 * in that they promise.
 */
describe.each(locales)('opening balances without a file (%s)', (locale, messages) => {
  const t = createTranslator({ locale, messages, namespace: 'import' })

  it('the first step offers to start without a file', () => {
    const html = render(locale, upload())
    expect(html).toContain(t('ob_upload_by_hand'))
    expect(html).toContain(t('ob_upload_without_file'))
  })

  it('the rows open on one blank row that is not marked as wrong', () => {
    const html = render(locale, edit())
    expect(html).toContain(t('ob_by_hand_title'))
    expect(html).not.toContain(t('ob_edit_title'))
    expect(accountFields(html)).toHaveLength(1)
    expect(accountFields(html)[0]).toContain('value=""')
    expect(html).not.toContain('Ogiltigt kontonummer')
  })

  it('cannot go on from the blank row', () => {
    const html = render(locale, edit())
    const button = html.match(/<button[^>]*>(?:(?!<\/button>).)*<\/button>/g)?.find((b) => b.includes(t('ob_edit_continue')))
    expect(button).toMatch(/\sdisabled=""/)
  })

  it('a number typed before the chart arrived gets its name once it has', async () => {
    const rows = [{ account_number: '1930', account_name: '', debit_amount: 0, credit_amount: 0, validation_errors: [], bas_match: null }]
    const name = (await ensureBasLoaded()).find((a) => a.account_number === '1930')!.account_name
    expect(render(locale, edit({ rows }))).toContain(name)
  })

  it('rows that come back from the year step are the rows that were left, two on one account too', () => {
    const row = { account_name: '', validation_errors: [], bas_match: null }
    const html = render(locale, edit({
      rows: [
        { ...row, account_number: '1930', debit_amount: 5000, credit_amount: 0 },
        { ...row, account_number: '2099', debit_amount: 0, credit_amount: 5000.4 },
        { ...row, account_number: '2099', debit_amount: 0.4, credit_amount: 0 },
      ],
    }))
    expect(accountFields(html)).toHaveLength(3)
  })

  it('a file opens on its own rows, with the words about checking them', () => {
    const row = { account_name: '', validation_errors: [], bas_match: null }
    const html = render(locale, edit({
      withoutFile: false,
      rows: [
        { ...row, account_number: '1930', debit_amount: 1000, credit_amount: 0 },
        { ...row, account_number: '2081', debit_amount: 0, credit_amount: 1000 },
      ],
    }))
    expect(html).toContain(t('ob_edit_title'))
    expect(accountFields(html)).toHaveLength(2)
  })
})
