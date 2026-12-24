/**
 * The row the settings sidebar marks as the current one, rendered from the
 * real rail. Tillägg and an extension's own page belong to Källor, as the
 * header of Tillägg says, and a connection's page lights Källor too.
 */
import { createElement, type ComponentProps, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import sv from '@/messages/sv.json'

const nav = vi.hoisted(() => ({ pathname: '/settings/company' }))

vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/dashboard/NavLink', () => ({
  NavLink: ({ children, ...rest }: { children?: ReactNode; href: string }) => createElement('a', rest, children),
}))
vi.mock('@/contexts/CompanyContext', () => ({
  useCompany: () => ({ company: { id: 'company-1' }, byraTeam: null, role: 'owner', isSandbox: false }),
}))

const { SettingsRail } = await import('../SettingsRail')

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

/** The addresses of the rows marked as the current page. */
function current(pathname: string): string[] {
  nav.pathname = pathname
  const html = renderToStaticMarkup(
    createElement(IntlProvider, { locale: 'sv', messages: sv, timeZone: 'Europe/Stockholm' }, createElement(SettingsRail, { display: 'rail' })),
  )
  return [...html.matchAll(/<a [^>]*>/g)].filter(([tag]) => tag.includes('aria-current="page"')).map(([tag]) => /href="([^"]*)"/.exec(tag)![1])
}

describe('the current row of the settings sidebar', () => {
  it.each([
    ['/extensions', '/settings/ways-in'],
    ['/extensions/general/arcim-migration', '/settings/ways-in'],
    ['/e/general/arcim-migration', '/settings/ways-in'],
    ['/settings/banking', '/settings/ways-in'],
    ['/settings/bookkeeping', '/settings/bookkeeping'],
    ['/help', '/help'],
  ])('on %s is %s', (pathname, row) => {
    expect(current(pathname)).toEqual([row])
  })
})
