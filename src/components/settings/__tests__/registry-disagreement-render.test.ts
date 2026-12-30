/**
 * The register says a registration the saved setting denies (a momsregistrerad
 * company whose Momsregistrerad switch is off, an F-skatt holder whose switch
 * is off): the settings row says what the register says, under the switch,
 * and the invoice editor's status line says the document charges no VAT.
 * Rendered under both catalogues, so a missing key or a broken ICU argument
 * fails here too.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { TaxSettingsForm } from '../TaxSettingsForm'
import { EditorStatusLine } from '@/components/invoices/editor/EditorStatusLine'
import type { CompanySettings } from '@/types'
import type { RegistryRegistrations } from '@/lib/company/registry-registrations'

const READ_AT = '2026-12-14T09:10:02.549Z'

function settings(overrides: Partial<CompanySettings>): CompanySettings {
  return { entity_type: 'enskild_firma', f_skatt: true, vat_registered: false, ...overrides } as CompanySettings
}

const renderForm = (
  saved: Partial<CompanySettings>,
  registry: RegistryRegistrations | null,
  locale: 'sv' | 'en' = 'sv',
) => visibleText(renderInLocale(createElement(TaxSettingsForm, { settings: settings(saved), registryRegistrations: registry }), locale))

describe('TaxSettingsForm: the register against the saved switch', () => {
  it('says under an off Momsregistrerad switch that the register calls the company momsregistrerad, with the date', () => {
    const text = renderForm({ vat_registered: false }, { fTax: true, vat: true, readAt: READ_AT })
    expect(text).toContain('Enligt bolagsuppgifterna från 14 dec. 2026 är företaget momsregistrerat.')
    expect(
      renderForm({ vat_registered: false }, { fTax: true, vat: true, readAt: READ_AT }, 'en').join(' '),
    ).toContain('Per the company details from 14 Dec 2026, the company is VAT-registered.')
  })

  it('says it without a date when the snapshot has none', () => {
    expect(renderForm({ vat_registered: false }, { fTax: true, vat: true, readAt: null })).toContain(
      'Enligt bolagsuppgifterna är företaget momsregistrerat.',
    )
  })

  it("says nothing when the two agree, or when only the register's no stands against a saved yes", () => {
    const sentence = /momsregistrerat\.$/
    expect(renderForm({ vat_registered: false }, { fTax: true, vat: false, readAt: READ_AT }).some((s) => sentence.test(s))).toBe(false)
    expect(renderForm({ vat_registered: true }, { fTax: true, vat: false, readAt: READ_AT }).some((s) => sentence.test(s))).toBe(false)
    expect(renderForm({ vat_registered: false }, null).some((s) => sentence.test(s))).toBe(false)
  })

  it('says the same for F-skatt when its switch is off and the register says the company holds it', () => {
    expect(renderForm({ f_skatt: false }, { fTax: true, vat: null, readAt: READ_AT })).toContain(
      'Enligt bolagsuppgifterna från 14 dec. 2026 har företaget F-skatt.',
    )
    expect(renderForm({ f_skatt: true }, { fTax: true, vat: null, readAt: READ_AT }).join(' ')).not.toContain('har företaget F-skatt')
  })
})

describe('EditorStatusLine: registry_vat_registered', () => {
  const render = (canEditTaxSettings: boolean, locale: 'sv' | 'en') =>
    renderInLocale(
      createElement(EditorStatusLine, {
        status: { kind: 'registry_vat_registered' },
        describeStep: () => ({ prefix: '', label: '' }),
        onStep: () => {},
        canAddPayee: false,
        onAddPayee: () => {},
        canEditTaxSettings,
      }),
      locale,
    )

  it('says the document charges no VAT and links an administrator to Moms och skatt', () => {
    const html = render(true, 'sv')
    expect(visibleText(html).join(' ')).toContain(
      'Enligt bolagsuppgifterna är företaget momsregistrerat, men inte enligt inställningarna, så ingen moms tas ut.',
    )
    expect(html).toContain('href="/settings/tax"')
    expect(visibleText(render(true, 'en')).join(' ')).toContain('so no VAT is charged.')
  })

  it('asks anyone else to have an administrator change it', () => {
    const html = render(false, 'sv')
    expect(visibleText(html).join(' ')).toContain('Be en administratör ändra det under Moms och skatt.')
    expect(html).not.toContain('href="/settings/tax"')
  })
})
