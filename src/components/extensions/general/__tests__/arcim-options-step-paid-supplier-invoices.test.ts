import { describe, expect, it } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

import { DEFAULT_OPTIONS, OptionsStep } from '../ArcimMigrationWorkspace'

/**
 * The Fortnox row for supplier invoices said that only unpaid ones are
 * fetched, right above the checkbox that fetches the paid ones too. The
 * support assistant reads the texts of the page, found that sentence and
 * told a user the paid history could not be fetched from Fortnox. The row
 * now names the checkbox, in both languages. The paid ones come along unless
 * the checkbox is unticked: without them a supplier has no history from before
 * the move.
 */

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

const MESSAGES = { sv, en }

/** A message by key, whichever namespace holds it. */
function message(locale: 'sv' | 'en', key: string): string {
  const found = Object.values(MESSAGES[locale] as Record<string, unknown>)
    .map((namespace) => (namespace as Record<string, unknown> | null)?.[key])
    .find((value) => typeof value === 'string')
  if (typeof found !== 'string') throw new Error(`no message ${key} in ${locale}`)
  return found
}

/** The checkbox's name, without the note in parentheses on how long it takes. */
function checkboxName(locale: 'sv' | 'en'): string {
  return message(locale, 'ext_arcim_supplier_invoices_include_paid').replace(/\s*\(.*\)$/, '')
}

function render(locale: 'sv' | 'en', importPaidSupplierInvoices = DEFAULT_OPTIONS.importPaidSupplierInvoices): string {
  const step = createElement(OptionsStep, {
    options: { ...DEFAULT_OPTIONS, importPaidSupplierInvoices },
    sieAvailable: false,
    sieData: null,
    hasSieData: true,
    provider: 'fortnox',
    isStarting: false,
    onChange: () => {},
    onStart: () => {},
    onBack: () => {},
  })
  return renderToString(
    createElement(IntlProvider, { locale, messages: MESSAGES[locale], timeZone: 'Europe/Stockholm' }, step),
  )
}

describe('paid Fortnox supplier invoices in the options step', () => {
  it.each(['sv', 'en'] as const)('names the checkbox that fetches them in the row above it (%s)', (locale) => {
    const row = message(locale, 'ext_arcim_supplier_invoices_unpaid_only')
    expect(row).toContain(checkboxName(locale))
    expect(row).not.toMatch(/^(Bara|Only) /)

    const html = render(locale, false)
    expect(html).toContain(row)
    expect(html).toContain(message(locale, 'ext_arcim_supplier_invoices_include_paid'))
  })

  it('fetches them by default, and the row then says all of them', () => {
    expect(DEFAULT_OPTIONS.importPaidSupplierInvoices).toBe(true)
    const html = render('sv')
    expect(html).toContain('Alla leverantörsfakturor (betalda och obetalda)')
    expect(html).not.toContain(message('sv', 'ext_arcim_supplier_invoices_unpaid_only'))
    expect(html).toContain(checkboxName('sv'))
  })
})
