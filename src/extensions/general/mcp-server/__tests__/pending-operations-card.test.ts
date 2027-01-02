/**
 * The approval card's own script, run as the client runs it: the list result
 * comes in, a person clicks, and every call the card makes is read. Where the
 * AI may not approve, the card never calls the AI's approve or reject tool,
 * whatever its own door answers, and a row that is not decided here is opened
 * in Accounted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DUPLICATE_CHECK_FAILED_WARNING } from '@/lib/transactions/duplicate-check-warning'
import { PENDING_OPERATIONS_HTML } from '../widgets/pending-operations'

interface Message {
  id?: number
  method: string
  params: { name?: string; arguments?: Record<string, unknown>; url?: string }
}

/** The card in a host: just the DOM its script touches, and the messages between the two. */
function openCard() {
  const script = PENDING_OPERATIONS_HTML.slice(
    PENDING_OPERATIONS_HTML.indexOf('<script>') + '<script>'.length,
    PENDING_OPERATIONS_HTML.lastIndexOf('</script>'),
  )
  const sent: Message[] = []
  const listeners: Array<(event: { data: unknown }) => void> = []
  const handlers = new Map<string, () => void>()
  let html = ''
  const content = {
    get innerHTML() {
      return html
    },
    set innerHTML(next: string) {
      html = next
      handlers.clear()
    },
  }
  const document = {
    documentElement: { classList: { add() {}, remove() {} } },
    getElementById: (id: string) => (id === 'content' ? content : { textContent: '' }),
    // Text written into an element and read back as HTML: how the script escapes.
    createElement: () => ({
      textContent: '',
      get innerHTML() {
        return this.textContent.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      },
    }),
    querySelectorAll: (selector: string) => {
      const name = /data-([a-z]+)/.exec(selector)![1]
      return [...html.matchAll(new RegExp(`data-${name}="(\\d+)"`, 'g'))].map(([, index]) => ({
        dataset: { [name]: index },
        addEventListener: (_event: string, run: () => void) => handlers.set(`${name}:${index}`, run),
      }))
    },
  }
  const window = {
    addEventListener: (_event: string, run: (event: { data: unknown }) => void) => listeners.push(run),
    parent: { postMessage: (message: Message) => sent.push(message) },
  }
  new Function('window', 'document', script)(window, document)

  const receive = async (data: Record<string, unknown>) => {
    for (const listener of listeners) listener({ data: { jsonrpc: '2.0', ...data } })
    // The card's promise chains, a few links long.
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }
  const calls = () => sent.filter((message) => message.method === 'tools/call').map((message) => message.params)
  return {
    html: () => html,
    calls,
    sent: (method: string) => sent.filter((message) => message.method === method),
    show: (structuredContent: unknown, view?: unknown) =>
      receive({
        method: 'ui/notifications/tool-result',
        params: { structuredContent, ...(view ? { _meta: { 'accounted/approval_view': view } } : {}) },
      }),
    click(button: 'approve' | 'reject' | 'open', row = 0) {
      const run = handlers.get(`${button}:${row}`)
      if (!run) throw new Error(`row ${row} has no ${button} button`)
      run()
    },
    has: (button: 'approve' | 'reject' | 'open', row = 0) => html.includes(`<button data-${button}="${row}"`) || html.includes(`data-${button}="${row}">`),
    /** The host's answer to the last request of a method. */
    answer: (method: string, message: { result?: unknown; error?: unknown }) => receive({ id: sent.filter((m) => m.method === method).at(-1)!.id, ...message }),
  }
}

const toolResult = (structuredContent: unknown, isError = false) => ({ result: { structuredContent, content: [], ...(isError ? { isError } : {}) } })
const refusal = (code: string, message_sv: string) => toolResult({ error: { code, message_sv } }, true)

const BOOKING = { id: 'op-1', operation_type: 'categorize_transaction', title: 'Kontera Telia', risk_level: 'low', preview_data: { lines: [] } }
const FILING = { id: 'op-2', operation_type: 'submit_vat_declaration', title: 'Lämna moms', risk_level: 'high', cannot_be_undone: true, preview_data: {} }
const LINKS = { 'op-1': 'https://app.example.test/oppna/c?next=1', 'op-2': 'https://app.example.test/oppna/c?next=2' }

const DOORS = ['gnubok_approve_from_view', 'gnubok_reject_from_view']

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('where the AI may not approve', () => {
  async function card() {
    const view = openCard()
    await view.show({ operations: [BOOKING, FILING].map((op) => ({ ...op })), can_approve: false }, { tokens: { 'op-1': 'token-1' }, links: LINKS })
    return view
  }

  it('the row a click decides has both buttons and is open; the other is opened in Accounted', async () => {
    const view = await card()
    expect([view.has('approve', 0), view.has('reject', 0), view.has('open', 0)]).toEqual([true, true, false])
    expect([view.has('approve', 1), view.has('reject', 1), view.has('open', 1)]).toEqual([false, false, true])
    expect(view.html()).toContain('preview-row')
    expect(view.html()).toContain('Öppna i Accounted')
    expect(view.html()).not.toContain('kan inte godkänna eller avvisa')
  })

  it.each([
    ['approve', DOORS[0], 'committed', 'Godkänd'],
    ['reject', DOORS[1], 'rejected', 'Avvisad'],
  ] as const)('a click on %s goes through the door of the card, with its token', async (button, door, status, shown) => {
    const view = await card()
    view.click(button)
    expect(view.calls()).toEqual([{ name: door, arguments: { view_token: 'token-1', operation_id: 'op-1' } }])
    await view.answer('tools/call', toolResult({ status, operation_id: 'op-1' }))
    expect(view.html()).toContain(shown)
    expect(view.calls()).toHaveLength(1)
  })

  const OUTCOMES: Array<[string, { result?: unknown; error?: unknown } | 'silence', string]> = [
    ['says that the card was open too long', refusal('VIEW_APPROVAL_UNAVAILABLE', 'Kortet har varit öppet för länge.'), 'Kortet har varit öppet för länge.'],
    ['says that the key lacks the scope', refusal('INSUFFICIENT_SCOPE', 'Nyckeln saknar behörighet.'), 'Nyckeln saknar behörighet.'],
    ['says that the proposal did not go through', toolResult({ status: 'failed', error: 'Perioden är låst.' }), 'Perioden är låst.'],
    ['answers something else', { result: {} }, ''],
    ['is not known to the client', { error: { code: -32601, message: 'Unknown tool' } }, 'Inget svar kom tillbaka.'],
    ['never answers', 'silence', 'Inget svar kom tillbaka.'],
  ]

  it.each(OUTCOMES.flatMap(([what, outcome, shown]) => (['approve', 'reject'] as const).map((button) => [button, what, outcome, shown] as const)))(
    'after a click on %s, a door that %s ends in Accounted and never in a call of the AI\'s own',
    async (button, _what, outcome, shown) => {
      const view = await card()
      view.click(button)
      if (outcome === 'silence') await vi.advanceTimersByTimeAsync(31_000)
      else await view.answer('tools/call', outcome)

      expect(view.calls()).toHaveLength(1)
      expect(DOORS).toContain(view.calls()[0].name)
      expect(view.html()).toContain(shown)
      expect([view.has('approve', 0), view.has('reject', 0), view.has('open', 0)]).toEqual([false, false, true])
    },
  )

  it('opens the proposal through the host, and says where it is when the host did not', async () => {
    const view = await card()
    view.click('open', 1)
    expect(view.sent('ui/open-link').map((message) => message.params)).toEqual([{ url: LINKS['op-2'] }])
    await view.answer('ui/open-link', { result: {} })
    expect(view.html()).not.toContain('Länken öppnades inte')
    view.click('open', 1)
    await view.answer('ui/open-link', { result: { isError: true } })
    expect(view.html()).toContain('Länken öppnades inte')
    expect(view.calls()).toEqual([])
  })

  it('a card that got no tokens says so and has no button that decides', async () => {
    const view = openCard()
    await view.show({ operations: [{ ...BOOKING }], can_approve: false }, { links: LINKS })
    expect(view.html()).toContain('kan inte godkänna eller avvisa')
    expect([view.has('approve'), view.has('reject'), view.has('open')]).toEqual([false, false, true])
    await view.show({ operations: [{ ...BOOKING }], can_approve: false })
    expect([view.has('approve'), view.has('reject'), view.has('open')]).toEqual([false, false, false])
    expect(view.html()).toContain('I Accounted')
  })
})

describe('where the AI may approve too', () => {
  async function card(tokens?: Record<string, string>) {
    const view = openCard()
    await view.show({ operations: [{ ...BOOKING }], can_approve: true }, tokens ? { tokens } : undefined)
    return view
  }

  it('a click goes through the door of the card, and falls back to the ordinary tool only when it is shut', async () => {
    const view = await card({ 'op-1': 'token-1' })
    view.click('approve')
    await view.answer('tools/call', refusal('VIEW_APPROVAL_UNAVAILABLE', 'stängd'))
    await view.answer('tools/call', toolResult({ status: 'committed' }))
    expect(view.calls()).toEqual([
      { name: 'gnubok_approve_from_view', arguments: { view_token: 'token-1', operation_id: 'op-1' } },
      { name: 'gnubok_approve_pending_operation', arguments: { operation_id: 'op-1' } },
    ])
    expect(view.html()).toContain('Godkänd')
  })

  it('an approval says what it left to look at, as the app does, and no warning that was on the card before it', async () => {
    const view = await card({ 'op-1': 'token-1' })
    view.click('approve')
    await view.answer('tools/call', toolResult({
      status: 'committed',
      data: { warnings: [DUPLICATE_CHECK_FAILED_WARNING, { code: 'CUSTOMER_VAT_MISSING', message_sv: 'Momsnummer saknas.', message_en: 'No VAT number.' }, null] },
    }))
    expect(view.html()).toContain('Godkänd')
    expect(view.html()).toContain(`<div class="warn-note">${DUPLICATE_CHECK_FAILED_WARNING.message_sv}</div>`)
    expect(view.html()).not.toContain('Momsnummer saknas.')
  })

  it('any other answer of the door stands, and the row keeps its buttons', async () => {
    const view = await card({ 'op-1': 'token-1' })
    view.click('approve')
    await view.answer('tools/call', toolResult({ status: 'failed', error: 'Perioden är låst.' }))
    expect(view.calls()).toHaveLength(1)
    expect([view.has('approve'), view.has('reject'), view.has('open')]).toEqual([true, true, false])
  })

  it('a proposal this connection may not read has no button that decides, and is opened in Accounted', async () => {
    const view = openCard()
    const held = { ...BOOKING, id: 'op-3', operation_type: 'set_run_salary', preview_data: { withheld: 'This is a payroll proposal' } }
    const links = { 'op-3': 'https://app.example.test/oppna/c?next=3' }
    await view.show({ operations: [{ ...BOOKING }, held], can_approve: true }, { tokens: { 'op-1': 'token-1' }, links })
    expect([view.has('approve', 0), view.has('reject', 0), view.has('open', 0)]).toEqual([true, true, false])
    expect([view.has('approve', 1), view.has('reject', 1), view.has('open', 1)]).toEqual([false, false, true])
    expect(view.html()).not.toContain('kan inte godkänna eller avvisa')
    view.click('open', 1)
    expect(view.sent('ui/open-link').map((message) => message.params)).toEqual([{ url: links['op-3'] }])
  })

  it('without a token the click uses the ordinary tools, and a no always does', async () => {
    const view = await card()
    view.click('approve')
    await view.answer('tools/call', toolResult({ status: 'failed', error: 'x' }))
    view.click('reject')
    expect(view.calls().map((call) => call.name)).toEqual(['gnubok_approve_pending_operation', 'gnubok_reject_pending_operation'])
  })
})
