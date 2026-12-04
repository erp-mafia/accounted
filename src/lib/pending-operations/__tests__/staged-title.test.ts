import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import {
  joinTitleValues,
  localizedValue,
  mapTitleText,
  readTitleMessage,
  renderTitleMessage,
  stagedTitle,
  StagedTitle,
  titleWithin,
  type TitleTranslator,
} from '../staged-title'
import { periodTitle } from '../period-title'
import { formatPeriodLabel } from '@/lib/reports/period-dates'

const translator = (locale: 'sv' | 'en') =>
  createTranslator({
    locale,
    messages: locale === 'sv' ? sv : en,
    namespace: 'pending.titles',
    onError: (error) => {
      throw error
    },
  }) as unknown as TitleTranslator

/** A row as staged and read back: the stored text and the message as JSON. */
const stored = (title: StagedTitle) => ({ title: title.text, title_i18n: JSON.parse(JSON.stringify(title.message)) as unknown })

describe('stagedTitle', () => {
  it('writes the text exactly as the template literal would', () => {
    const amount = 1234.5
    const missing: string | undefined = undefined
    const title = stagedTitle('create_customer')`Ny kund: ${'Acme AB'}`
    expect(title.text).toBe('Ny kund: Acme AB')
    expect(stagedTitle('x')`a ${amount} b ${missing} c ${null}`.text).toBe(`a ${amount} b ${missing} c ${null}`)
  })

  it('keeps the key and the values, a nested title as its message', () => {
    const fallback = stagedTitle('transaction')`Transaktion`
    const title = stagedTitle('categorize_transaction')`Kategorisera: ${fallback} ${-120} ${'SEK'}`
    expect(title.text).toBe('Kategorisera: Transaktion -120 SEK')
    expect(title.message).toEqual({ key: 'categorize_transaction', values: [{ key: 'transaction' }, '-120', 'SEK'] })
  })

  it('reads as its text wherever a title is used as a string', () => {
    const title = stagedTitle('create_customer')`Ny kund: ${'Acme AB'}`
    expect(`${title}`).toBe('Ny kund: Acme AB')
    expect(String(title)).toBe('Ny kund: Acme AB')
    expect(JSON.stringify({ title })).toBe('{"title":"Ny kund: Acme AB"}')
  })

  it('keeps the message when the stored text is trimmed', () => {
    const title = mapTitleText(stagedTitle('create_share_class')`Nytt aktieslag ${''}`, (text) => text.trim())
    expect(title.text).toBe('Nytt aktieslag')
    expect(title.message).toEqual({ key: 'create_share_class', values: [''] })
  })

  it('cuts a long last value so the Swedish text keeps its bound, and the message carries the same cut', () => {
    const list = Array.from({ length: 80 }, (_, i) => String(3000 + i)).join(', ')
    const build = (value: string) => stagedTitle('activate_accounts')`Aktivera konton: ${value}`
    const title = titleWithin(200, list, build)
    expect(title.text).toBe(`Aktivera konton: ${list}`.slice(0, 200))
    const cut = list.slice(0, 200 - 'Aktivera konton: '.length)
    expect(title.message).toEqual({ key: 'activate_accounts', values: [cut] })
    expect(renderTitleMessage(stored(title).title_i18n, translator('en'), 'en')).toBe(`Activate accounts: ${cut}`.trim())
    expect(titleWithin(200, '3010, 3011', build).text).toBe('Aktivera konton: 3010, 3011')
  })

  it('joins values with a comma, each translated on its own', () => {
    const joined = joinTitleValues([stagedTitle('documents_as_copy')`${2} som kopia`, '3=P1'])
    expect(String(joined)).toBe('2 som kopia, 3=P1')
    expect(joinTitleValues(['only'])).toBe('only')
    expect(joinTitleValues([])).toBe('')
  })

  it('writes a localized value in Swedish and keeps both', () => {
    const title = stagedTitle('enable_package')`Slå på ${localizedValue('Lön', 'Payroll')}`
    expect(title.text).toBe('Slå på Lön')
    expect(title.message).toEqual({ key: 'enable_package', values: [{ sv: 'Lön', en: 'Payroll' }] })
  })
})

describe('renderTitleMessage', () => {
  it('says the title in the viewer language', () => {
    const row = stored(stagedTitle('create_customer')`Ny kund: ${'Acme AB'}`)
    expect(renderTitleMessage(row.title_i18n, translator('en'), 'en')).toBe('New customer: Acme AB')
    expect(renderTitleMessage(row.title_i18n, translator('sv'), 'sv')).toBe(row.title)
  })

  it('translates nested words and localized names', () => {
    const notes = [stagedTitle('documents_as_copy')`${1} som kopia`, stagedTitle('documents_unmatched')`${2} utan träff`]
    const linked = stored(
      stagedTitle('link_documents_to_vouchers')`Koppla ${stagedTitle('count_of_total')`${3} av ${5}`} bilagor till verifikat${' A1-A3'}${stagedTitle('parenthetical')` (${joinTitleValues(notes)})`}`,
    )
    expect(linked.title).toBe('Koppla 3 av 5 bilagor till verifikat A1-A3 (1 som kopia, 2 utan träff)')
    expect(renderTitleMessage(linked.title_i18n, translator('sv'), 'sv')).toBe(linked.title)
    expect(renderTitleMessage(linked.title_i18n, translator('en'), 'en')).toBe(
      'Link 3 of 5 attachments to vouchers A1-A3 (1 as a copy, 2 without a match)',
    )
    const pkg = stored(stagedTitle('disable_package')`Stäng av ${localizedValue('Lön', 'Payroll')}`)
    expect(renderTitleMessage(pkg.title_i18n, translator('en'), 'en')).toBe('Turn off Payroll')
    expect(renderTitleMessage(pkg.title_i18n, translator('sv'), 'sv')).toBe('Stäng av Lön')
  })

  it('names a momsperiod as formatPeriodLabel does, in both languages', () => {
    const periods = [
      ...Array.from({ length: 12 }, (_, i) => ['monthly', i + 1] as const),
      ...Array.from({ length: 4 }, (_, i) => ['quarterly', i + 1] as const),
      ['yearly', 1] as const,
    ]
    for (const [type, period] of periods) {
      const title = periodTitle(type, 2026, period)
      expect(title.text).toBe(formatPeriodLabel(type, 2026, period))
      expect(renderTitleMessage(stored(title).title_i18n, translator('sv'), 'sv')).toBe(title.text)
    }
    expect(renderTitleMessage(stored(periodTitle('monthly', 2026, 10)).title_i18n, translator('en'), 'en')).toBe('October 2026')
    expect(renderTitleMessage(stored(periodTitle('quarterly', 2026, 3)).title_i18n, translator('en'), 'en')).toBe('Quarter 3 2026')
  })

  it('leaves a row without a usable message to its stored title', () => {
    const en = translator('en')
    expect(renderTitleMessage(null, en, 'en')).toBeNull()
    expect(renderTitleMessage(undefined, en, 'en')).toBeNull()
    expect(renderTitleMessage('Ny kund: Acme AB', en, 'en')).toBeNull()
    expect(renderTitleMessage({ key: 'no_such_key' }, en, 'en')).toBeNull()
    expect(renderTitleMessage({ key: 'Bad Key' }, en, 'en')).toBeNull()
    expect(renderTitleMessage({ key: 'create_customer', values: [42] }, en, 'en')).toBeNull()
    // Staged before the wording named a value it has now.
    expect(renderTitleMessage({ key: 'create_customer' }, en, 'en')).toBeNull()
    expect(renderTitleMessage({ key: 'create_customer', values: [{ key: 'no_such_key' }] }, en, 'en')).toBeNull()
  })

  it('reads only the shape it writes', () => {
    expect(readTitleMessage({ key: 'a', values: ['x', { key: 'b' }, { sv: 's', en: 'e' }] })).toEqual({
      key: 'a',
      values: ['x', { key: 'b' }, { sv: 's', en: 'e' }],
    })
    expect(readTitleMessage({ key: 'a', values: 'x' })).toBeNull()
    expect(readTitleMessage([])).toBeNull()
  })
})
