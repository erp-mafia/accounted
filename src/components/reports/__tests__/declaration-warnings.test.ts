/**
 * The warnings above the INK2 and NE declarations. A company whose
 * postnummer or postort cannot go in INFO.SRU (Teknisk information om
 * filöverföring: both obligatoriska) gets its refusal among the warnings and
 * the way to the company settings after them.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { DeclarationWarnings } from '../DeclarationWarnings'

const render = (companyInfo: { postalCode: string | null; city: string | null }, locale: 'sv' | 'en' = 'sv') =>
  renderInLocale(createElement(DeclarationWarnings, { warnings: ['Företagsuppgifterna saknar postort.'], companyInfo }), locale)

describe('DeclarationWarnings', () => {
  it('links to the company settings when the address cannot be filed', () => {
    const html = render({ postalCode: '11122', city: null })
    expect(html).toContain('href="/settings/company"')
    expect(visibleText(html)).toContain('Fyll i postnummer och postort under Företagsuppgifter')
    expect(visibleText(render({ postalCode: '111', city: 'Stockholm' }, 'en'))).toContain(
      'Fill in the postal code and city under Company details',
    )
  })

  it('shows no settings link when the address is complete', () => {
    expect(render({ postalCode: '111 22', city: 'Stockholm' })).not.toContain('/settings/company')
  })

  it('renders nothing without warnings', () => {
    expect(renderInLocale(createElement(DeclarationWarnings, { warnings: [], companyInfo: { postalCode: null, city: null } }), 'sv')).toBe('')
  })
})
