import { describe, expect, it } from 'vitest'
import { createElement, type ComponentProps, type ReactElement } from 'react'
import { renderToString } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import type { ProviderMigrationIssue } from '@/lib/providers/migration-contract'
import type { MigrationResults } from '@/extensions/general/arcim-migration/types'
import NoticeLines from '@/components/dashboard/NoticeLines'
import type { Notice } from '@/lib/notices/types'
import { ResultStep } from '../ArcimMigrationWorkspace'
import EarlierMigrationsMenu from '../EarlierMigrationsMenu'

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>
const noop = () => {}

function html(child: ReactElement, locale: 'sv' | 'en' = 'sv'): string {
  return renderToString(
    createElement(IntlProvider, { locale, messages: locale === 'en' ? en : sv, timeZone: 'Europe/Stockholm' }, child),
  )
}
/** The words alone: no markup, plain spaces. */
const words = (markup: string) => markup.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, ' ')
  .replace(/&quot;/g, '"').replace(/[\s\u00a0\u202f]+/g, ' ')

type Review = ComponentProps<typeof ResultStep>['review']
function result(review: Review, results: MigrationResults, locale: 'sv' | 'en' = 'sv'): string {
  return html(createElement(ResultStep, {
    provider: 'fortnox', results, sieResults: [], omittedYears: [], error: null, documentsOnly: false, theaterModel: null, review,
    documentImportState: { phase: 'hidden', provider: 'fortnox', found: 0, result: null, problem: null },
    onDone: noop, onRetry: noop, onDiscoverDocuments: noop, onImportDocuments: noop, onDismissDocuments: noop, onReconnectDocuments: noop,
  }), locale)
}

const everyRecordIn: MigrationResults = {
  customers: { total: 412, imported: 412, skipped: 0 },
  salesInvoices: { total: 1903, imported: 1903, skipped: 0 },
}
function issue(overrides: Partial<ProviderMigrationIssue>): ProviderMigrationIssue {
  return { id: 'a', resource: 'salesInvoices', source_id: '1003', error_code: 'MIGRATION_REGISTRATION_REVIEW', error_phase: 'link',
    imported: true, target_id: 'invoice-1003', repeated: false, voucher: { series: 'K', number: 5 }, review: null,
    label: { number: '1003', date: '2026-03-02', amount: 11200, currency: 'SEK', party: 'Kund AB' }, ...overrides }
}
const review = (issues: ProviderMigrationIssue[], counts: { missing: number; noted: number }): Review =>
  ({ issues, ...counts, truncated: false, provider: 'fortnox', earlierFrom: null })

/** What must not meet a person whose records all came in. */
const ALARM = /\bfel\b|misslyck|åtgärd|ses över|granska|anmärkning|saknas|\bkunde inte\b/i
const ALARM_LOOK = /text-destructive|fill-destructive|fill-warning|text-warning|text-attn/

describe('a finished import whose noted records all came in', () => {
  const noted = review([
    issue({ id: 'a', review: { kind: 'registration', outcome: 'amountMismatch', bookedSek: 11240, expectedSek: 11200 } }),
    issue({ id: 'b', source_id: '1004', error_code: 'MIGRATION_REGISTRATION_AMBIGUOUS' }),
    issue({ id: 'c', resource: 'supplierInvoices', error_code: 'MIGRATION_PAYMENT_REVIEW', error_phase: 'reconcile', voucher: null }),
    issue({ id: 'd', resource: 'supplierInvoices', error_code: '40001', error_phase: 'settle', voucher: null }),
    issue({ id: 'e', resource: 'supplierInvoices', error_code: '23505', voucher: null }),
  ], { missing: 0, noted: 5 })

  it('says first that everything is in place, then what there is to look through', () => {
    const text = words(result(noted, everyRecordIn))
    const first = text.indexOf('Allt är på plats: 412 kunder, 1 903 fakturor.')
    const then = text.indexOf('5 fakturor att titta igenom när du har tid')
    expect(first).toBeGreaterThan(-1)
    expect(then).toBeGreaterThan(first)
    expect(text).toContain('De finns i registret och öppnas härifrån.')
  })

  it('alarms nobody: no word for a fault, no red, no warning glyph', () => {
    const markup = result(noted, everyRecordIn)
    // The list of next steps under the result is the same for every import.
    expect(words(markup).split('Nästa steg')[0]).not.toMatch(ALARM)
    expect(markup).not.toMatch(ALARM_LOOK)
  })

  it('still names a verifikat with another amount as that, with both amounts', () => {
    const text = words(result(noted, everyRecordIn))
    expect(text).toContain('Verifikatet från Fortnox har ett annat belopp än fakturan')
    expect(text).toContain('Verifikation K 5: 11 240 kr på kundfordringar, fakturan 11 200 kr')
  })

  it('points a paid invoice at the verifikat it already has, by the names on that page', () => {
    for (const messages of [sv, en]) {
      const text = messages.extensions.ext_arcim_review_reason_noted_payment
      expect(text).toContain(messages.supplier_invoice_detail.mark_paid)
      expect(text).toContain(messages.supplier_invoice_detail.tab_existing_voucher)
    }
  })

  it('does not say everything while some records were skipped', () => {
    const text = words(result(null, { ...everyRecordIn, customers: { total: 415, imported: 412, skipped: 3 } }))
    expect(text).toContain('På plats: 412 kunder, 1 903 fakturor.')
    expect(text).not.toContain('Allt är på plats')
  })
})

describe('a finished import with a record that did not come in', () => {
  const refused = issue({ id: 'm', imported: false, target_id: null, error_code: 'MIGRATION_ROWS_MISMATCH', error_phase: 'import', voucher: null })

  it('says what is in place, then how many did not come in and what to do', () => {
    const text = words(result(review([refused], { missing: 1, noted: 0 }), {
      salesInvoices: { total: 1903, imported: 1902, skipped: 1, skipReasons: { failed: 1 } } }))
    expect(text).toContain('På plats: 1 902 fakturor.')
    expect(text).not.toContain('Allt är på plats')
    expect(text).toContain('1 post kom inte med')
    expect(text).toContain('Ändra fakturan där och kör en ny import, eller lägg in den för hand.')
    expect(text).not.toContain('att titta igenom')
  })

  it('does not read as done well when nothing came in at all', () => {
    const text = words(result(review([refused], { missing: 1, noted: 0 }), {
      salesInvoices: { total: 1, imported: 0, skipped: 1, skipReasons: { failed: 1 } } }))
    expect(text).toContain('Migreringen är klar, med anmärkningar.')
  })
})

describe('an earlier import opened again', () => {
  it('is headed by its own date', () => {
    const earlier = { ...review([issue({})], { missing: 0, noted: 1 })!, earlierFrom: '2026-11-03T09:00:00Z' }
    expect(words(result(earlier, everyRecordIn))).toContain('Importen 3 nov. 2026')
    expect(words(result(earlier, everyRecordIn))).toContain('Den finns i registret och öppnas härifrån.')
    expect(words(result(earlier, everyRecordIn, 'en'))).toContain('1 invoice to look through when you have time')
  })

  it('is offered only when an earlier import noted something', () => {
    expect(html(createElement(EarlierMigrationsMenu, { earlier: [], onOpen: noop }))).toBe('')
    expect(words(html(createElement(EarlierMigrationsMenu, { onOpen: noop,
      earlier: [{ id: 'j', provider: 'fortnox', created_at: '2026-11-03T09:00:00Z', records: 12 }] })))).toContain('Tidigare importer')
  })
})

describe('the Hem line about files still in the earlier system', () => {
  const line = (messageKey: string, messageParams: Notice['messageParams']) => html(createElement(NoticeLines, { notices: [{
    id: 'voucher_files_missing:consent-1', category: 'voucher_files_missing', severity: 'info', messageKey, messageParams,
    actionKey: 'voucher_files_missing_action', actionHref: '/import?mode=migration' }] }))

  const LINES: [string, Notice['messageParams'], string][] = [
    ['voucher_files_missing', { count: 1240, provider: 'Fortnox' },
      'Underlag för upp till 1 240 verifikat finns kvar i Fortnox. Hämta hit dem när du vill, innan du säger upp Fortnox.'],
    ['voucher_files_stopped', { provider: 'Bokio' },
      'Det finns underlag kvar att hämta i Bokio. Koppla Bokio igen när du vill, så går det att hämta hit dem.'],
  ]
  it.each(LINES)('says what there is to gain, with the quiet glyph (%s)', (key, params, sentence) => {
    const markup = line(key, params)
    expect(words(markup)).toContain(sentence)
    expect(words(markup)).not.toMatch(ALARM)
    expect(markup).not.toMatch(ALARM_LOOK)
    expect(markup).toContain('fill-ring')
  })
})
