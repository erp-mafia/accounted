import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { providerBooksRefused, providerBooksRefusedMessage, providerStepTitle } from '../provider'

/**
 * The books act's provider step when the provider refuses the bookkeeping
 * (every year's SIE export failed) and the company has no books in place.
 * The register import then has nothing to stand on: POST /migration-jobs
 * refuses it with PROVIDER_SIE_IMPORT_REQUIRED, every time. The step used to
 * offer "Importera 3 år" anyway, ran only the refused register import, and
 * ended on "Försök igen" under the title "Hämtar från det gamla systemet",
 * which read as a fetch still running.
 */

const booksSv = createTranslator({ locale: 'sv', messages: sv, namespace: 'books' })
const booksEn = createTranslator({ locale: 'en', messages: en, namespace: 'books' })

describe('providerBooksRefused', () => {
  it('holds when the provider handed over no books and none are in place', () => {
    expect(providerBooksRefused({ sieAvailable: false, hasSieData: false })).toBe(true)
  })

  it('does not hold when books are in place: the register import has its ledger', () => {
    expect(providerBooksRefused({ sieAvailable: false, hasSieData: true })).toBe(false)
  })

  it('does not hold when the provider hands over the books', () => {
    expect(providerBooksRefused({ sieAvailable: true, hasSieData: false })).toBe(false)
    expect(providerBooksRefused(null)).toBe(false)
  })
})

describe('providerBooksRefusedMessage', () => {
  it('names the classified refusal in the error registry\'s words', () => {
    const entry = getErrorEntry('PROVIDER_RESOURCE_FORBIDDEN')!
    expect(providerBooksRefusedMessage({ sieError: { code: 'PROVIDER_RESOURCE_FORBIDDEN', reason: 'permission' } }, 'sv')).toBe(entry.message_sv)
    expect(providerBooksRefusedMessage({ sieError: { code: 'PROVIDER_RESOURCE_FORBIDDEN' } }, 'en')).toBe(entry.message_en)
  })

  it('asks for the books first when the provider gave no reason', () => {
    const entry = getErrorEntry('PROVIDER_SIE_IMPORT_REQUIRED')!
    expect(providerBooksRefusedMessage({ sieError: null }, 'sv')).toBe(entry.message_sv)
    expect(providerBooksRefusedMessage({}, 'en')).toBe(entry.message_en)
  })
})

describe('providerStepTitle', () => {
  const base = { phase: 'preview', importError: false, doneView: false, booksRefused: false } as const

  it('says the books could not be fetched on a preview whose books were refused', () => {
    expect(providerStepTitle({ ...base, booksRefused: true })).toBe('refused')
  })

  it('says the import stopped once a run has failed, not that it is fetching', () => {
    expect(providerStepTitle({ ...base, phase: 'imported', importError: true })).toBe('stopped')
  })

  it('keeps the fetching title while connecting, previewing and importing', () => {
    expect(providerStepTitle(base)).toBe('fetching')
    expect(providerStepTitle({ ...base, phase: 'connect' })).toBe('fetching')
    expect(providerStepTitle({ ...base, phase: 'importing' })).toBe('fetching')
    expect(providerStepTitle({ ...base, phase: 'imported' })).toBe('fetching')
  })

  it('says done when every selected year is in', () => {
    expect(providerStepTitle({ ...base, phase: 'imported', doneView: true })).toBe('done')
  })

  it('has its words in both locales', () => {
    expect(booksSv('provider_title_stopped')).toBe('Importen stannade')
    expect(booksEn('provider_title_stopped')).toBe('The import stopped')
  })
})
