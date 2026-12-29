/**
 * Hem's empty blocks as the way to connect what fills them: the banks
 * themselves, the old books, Skatteverket.
 */
import { createElement, type ComponentProps, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const session = vi.hoisted(() => ({ role: 'owner', isSandbox: false, clientLink: false, capable: true, extensions: new Set<string>() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }))
vi.mock('@/lib/extensions/_generated/enabled-extensions', () => ({ ENABLED_EXTENSION_IDS: session.extensions }))
vi.mock('@/contexts/CompanyContext', () => ({
  useCompanyOptional: () => ({ role: session.role, isSandbox: session.isSandbox, company: { id: 'company-1', name: 'Bolaget AB' } }),
  useCapability: () => session.capable,
}))
vi.mock('@/components/client-link/SendClientLink', () => ({
  useOffersClientLink: () => session.clientLink,
  SendClientLink: ({ trigger }: { trigger: (open: () => void) => ReactElement }) => trigger(() => undefined),
}))
vi.mock('@/components/bank-feed/ConnectBankTiles', () => ({
  ConnectBankTiles: ({ href }: { href: string }) => createElement('a', { href, 'data-tiles': '' }, 'bankerna'),
}))
vi.mock('@/components/skatteverket/ombud-appoint', () => ({
  useOmbudAppointWithToasts: () => ({ appoint: async () => undefined, linking: false, checking: false }),
}))

const { HemBringBooks, HemConnectBank, HemConnectBankButton, HemConnectSkatteverket } = await import('../HemConnect')

const IntlProvider = NextIntlClientProvider as (props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>) => ReturnType<typeof NextIntlClientProvider>
const render = (element: ReactElement, locale: 'sv' | 'en' = 'sv') =>
  renderToStaticMarkup(
    createElement(IntlProvider, { locale, messages: locale === 'sv' ? sv : en, timeZone: 'Europe/Stockholm', onError: (error: Error) => { throw error } }, element),
  )

beforeEach(() => {
  Object.assign(session, { role: 'owner', isSandbox: false, clientLink: false, capable: true })
  session.extensions.clear()
  for (const id of ['enable-banking', 'arcim-migration', 'skatteverket']) session.extensions.add(id)
})

describe('the bank block', () => {
  const block = (bankState: ComponentProps<typeof HemConnectBank>['bankState'] = { kind: 'none' }) =>
    render(createElement(HemConnectBank, { title: 'På banken', href: '/transactions', bankState }))

  it('is the banks, with the file as the quiet way in', () => {
    const html = block()
    expect(html).toContain('data-tiles')
    expect(html).toContain('Saldot och händelserna hämtas varje dag.')
    expect(html).toContain('href="/import?mode=bank"')
    expect(html).not.toContain('Skicka')
  })

  it('goes on with a connection that only waits for something', () => {
    const html = block({ kind: 'signing', bankName: 'SEB', connection: { id: 'c-1' } as never })
    expect(html).not.toContain('data-tiles')
    expect(html).toContain('SEB')
  })

  it('offers a new try after a refused one, whose line has the file already', () => {
    const html = block({ kind: 'refused', bankName: 'SEB', failureCode: null })
    expect(html).toContain('data-tiles')
    expect(html.match(/\/import\?mode=bank/g)).toHaveLength(1)
  })

  it('can go to the client to sign for, in a byrå', () => {
    session.clientLink = true
    expect(block()).toContain(sv.clients.connect_send_to_client)
    expect(render(createElement(HemConnectBankButton, { bankState: { kind: 'none' } }))).toContain(sv.clients.connect_send_to_client)
  })

  it('asks for the statement where no bank can be connected', () => {
    session.extensions.delete('enable-banking')
    const html = block()
    expect(html).not.toContain('data-tiles')
    expect(html).not.toContain('Koppla banken')
    expect(html).toContain('href="/import?mode=bank"')
  })
})

describe('the old books', () => {
  const block = (locale: 'sv' | 'en' = 'sv') => render(createElement(HemBringBooks, { title: 'Resultat 2026', href: '/kpi', setupCompleted: false }), locale)

  it('are one button away, and a new business can say so', () => {
    const html = block()
    expect(html).toContain('Ta med din gamla bokföring')
    expect(html).toContain('href="/import?mode=migration"')
    expect(html).toContain('Företaget är nytt')
    expect(block('en')).toContain('Bring your old books')
  })

  it('come as a SIE file where no system can be reached', () => {
    session.extensions.delete('arcim-migration')
    expect(block()).toContain('href="/import?mode=sie"')
  })

  it('leave the answer that the company is new to who may record it', () => {
    session.role = 'member'
    const html = block()
    expect(html).toContain('href="/import?mode=migration"')
    expect(html).not.toContain('Företaget är nytt')
  })
})

describe('Skatteverket', () => {
  const block = (props: Partial<ComponentProps<typeof HemConnectSkatteverket>> = {}) =>
    render(createElement(HemConnectSkatteverket, { title: 'Skattekonto', href: '/skattekonto', logos: ['/logos/skatteverket.svg'], figure: null, ombudEnabled: false, ombudWaiting: false, ...props }))

  it('is signed in to with BankID, back to Hem', () => {
    expect(block()).toContain('href="/api/extensions/ext/skatteverket/authorize?return_to=/"')
  })

  it('is appointed as ombud where that is on, and says when it waits', () => {
    expect(block({ ombudEnabled: true })).not.toContain('/authorize')
    const waiting = block({ ombudEnabled: true, ombudWaiting: true })
    expect(waiting).toContain(sv.skatteverket_ombud.waiting)
    expect(waiting).toContain(sv.dashboard.kopplingar_skv_reopen)
  })

  it('keeps the balance from before', () => {
    const html = block({ figure: createElement('b', null, '12 480 kr') })
    expect(html).toContain('12 480 kr')
    expect(html).not.toContain(sv.hem_overview.tax_account_connect_why)
  })

  it.each([
    ['in the demo company', () => { session.isSandbox = true }],
    ['without the plan', () => { session.capable = false }],
    ['without the extension', () => { session.extensions.delete('skatteverket') }],
  ])('is not offered %s', (_, given) => {
    given()
    const html = block()
    expect(html).toContain('Inget saldo hämtat ännu.')
    expect(html).not.toContain('<button')
    expect(html).not.toContain('/authorize')
  })
})
