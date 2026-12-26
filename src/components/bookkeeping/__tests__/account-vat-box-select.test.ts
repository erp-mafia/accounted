/**
 * The momsruta of an account in the account dialog. The VAT of a registration
 * in another country goes to no ruta, so its name must not lead to one.
 */
import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import sv from '@/messages/sv.json'

const useVatRegistrations = vi.hoisted(() => vi.fn())
vi.mock('@/lib/reference-data/hooks', () => ({ useVatRegistrations }))

import { AccountVatBoxSelect } from '../AccountVatBoxSelect'

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

function draw(accountNumber: string, accountName: string) {
  const select = createElement(AccountVatBoxSelect, { value: 'bas', onValueChange: () => {}, accountNumber, accountName })
  const html = renderToStaticMarkup(createElement(IntlProvider, { locale: 'sv', messages: sv }, select))
  return { html, disabled: /role="combobox"[^>]*\sdisabled=""/.test(html) }
}

beforeEach(() => {
  useVatRegistrations.mockReset().mockReturnValue({ registrations: [{ country: 'NL', accounts: [{ account_number: '2682' }] }] })
})

describe('AccountVatBoxSelect', () => {
  it('does not suggest ruta 48 for the input VAT of a registration in another country, and says where to change it', () => {
    const { html, disabled } = draw('2682', 'Ingående moms Nederländerna')
    expect(html).not.toContain('antyder ruta')
    expect(html).toContain('Kontot hör till en momsregistrering i ett annat land')
    expect(disabled).toBe(true)
  })

  it('still points out a name that says another ruta, on an account no registration has', () => {
    const { html, disabled } = draw('2690', 'Ingående moms import')
    expect(html).toContain('Kontonamnet antyder ruta 48')
    expect(disabled).toBe(false)
  })

  it('reads the registrations only for a number one can have', () => {
    draw('2617', 'Utgående moms 25 % tjänster utanför EU')
    expect(useVatRegistrations).toHaveBeenLastCalledWith({ enabled: false })
    draw('2682', 'Ingående moms Nederländerna')
    expect(useVatRegistrations).toHaveBeenLastCalledWith({ enabled: true })
  })
})
