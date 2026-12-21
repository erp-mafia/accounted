import { describe, expect, it } from 'vitest'
import {
  FIRST_RUN_MORE_LIMIT,
  firstRunDue,
  firstRunMore,
  firstRunProgress,
  kallorGroups,
  kallorSuggestion,
  type KallorFacts,
  type KallorGroupId,
} from '../sources'

const ALL_EXTENSIONS = new Set(['enable-banking', 'mail', 'invoice-inbox', 'whatsapp-inbox', 'skatteverket', 'stripe', 'shopify', 'woocommerce', 'zettle'])

function facts(overrides: Partial<KallorFacts> = {}): KallorFacts {
  return {
    sandbox: false,
    extensions: ALL_EXTENSIONS,
    openPayments: true,
    bankConnections: [],
    mail: { connections: [], canConnect: true, configured: true },
    digital: { kivra: true, billo: true },
    nyehandel: true,
    paymentFeeds: { offered: [], connected: [] },
    pos: { offered: [], connected: [] },
    spend: false,
    ai: { connected: false, clients: [] },
    ...overrides,
  }
}

function keys(input: KallorFacts, group: KallorGroupId): string[] {
  return kallorGroups(input).find((g) => g.id === group)?.tiles.map((tile) => tile.key) ?? []
}

describe('kallorGroups', () => {
  it('lays every offered source out in four groups, in a fixed order', () => {
    const input = facts()
    expect(kallorGroups(input).map((g) => g.id)).toEqual(['money', 'documents', 'sales', 'authorities'])
    expect(keys(input, 'money')).toEqual(['bank_connect', 'stripe', 'zettle', 'pos'])
    expect(keys(input, 'documents')).toEqual(['gmail_connect', 'intake', 'kivra', 'billo', 'peppol', 'whatsapp'])
    expect(keys(input, 'sales')).toEqual(['shopify', 'woocommerce', 'nyehandel'])
    expect(keys(input, 'authorities')).toEqual(['skatteverket', 'ai:claude', 'ai:chatgpt'])
  })

  it('leads with one tile per bank connection and offers another bank beside them', () => {
    const input = facts({ bankConnections: [{ id: 'b1' }, { id: 'b2' }] })
    expect(keys(input, 'money').slice(0, 3)).toEqual(['bank:b1', 'bank:b2', 'bank_connect'])
    const connect = kallorGroups(input)[0]!.tiles.find((tile) => tile.kind === 'bank_connect')
    expect(connect).toEqual({ kind: 'bank_connect', key: 'bank_connect', more: true })
  })

  it('never offers Koppla banken before the connections are read, and not where no bank can be connected', () => {
    expect(keys(facts({ bankConnections: null }), 'money')).not.toContain('bank_connect')
    expect(keys(facts({ openPayments: false, extensions: new Set(['mail']) }), 'money')).toEqual(['pos'])
    // Enable Banking alone still connects a bank.
    expect(keys(facts({ openPayments: false }), 'money')).toContain('bank_connect')
  })

  it('puts Betalningar via banken beside the banks where it is on or waits for a paid plan, and nowhere else', () => {
    expect(keys(facts({ bankPayments: 'on' }), 'money').slice(0, 2)).toEqual(['bank_connect', 'bank_payments'])
    expect(keys(facts({ bankPayments: 'subscription' }), 'money')).toContain('bank_payments')
    expect(keys(facts({ bankPayments: 'hidden' }), 'money')).not.toContain('bank_payments')
    expect(keys(facts({}), 'money')).not.toContain('bank_payments')
    expect(keys(facts({ sandbox: true, bankPayments: 'on' }), 'money')).toEqual([])
  })

  it('shows each connected mailbox, then Lägg till brevlåda where a new one may be connected', () => {
    const mail = { connections: [{ id: 'm1' }, { id: 'm2' }], canConnect: true, configured: true }
    expect(keys(facts({ mail }), 'documents').slice(0, 3)).toEqual(['mailbox:m1', 'mailbox:m2', 'mailbox_add'])
    expect(keys(facts({ mail: { ...mail, canConnect: false } }), 'documents').slice(0, 3)).toEqual(['mailbox:m1', 'mailbox:m2', 'intake'])
  })

  it('asks for Gmail by mail where it is closed, says when it could not be read, and waits while it is read', () => {
    expect(keys(facts({ mail: { connections: [], canConnect: false, configured: true } }), 'documents')[0]).toBe('gmail_request')
    expect(keys(facts({ mail: { connections: [], canConnect: false, configured: false } }), 'documents')[0]).toBe('intake')
    expect(keys(facts({ mail: 'failed' }), 'documents')[0]).toBe('gmail_unread')
    expect(keys(facts({ mail: null }), 'documents')[0]).toBe('intake')
  })

  it('connects nothing in the demo company: only Peppol and the AI stay', () => {
    const input = facts({ sandbox: true, bankConnections: [{ id: 'b1' }], spend: true, paymentFeeds: { offered: ['Svea'], connected: [] } })
    expect(keys(input, 'money')).toEqual([])
    expect(keys(input, 'documents')).toEqual(['kivra', 'billo', 'peppol'])
    expect(keys(input, 'authorities')).toEqual(['ai:claude', 'ai:chatgpt'])
  })

  it('shows Kivra and Billo only where they deliver, and leaves out the extensions this build lacks', () => {
    const input = facts({ digital: { kivra: false, billo: false }, extensions: new Set(['invoice-inbox']), nyehandel: false })
    expect(keys(input, 'documents')).toEqual(['intake', 'peppol'])
    expect(kallorGroups(input).map((g) => g.id)).not.toContain('sales')
  })

  it('names each kassasystem by its own name, connected first, and says Kassasystem only when none is named', () => {
    expect(keys(facts({ pos: { offered: ['Heynow'], connected: [] } }), 'money')).toEqual(['bank_connect', 'stripe', 'zettle', 'pos:heynow'])
    expect(keys(facts({ pos: { offered: ['heynow', 'Kassan'], connected: ['Heynow'] } }), 'money')).toEqual(['bank_connect', 'stripe', 'zettle', 'pos:heynow', 'pos:kassan'])
    expect(keys(facts({ pos: { offered: [], connected: [] } }), 'money')).toEqual(['bank_connect', 'stripe', 'zettle', 'pos'])
  })

  it('offers no upload tile: Ladda upp is the menu\'s own button', () => {
    expect(kallorGroups(facts()).flatMap((g) => g.tiles.map((tile) => tile.key))).not.toContain('upload')
  })

  it('names each payment provider once, the connected ones first', () => {
    const input = facts({ paymentFeeds: { offered: ['Svea', 'Qliro'], connected: ['qliro'] } })
    expect(keys(input, 'money')).toEqual(['bank_connect', 'stripe', 'zettle', 'pos', 'payment_feed:qliro', 'payment_feed:svea'])
  })

  it('adds the spend platform only when it is offered or connected', () => {
    expect(keys(facts({ spend: true }), 'money')).toContain('spend')
    expect(keys(facts(), 'money')).not.toContain('spend')
  })

  it('offers Claude and ChatGPT, shows another connected client, and one tile for an agent it cannot name', () => {
    expect(keys(facts({ ai: { connected: true, clients: ['grok'] } }), 'authorities')).toEqual(['skatteverket', 'ai:claude', 'ai:chatgpt', 'ai:grok'])
    expect(keys(facts({ ai: { connected: true, clients: [] } }), 'authorities')).toEqual(['skatteverket', 'ai_other'])
    expect(keys(facts({ ai: null }), 'authorities')).toEqual(['skatteverket', 'ai:claude', 'ai:chatgpt'])
  })
})

describe('kallorSuggestion', () => {
  it('suggests receiving e-invoices only to a company that sends and does not receive', () => {
    expect(kallorSuggestion({ peppol: 'sending', closed: false })).toBe('peppol_receive')
    expect(kallorSuggestion({ peppol: 'receiving', closed: false })).toBeNull()
    expect(kallorSuggestion({ peppol: 'off', closed: false })).toBeNull()
    expect(kallorSuggestion({ peppol: null, closed: false })).toBeNull()
    expect(kallorSuggestion({ peppol: 'sending', closed: true })).toBeNull()
  })
})

describe('the first visit in the Inkorg', () => {
  const base = { canWrite: true, sandbox: false, closed: false, hasBank: false, hasMailbox: false }

  it('shows while the bank or a mailbox is missing, until the person closes it', () => {
    expect(firstRunDue(base)).toBe(true)
    expect(firstRunDue({ ...base, hasBank: true })).toBe(true)
    expect(firstRunDue({ ...base, hasMailbox: true })).toBe(true)
    expect(firstRunDue({ ...base, hasBank: true, hasMailbox: true })).toBe(false)
    expect(firstRunDue({ ...base, closed: true })).toBe(false)
  })

  it('shows nothing before both facts are read, to a read-only member, or in the demo company', () => {
    expect(firstRunDue({ ...base, hasBank: null })).toBe(false)
    expect(firstRunDue({ ...base, hasMailbox: null })).toBe(false)
    expect(firstRunDue({ ...base, canWrite: false })).toBe(false)
    expect(firstRunDue({ ...base, sandbox: true })).toBe(false)
  })

  it('counts the bank and the mail as done; the third step is a choice', () => {
    expect(firstRunProgress({ hasBank: true, hasMailbox: false })).toEqual({ bank: true, mail: false, done: 1, of: 3 })
    expect(firstRunProgress({ hasBank: true, hasMailbox: true }).done).toBe(2)
  })

  it('offers the most relevant other sources the gallery holds, at most six', () => {
    const more = firstRunMore(kallorGroups(facts()))
    expect(more.map((tile) => tile.key)).toEqual(['kivra', 'peppol', 'skatteverket', 'ai:claude', 'stripe', 'shopify'])
    expect(more).toHaveLength(FIRST_RUN_MORE_LIMIT)
    // What the build lacks is skipped and the next one takes its place.
    const lean = firstRunMore(kallorGroups(facts({ digital: { kivra: false, billo: false }, extensions: new Set(['invoice-inbox', 'whatsapp-inbox']) })))
    expect(lean.map((tile) => tile.key)).toEqual(['peppol', 'ai:claude', 'whatsapp', 'nyehandel', 'ai:chatgpt'])
  })
})
