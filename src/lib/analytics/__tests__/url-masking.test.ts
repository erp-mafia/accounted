/**
 * The search text a list keeps in its address (?q=, lib/navigation/list-view-query.ts)
 * and the org numbers never leave the browser in a page address, judged on
 * the real posthog-js as exception-redaction.test.ts does: one SDK instance
 * for the file, started by initAnalytics() with its real config on a page
 * whose address and referrer both carry a search, and a recorder after the
 * config's before_send hooks that keeps what would be sent and drops it.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { LIST_SEARCH_KEY } from '@/lib/navigation/list-view-query'

interface SentEvent {
  event: string
  properties: Record<string, unknown>
  $set?: Record<string, unknown>
  $set_once?: Record<string, unknown>
}

const sent = vi.hoisted(() => [] as SentEvent[])
const sdk = vi.hoisted(() => ({ instance: undefined as unknown }))

vi.mock('posthog-js', async (importOriginal) => {
  if (!sdk.instance) {
    const { PostHog } = await importOriginal<typeof import('posthog-js')>()
    const real = new PostHog()
    const init = real.init.bind(real)
    const record = (event: unknown) => {
      if (event) sent.push(event as SentEvent)
      return null
    }
    real.init = ((token: string, config: { before_send?: unknown }) =>
      (real as unknown as { __loaded?: boolean }).__loaded
        ? real
        : init(token, {
            ...config,
            // Test transport only: no remote config or extension scripts in node.
            advanced_disable_flags: true,
            disable_external_dependency_loading: true,
            before_send: [config.before_send, record].flat().filter(Boolean),
          } as never)) as typeof real.init
    sdk.instance = real
  }
  return { default: sdk.instance }
})

// The page the SDK starts on: a customer search, and a referrer that is a
// full page load from an invoice search (a company switch, a row opened in
// a new tab). Both names must stay in the browser.
const PAGE = 'https://app.example.test/customers?q=Anna+Svensson&sort=name'
const REFERRER = 'https://app.example.test/invoices?status=draft&q=Kalle+Karlsson'

function fakeBrowser() {
  const noop = () => {}
  const events = new EventTarget()
  const location = {
    href: PAGE,
    host: 'app.example.test',
    hostname: 'app.example.test',
    pathname: '/customers',
    protocol: 'https:',
    search: '?q=Anna+Svensson&sort=name',
    hash: '',
    origin: 'https://app.example.test',
  }
  const document = {
    URL: PAGE,
    readyState: 'complete',
    location,
    referrer: REFERRER,
    title: '',
    cookie: '',
    addEventListener: noop,
    removeEventListener: noop,
    createElement: () => ({ setAttribute: noop, style: {} }),
    getElementsByTagName: () => [],
    querySelector: () => null,
    querySelectorAll: () => [],
    body: {},
    documentElement: {},
    head: { appendChild: noop },
  }
  const navigator = { userAgent: 'vitest', language: 'sv', languages: ['sv'], doNotTrack: null, sendBeacon: () => true }
  const window = {
    location,
    document,
    navigator,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    screen: { width: 400, height: 800 },
    innerWidth: 400,
    innerHeight: 800,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => ({ status: 200, json: async () => ({}), text: async () => '' }),
    performance: globalThis.performance,
    crypto: globalThis.crypto,
    console,
  }
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', document)
  vi.stubGlobal('navigator', navigator)
  vi.stubGlobal('location', location)
}

/** A fresh module graph per test: client.ts keeps the "started" flag per tab. */
async function load() {
  vi.resetModules()
  return import('../client')
}

describe('the lists’ search text and the org numbers in analytics', () => {
  beforeAll(() => {
    fakeBrowser()
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  beforeEach(() => {
    sent.length = 0
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN', 'phc_test')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('masks the list search parameter among the personal ones', async () => {
    const { PERSONAL_QUERY_PARAMETERS } = await load()
    expect(PERSONAL_QUERY_PARAMETERS).toContain(LIST_SEARCH_KEY)
    expect(PERSONAL_QUERY_PARAMETERS).toEqual(expect.arrayContaining(['org_number', 'personnummer', 'personal_number']))
  })

  it('sends no event, person property or referrer with the search text in it', async () => {
    const client = await load()
    client.initAnalytics()
    const posthog = await client.analyticsReady()
    if (!posthog) throw new Error('PostHog did not start')

    posthog.capture('report_opened', { report: 'customers' })
    posthog.identify('user-1')

    await vi.waitFor(() => expect(sent.some((e) => e.event === '$identify')).toBe(true))
    const everything = JSON.stringify(sent)
    expect(everything).not.toContain('Anna')
    expect(everything).not.toContain('Kalle')

    const opened = sent.find((e) => e.event === 'report_opened')!
    expect(opened.properties.$current_url).toBe('https://app.example.test/customers?q=<masked>&sort=name')
    expect(opened.properties.$referrer).toBe('https://app.example.test/invoices?status=draft&q=<masked>')
    // The rest of the event is untouched.
    expect(opened.properties.report).toBe('customers')
    expect(opened.properties.$pathname).toBe('/customers')

    const identified = sent.find((e) => e.event === '$identify')!
    expect(identified.$set_once?.$initial_referrer).toBe('https://app.example.test/invoices?status=draft&q=<masked>')
    expect(identified.$set_once?.$initial_current_url).toBe('https://app.example.test/customers?q=<masked>&sort=name')
  })
})

describe('maskPersonalUrls', () => {
  it('masks the link a recorded click went to', async () => {
    const { maskPersonalUrls } = await load()
    const result = maskPersonalUrls({
      uuid: 'u1',
      event: '$autocapture',
      properties: {
        $elements_chain: 'a:attr__href="/invoices?status=draft&q=Kalle"nth-child="1";nav:nth-child="2"',
        $elements: [{ tag_name: 'a', attr__href: '/customers?q=Anna' }],
      },
    } as never)!

    expect(result.properties.$elements_chain).toBe('a:attr__href="/invoices?status=draft&q=<masked>"nth-child="1";nav:nth-child="2"')
    expect(result.properties.$elements).toEqual([{ tag_name: 'a', attr__href: '/customers?q=<masked>' }])
  })

  it('masks the org numbers as the SDK does, and leaves other parameters and texts alone', async () => {
    const { maskPersonalQueryParameters } = await load()
    expect(maskPersonalQueryParameters('/customers/new?org_number=x&personnummer=y&personal_number=z'))
      .toBe('/customers/new?org_number=<masked>&personnummer=<masked>&personal_number=<masked>')
    expect(maskPersonalQueryParameters('/bookkeeping?series=A&page=2')).toBe('/bookkeeping?series=A&page=2')
    // Only a query parameter: a word "q=" in running text or a parameter ending in q is not one.
    expect(maskPersonalQueryParameters('faq=1 and q=2')).toBe('faq=1 and q=2')
    expect(maskPersonalQueryParameters('/x?faq=1')).toBe('/x?faq=1')
  })

  it('leaves a replay snapshot to the SDK and passes a missing event through', async () => {
    const { maskPersonalUrls } = await load()
    const snapshot = { uuid: 'u1', event: '$snapshot', properties: { $snapshot_data: [{ href: 'kept' }] } }
    expect(maskPersonalUrls(snapshot as never)).toBe(snapshot)
    expect(maskPersonalUrls(null)).toBeNull()
  })
})
