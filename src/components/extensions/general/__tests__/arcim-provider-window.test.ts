import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { openArcimProviderWindow } from '../ArcimMigrationWorkspace'

// The provider window of the Import page's connect step. Its URL carries a
// one-time state that the callback spends on the provider's answer: a retry
// that reopens it can only end in "ingen giltig migrationssession".

type FakePopup = { closed: boolean; close: () => void; location: { href: string } }

function fakePopup(): FakePopup {
  const popup: FakePopup = {
    closed: false,
    close: vi.fn(() => { popup.closed = true }),
    location: { href: 'about:blank' },
  }
  return popup
}

const activation = (state: string) => `https://lundify.example/activate?extra=${state}`

let popup: FakePopup | null
let answers: unknown[]
const open = vi.fn(() => popup)
const fetchConnect = vi.fn(async () => new Response(JSON.stringify(answers.shift()), { status: 200 }))
const page = { href: 'https://app.example/import' }
const sessionStorage = { setItem: vi.fn(), getItem: vi.fn(), removeItem: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  popup = fakePopup()
  answers = []
  page.href = 'https://app.example/import'
  vi.stubGlobal('window', { screenX: 0, screenY: 0, outerWidth: 1200, outerHeight: 900, open, location: page, sessionStorage })
  vi.stubGlobal('fetch', fetchConnect)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('openArcimProviderWindow', () => {
  it('gives a retry after a refused Lundify return a state of its own, never the spent one', async () => {
    answers = [
      { consentId: 'consent-1', authType: 'token', activationUrl: activation('state-1') },
      { consentId: 'consent-2', authType: 'token', activationUrl: activation('state-2') },
    ]

    const first = await openArcimProviderWindow({ provider: 'bjornlunden' })
    expect(first.kind).toBe('opened')
    expect(popup!.location.href).toBe(activation('state-1'))

    // The callback spent state-1 and answered an error; the button is pressed again.
    const second = await openArcimProviderWindow({ provider: 'bjornlunden' })
    expect(second).toMatchObject({ kind: 'opened', answer: { consentId: 'consent-2' } })
    expect(popup!.location.href).toBe(activation('state-2'))

    expect(fetchConnect).toHaveBeenCalledTimes(2)
    for (const call of fetchConnect.mock.calls as unknown as [string, RequestInit][]) {
      expect(call[0]).toBe('/api/extensions/ext/arcim-migration/connect')
      expect(JSON.parse(String(call[1].body))).toEqual({ provider: 'bjornlunden' })
    }
    // Opened blank inside the click, before the request (a window opened
    // after it is popup-blocked), and pointed only at the URL its own
    // /connect minted.
    expect(open).toHaveBeenCalledTimes(2)
    for (const call of open.mock.calls as unknown as string[][]) expect(call[0]).toBe('')
    expect(open.mock.invocationCallOrder[0]).toBeLessThan(fetchConnect.mock.invocationCallOrder[0])
    expect(open.mock.invocationCallOrder[1]).toBeLessThan(fetchConnect.mock.invocationCallOrder[1])
  })

  it('repeats a reconnect as a reconnect, so the state lands on the connection being renewed', async () => {
    answers = [{ consentId: 'consent-1', authType: 'token', reconnect: true, activationUrl: activation('state-3') }]

    await openArcimProviderWindow({ provider: 'bjornlunden', reconnect: true })

    const [, init] = fetchConnect.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({ provider: 'bjornlunden', reconnect: true })
    expect(popup!.location.href).toBe(activation('state-3'))
  })

  it('opens an OAuth provider at the login URL of the same answer', async () => {
    answers = [{ consentId: 'consent-1', authType: 'oauth', authUrl: 'https://provider.example/auth?state=fresh' }]

    const outcome = await openArcimProviderWindow({ provider: 'fortnox' })

    expect(outcome.kind).toBe('opened')
    expect(popup!.location.href).toBe('https://provider.example/auth?state=fresh')
  })

  it('takes the page to the fresh URL when the popup is blocked', async () => {
    popup = null
    answers = [{ consentId: 'consent-1', authType: 'token', activationUrl: activation('state-4') }]

    const outcome = await openArcimProviderWindow({ provider: 'bjornlunden' })

    expect(outcome.kind).toBe('left-page')
    expect(page.href).toBe(activation('state-4'))
    expect(sessionStorage.setItem).toHaveBeenCalledWith('arcim-connect-attempt', 'bjornlunden')
  })

  it('closes the window when the company is connected already, or when no window is offered', async () => {
    answers = [{ consentId: 'consent-1', authType: 'token', alreadyConnected: true }]
    expect((await openArcimProviderWindow({ provider: 'bjornlunden' })).kind).toBe('connected')
    expect(popup!.closed).toBe(true)

    popup = fakePopup()
    answers = [{ consentId: 'consent-2', authType: 'token' }]
    expect((await openArcimProviderWindow({ provider: 'bjornlunden' })).kind).toBe('no-window')
    expect(popup.closed).toBe(true)
  })

  it('closes the window and throws the route\'s message when /connect fails', async () => {
    fetchConnect.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'PROVIDER_CONNECT_FAILED', message: 'Kunde inte starta anslutningen' } }), { status: 500 }),
    )

    await expect(openArcimProviderWindow({ provider: 'bjornlunden' })).rejects.toThrow('Kunde inte starta anslutningen')
    expect(popup!.closed).toBe(true)
  })
})

describe('the connect step', () => {
  const source = readFileSync(resolve(__dirname, '../ArcimMigrationWorkspace.tsx'), 'utf8')

  it('never reopens a login or activation URL kept from an earlier /connect', () => {
    expect(source).not.toMatch(/onOpenProviderWindow\(\s*(authUrl|activationUrl)\s*\)/)
    expect(source).toContain('await openArcimProviderWindow(request)')
  })

  it('repeats the request that opened the step: a first connect as one, a reconnect as a reconnect', () => {
    // Repeated as a first connect, a Björn Lundén reconnect would meet the
    // connected-already answer and go back to the preview with the dead key.
    expect(source).toContain('connectRequestRef.current = { provider }')
    expect(source).toContain('connectRequestRef.current = { provider, reconnect: true }')
  })
})
