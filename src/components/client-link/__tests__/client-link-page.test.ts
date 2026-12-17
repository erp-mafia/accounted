import { describe, expect, it } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import { NextIntlClientProvider } from 'next-intl'
import sv from '@/messages/sv.json'
import { ClientLinkPage } from '../ClientLinkPage'
import type { ClientLinkView } from '@/lib/clients/connect-link/view'
import { POPULAR_BANKS } from '@/lib/cash-accounts/popular-banks'

const IntlProvider = NextIntlClientProvider as (
  props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>,
) => ReturnType<typeof NextIntlClientProvider>

const TOKEN = 'T'.repeat(43)

function view(overrides: Partial<ClientLinkView> = {}): ClientLinkView {
  return {
    companyName: 'Exempel AB',
    requester: 'Exempelbyrån',
    expiresOn: '24 december 2026',
    steps: [
      { step: 'bank', state: 'open' },
      { step: 'skatteverket', state: 'open' },
      { step: 'kivra', state: 'open' },
    ],
    person: { name: 'Anna Andersson', signatory: true, answered: true },
    finished: false,
    ...overrides,
  }
}

function render(initial: ClientLinkView): string {
  return renderToString(
    createElement(
      IntlProvider,
      { locale: 'sv', messages: sv, timeZone: 'Europe/Stockholm' },
      createElement(ClientLinkPage, { token: TOKEN, initial }),
    ),
  )
}

/** The class lists of the step folds, in order. */
function folds(html: string): string[] {
  return [...html.matchAll(/class="(cl-fold[^"]*)"/g)].map(([, cls]) => cls)
}

describe('ClientLinkPage: the bank step', () => {
  it('offers the banks as tiles, each named, with Annan bank and the read-only line', () => {
    const html = render(view())
    for (const bank of POPULAR_BANKS) expect(html).toContain(`aria-label="Koppla ${bank.name}"`)
    expect(html).toContain(`aria-label="${sv.anslut.other_bank}"`)
    expect(html).toContain(sv.anslut.step_bank_read_only)
    expect(html).not.toContain(sv.anslut.step_bank_action)
  })

  it('opens the current step and keeps the later ones folded and out of reach', () => {
    const html = render(view())
    expect(folds(html)).toEqual(['cl-fold is-open', 'cl-fold', 'cl-fold'])
    // React writes inert="" on the folded steps only.
    expect(html.match(/inert=""/g)?.length).toBe(2)
  })

  it('opens the next step once the bank is done, the bank with its check and nothing left to fold', () => {
    const html = render(view({ steps: [{ step: 'bank', state: 'done' }, { step: 'skatteverket', state: 'open' }, { step: 'kivra', state: 'open' }] }))
    expect(folds(html)).toEqual(['cl-fold is-open', 'cl-fold'])
    expect(html).toContain(sv.anslut.step_skatteverket_action)
    expect(html).toContain('check-draw')
  })
})

describe('ClientLinkPage: screens', () => {
  it('rises in on the start, with each step listed by its mark', () => {
    const html = render(view({ person: null }))
    expect(html).toContain('cl-screen')
    expect(html).toContain(sv.anslut.start)
    expect(html.match(/class="cl-mark/g)?.length).toBe(3)
  })

  it('ends on a check that draws itself and each connection with its mark', () => {
    const html = render(
      view({
        finished: true,
        steps: [
          { step: 'bank', state: 'done' },
          { step: 'skatteverket', state: 'waiting' },
          { step: 'kivra', state: 'done' },
        ],
      }),
    )
    expect(html).toContain(sv.anslut.done_title)
    expect(html).toContain(sv.anslut.done_skatteverket_waiting)
    expect(html.match(/class="cl-mark/g)?.length).toBe(3)
    // Skatteverket still confirming: its ring turns, no check on it yet.
    expect(html).toContain('cl-mark is-away')
    // Nothing lands on the server: the stored history is the browser's.
    expect(html).not.toContain('is-new')
  })
})
