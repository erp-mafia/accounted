import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import sv from '@/messages/sv.json'

/**
 * The books act said "reconnect and sign in as a user who has the permission"
 * on a screen without a reconnect: its one retry asked again on the same
 * connection and got the same refusal, and the login button answered
 * alreadyConnected and opened no login.
 */

type ButtonProps = { children?: unknown; onClick?: unknown }

/** The props of every Button the last render drew: a server render drops handlers from the HTML. */
const buttons = vi.hoisted(() => [] as ButtonProps[])
vi.mock('@/components/ui/button', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/button')>()
  function Button(props: ComponentProps<typeof actual.Button>) {
    buttons.push(props)
    return createElement(actual.Button, props)
  }
  return { ...actual, Button }
})

import { BooksRefused } from '../ui/BooksRefused'
import { providerConnect } from '../lib/provider'

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

function offered(sieError: ComponentProps<typeof BooksRefused>['preview']['sieError']) {
  buttons.length = 0
  const on = { onSie: vi.fn(), onReconnect: vi.fn(), onRetry: vi.fn() }
  renderToString(createElement(
    IntlProvider, { locale: 'sv', messages: sv, timeZone: 'Europe/Stockholm' },
    createElement(BooksRefused, { preview: { sieError }, provider: 'Fortnox', ...on }),
  ))
  return {
    labels: buttons.map((b) => b.children),
    runs: buttons.map((b) => Object.entries(on).find(([, fn]) => fn === b.onClick)?.[0]),
  }
}

describe('the ways on when the provider refused the books', () => {
  it('offers the login again for a right the user lacks and for an expired connection', () => {
    for (const sieError of [{ code: 'PROVIDER_RESOURCE_FORBIDDEN', reason: 'permission' }, { code: 'PROVIDER_AUTH_EXPIRED' }]) {
      expect(offered(sieError)).toEqual({
        labels: ['Ladda upp SIE-fil i stället', 'Koppla Fortnox igen'], runs: ['onSie', 'onReconnect'],
      })
    }
  })

  it('offers another try for what the same connection can get past', () => {
    for (const sieError of [{ code: 'PROVIDER_RESOURCE_FORBIDDEN', reason: 'license' }, { code: 'PROVIDER_RATE_LIMITED' }, null]) {
      expect(offered(sieError)).toEqual({
        labels: ['Ladda upp SIE-fil i stället', 'Försök igen'], runs: ['onSie', 'onRetry'],
      })
    }
  })
})

describe('providerConnect', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('asks for a new login only when told to reconnect', async () => {
    const sent: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)))
      return Response.json({ consentId: 'consent-1', authType: 'oauth', authUrl: 'https://provider.example/login' })
    }))

    await providerConnect('fortnox')
    await providerConnect('fortnox', { reconnect: true })

    expect(sent).toEqual([{ provider: 'fortnox' }, { provider: 'fortnox', reconnect: true }])
  })
})
