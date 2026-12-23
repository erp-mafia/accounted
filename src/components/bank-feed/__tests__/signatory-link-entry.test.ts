/**
 * Skicka länk till firmatecknare: an owner or admin whose firmatecknare holds
 * the bank access, but has no login, sends the BankID as a link. The bank page
 * (/settings/banking) is where connections are kept, so the link is sent from
 * there: beside Koppla bank for a new bank, and in the menu of a connection to
 * switch. Kopplingar, where it was, has no visitors of its own any more: its
 * address opens Källor unless a link names a bank connection.
 */
import { Fragment, createElement, type ComponentProps, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const session = vi.hoisted(() => ({ role: 'owner' as string, isSandbox: false }))

vi.mock('@/contexts/CompanyContext', () => ({ useCompanyOptional: () => ({ ...session, company: { id: 'company-1' } }) }))
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: session.role !== 'viewer' }) }))

// A closed menu renders only its trigger; inline, every entry it would offer is in the markup.
vi.mock('@/components/ui/dropdown-menu', () => {
  const inline = ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children)
  return {
    DropdownMenu: inline,
    DropdownMenuTrigger: inline,
    DropdownMenuContent: inline,
    DropdownMenuItem: ({ children }: { children?: ReactNode }) => createElement('span', { role: 'menuitem' }, children),
  }
})

const { OpenPaymentsBankSection } = await import('../OpenPaymentsBankSection')

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

const section = (canConnect: boolean, locale: 'sv' | 'en' = 'sv') =>
  renderToStaticMarkup(
    createElement(
      IntlProvider,
      { locale, messages: locale === 'sv' ? sv : en, timeZone: 'Europe/Stockholm' },
      createElement(OpenPaymentsBankSection, {
        flow: { session: null, open: () => undefined, close: () => undefined } as unknown as ComponentProps<typeof OpenPaymentsBankSection>['flow'],
        connections: [],
        onChanged: () => undefined,
        canConnect,
      }),
    ),
  )

const LINK = '<span role="menuitem">Skicka länk till firmatecknare</span>'

describe('the signatory link beside Koppla bank', () => {
  beforeEach(() => {
    session.role = 'owner'
    session.isSandbox = false
  })

  it.each(['owner', 'admin'])('is offered to an %s', (role) => {
    session.role = role
    expect(section(true)).toContain(LINK)
    expect(section(true, 'en')).toContain('<span role="menuitem">Send link to signatory</span>')
  })

  it.each(['member', 'viewer', 'invoicer'])('is not offered to a %s, whom the route would refuse', (role) => {
    session.role = role
    const html = section(true)
    expect(html).toContain('Koppla bank')
    expect(html).not.toContain(LINK)
  })

  it('is not offered where the company may not start a consent, nor in a sandbox', () => {
    expect(section(false)).not.toContain(LINK)
    session.isSandbox = true
    expect(section(true)).not.toContain(LINK)
  })
})
