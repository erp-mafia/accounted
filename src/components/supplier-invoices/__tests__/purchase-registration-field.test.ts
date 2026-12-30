/**
 * The choice of VAT registration and kind of purchase as a person reads it,
 * under both catalogues: a missing key or a broken ICU argument fails here.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { purchaseAbroadOf } from '@/lib/supplier-invoices/editor-registration'
import type { PurchaseVatRegistration } from '@/lib/supplier-invoices/registration-purchase-rules'
import { REGISTRATION_PURCHASES } from '@/lib/bookkeeping/registration-purchases'
import { planRegistrationAccounts, registrationSlots } from '@/lib/vat/vat-registration-rules'
import { PurchaseRegistrationField } from '../PurchaseRegistrationField'

const NL: PurchaseVatRegistration = {
  vat_registration_id: 'reg-nl', country: 'NL', vat_number: 'NL123456789B01', rates: [21, 9],
  valid_from: null, valid_to: null, archived: false,
  accounts: planRegistrationAccounts('NL', registrationSlots('NL', [21, 9]), () => false)!,
}
const abroad = purchaseAbroadOf([NL], { vat_registration_id: 'reg-nl' })

const read = (locale: 'sv' | 'en', props: Partial<Parameters<typeof PurchaseRegistrationField>[0]> = {}) =>
  visibleText(
    renderInLocale(
      createElement(PurchaseRegistrationField, {
        registrations: [NL], swedishVatNumber: 'SE556677889901', abroad: null, gone: false, fromDocument: false, problem: null,
        onRegistration: () => {}, onPurchase: () => {}, ...props,
      }),
      locale,
    ),
  ).join(' ')

describe('PurchaseRegistrationField', () => {
  it('asks for the kind of purchase only under another country', () => {
    expect(read('sv')).toContain('Momsregistrering')
    expect(read('sv')).not.toContain('Typ av inköp')
    expect(read('sv', { abroad })).toContain('Typ av inköp')
    expect(read('en', { abroad })).toContain('Kind of purchase')
  })

  it('shows no country as chosen when the one that was is gone', () => {
    // Radix writes the chosen option's text on the client; the placeholder is what the server can show.
    expect(read('sv', { gone: true })).toContain('Välj land')
    expect(read('en', { gone: true })).toContain('Choose a country')
    expect(read('sv')).not.toContain('Välj land')
    // Also when it was the only one.
    const alone = read('sv', { registrations: [], gone: true, problem: sv.supplier_invoice_editor.vat_registration_gone })
    expect(alone).toContain('finns inte kvar. Välj land på nytt.')
  })

  it('says where a suggestion came from, and a refusal in its place', () => {
    expect(read('sv', { abroad, fromDocument: true })).toContain('Föreslaget från underlaget.')
    expect(read('en', { abroad, fromDocument: true })).toContain('Suggested from the document.')
    const refused = read('sv', { abroad, fromDocument: true, problem: 'Rad 1 har fel momssats.' })
    expect(refused).toContain('Rad 1 har fel momssats.')
    expect(refused).not.toContain('Föreslaget')
  })

  it.each([['sv', sv], ['en', en]] as const)('%s names every kind of purchase, and what stays in the Swedish return', (_locale, messages) => {
    const texts = messages.supplier_invoice_editor
    for (const purchase of REGISTRATION_PURCHASES) expect(texts[`registration_purchase_${purchase}`]).toBeTruthy()
    expect(texts.vat_registration_hint_services).toBeTruthy()
    expect(texts.registration_purchase_hint_customs).toContain('{account}')
    expect(texts.registration_purchase_hint_import).toBeTruthy()
  })
})
