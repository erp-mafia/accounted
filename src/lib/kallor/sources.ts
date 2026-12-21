import type { AiClient } from '@/lib/onboarding/ai-clients'

/**
 * Källor: every way money and underlag come into the company, as one
 * gallery of logo tiles in four groups (components/kallor/KallorGallery).
 * This module decides which tiles show, in which group and in which order,
 * from facts the page has read; each tile then runs the action its row on
 * Vägar in or Kopplingar runs. The gates are those rows' gates: a source
 * shows only where this deployment offers it, and a demo company connects
 * nothing.
 *
 * The order is fixed per group, never by state: a tile does not move when a
 * read comes in or a connection is made. Sources with one tile per
 * connection (the banks, the mailboxes) lead their group, since each of
 * those is connected by definition.
 */

export type KallorGroupId = 'money' | 'documents' | 'sales' | 'authorities'

/** The sources with one tile, keyed by their kind. */
export type KallorSingleKind =
  /** Betalningar via banken: paying supplier invoices from the company's own account. */
  | 'bank_payments'
  | 'stripe'
  | 'zettle'
  | 'pos'
  | 'spend'
  /** Koppla Gmail: no mailbox yet. */
  | 'gmail_connect'
  /** Lägg till brevlåda, beside the connected ones. */
  | 'mailbox_add'
  /** Gmail is closed for the company: the mail that asks us to open it. */
  | 'gmail_request'
  /** The mailboxes could not be read. */
  | 'gmail_unread'
  | 'intake'
  | 'kivra'
  | 'billo'
  | 'peppol'
  | 'whatsapp'
  | 'shopify'
  | 'woocommerce'
  | 'nyehandel'
  | 'skatteverket'
  /** An agent is connected that is none of the clients we can name. */
  | 'ai_other'

export type KallorTile =
  /** One live bank connection. */
  | { kind: 'bank'; key: string; connectionId: string }
  /** Koppla banken, or Lägg till bank beside the connected ones (`more`). */
  | { kind: 'bank_connect'; key: string; more: boolean }
  /** One payment provider through Accounted Connect (Svea, Qliro), offered or connected. */
  | { kind: 'payment_feed'; key: string; provider: string }
  /** One kassasystem through Accounted Connect (Heynow), offered or connected. */
  | { kind: 'pos_provider'; key: string; provider: string }
  /** One connected mailbox. */
  | { kind: 'mailbox'; key: string; connectionId: string }
  /** The person's AI client. */
  | { kind: 'ai'; key: string; client: AiClient }
  | { kind: KallorSingleKind; key: string }

export interface KallorGroup {
  id: KallorGroupId
  tiles: KallorTile[]
}

/** What the gallery is decided from; the readers live in the page. */
export interface KallorFacts {
  /** The demo company a visitor tries the app in: it connects nothing. */
  sandbox: boolean
  /** The extensions this build enables (ENABLED_EXTENSION_IDS). */
  extensions: ReadonlySet<string>
  /** Open Payments reads banks for this company. */
  openPayments: boolean
  /** The company's live bank connections; null until read. */
  bankConnections: ReadonlyArray<{ id: string }> | null
  /**
   * Betalningar via banken (lib/payments/orders/connection-row.ts): 'on' where
   * payments are open to the company, 'subscription' where a paid plan is all
   * that is missing, 'hidden' or undefined otherwise.
   */
  bankPayments?: 'on' | 'subscription' | 'hidden'
  /**
   * The company's mailboxes (mail-connections.ts); null while they are read,
   * 'failed' when the read failed.
   */
  mail: { connections: ReadonlyArray<{ id: string }>; canConnect: boolean; configured: boolean } | null | 'failed'
  /** Kivra and Billo deliver to this company (the digital mailboxes' read). */
  digital: { kivra: boolean; billo: boolean }
  /** Nyehandel can connect a store here (its status says configured). */
  nyehandel: boolean
  /** Payment providers Connect offers this company, and those it has connected, by name. */
  paymentFeeds: { offered: readonly string[]; connected: readonly string[] }
  /**
   * Kassasystem Connect offers this company, and those it has connected, by
   * name. None known (the read failed, or Connect names none): one tile,
   * Kassasystem, that opens the page which says why.
   */
  pos: { offered: readonly string[]; connected: readonly string[] }
  /** A spend platform is offered or connected. */
  spend: boolean
  /** The person's AI connection; null until read. */
  ai: { connected: boolean; clients: readonly AiClient[] } | null
}

/** The clients the gallery always offers, in this order; another one shows once it is connected. */
const OFFERED_AI_CLIENTS: readonly AiClient[] = ['claude', 'chatgpt']

/** Names, connected first, each once whatever its case. */
function namedOnce(connected: readonly string[], offered: readonly string[]): string[] {
  const names = [...connected]
  for (const name of offered) if (!names.some((n) => n.toLowerCase() === name.toLowerCase())) names.push(name)
  return names
}

function single(kind: KallorSingleKind): KallorTile {
  return { kind, key: kind }
}

function moneyTiles(facts: KallorFacts): KallorTile[] {
  if (facts.sandbox) return []
  const tiles: KallorTile[] = []
  const banking = facts.openPayments || facts.extensions.has('enable-banking')
  if (banking) {
    const connections = facts.bankConnections ?? []
    for (const connection of connections) tiles.push({ kind: 'bank', key: `bank:${connection.id}`, connectionId: connection.id })
    // Until the connections are read, Koppla banken waits: it must never be offered to a connected company as its first word.
    if (facts.bankConnections !== null) tiles.push({ kind: 'bank_connect', key: 'bank_connect', more: connections.length > 0 })
  }
  // Paying from the bank sits beside the banks it pays from, whether or not a bank is read here.
  if (facts.bankPayments === 'on' || facts.bankPayments === 'subscription') tiles.push(single('bank_payments'))
  if (facts.extensions.has('stripe')) tiles.push(single('stripe'))
  if (facts.extensions.has('zettle')) tiles.push(single('zettle'))
  // Each kassasystem by its own name, as the payment providers are, so Heynow is never behind a word.
  const posProviders = namedOnce(facts.pos.connected, facts.pos.offered)
  if (posProviders.length === 0) tiles.push(single('pos'))
  for (const provider of posProviders) tiles.push({ kind: 'pos_provider', key: `pos:${provider.toLowerCase()}`, provider })
  for (const provider of namedOnce(facts.paymentFeeds.connected, facts.paymentFeeds.offered)) tiles.push({ kind: 'payment_feed', key: `payment_feed:${provider.toLowerCase()}`, provider })
  if (facts.spend) tiles.push(single('spend'))
  return tiles
}

function documentTiles(facts: KallorFacts): KallorTile[] {
  const tiles: KallorTile[] = []
  const inbox = facts.extensions.has('invoice-inbox') && !facts.sandbox
  if (facts.extensions.has('mail') && !facts.sandbox && facts.mail !== null) {
    if (facts.mail === 'failed') tiles.push(single('gmail_unread'))
    else if (facts.mail.connections.length > 0) {
      for (const connection of facts.mail.connections) tiles.push({ kind: 'mailbox', key: `mailbox:${connection.id}`, connectionId: connection.id })
      if (facts.mail.canConnect) tiles.push(single('mailbox_add'))
    } else if (facts.mail.canConnect) tiles.push(single('gmail_connect'))
    else if (facts.mail.configured) tiles.push(single('gmail_request'))
  }
  if (inbox) tiles.push(single('intake'))
  if (facts.digital.kivra) tiles.push(single('kivra'))
  if (facts.digital.billo) tiles.push(single('billo'))
  tiles.push(single('peppol'))
  if (facts.extensions.has('whatsapp-inbox') && !facts.sandbox) tiles.push(single('whatsapp'))
  // Ladda upp is no source to connect: it is the menu's own button, beside every page of Att göra.
  return tiles
}

function salesTiles(facts: KallorFacts): KallorTile[] {
  const tiles: KallorTile[] = []
  if (facts.extensions.has('shopify')) tiles.push(single('shopify'))
  if (facts.extensions.has('woocommerce')) tiles.push(single('woocommerce'))
  if (facts.nyehandel) tiles.push(single('nyehandel'))
  return tiles
}

function authorityTiles(facts: KallorFacts): KallorTile[] {
  const tiles: KallorTile[] = []
  if (facts.extensions.has('skatteverket') && !facts.sandbox) tiles.push(single('skatteverket'))
  const connected = facts.ai?.clients ?? []
  if (facts.ai?.connected && connected.length === 0) {
    tiles.push(single('ai_other'))
    return tiles
  }
  const clients = [...OFFERED_AI_CLIENTS, ...connected.filter((client) => !OFFERED_AI_CLIENTS.includes(client))]
  for (const client of clients) tiles.push({ kind: 'ai', key: `ai:${client}`, client })
  return tiles
}

/** The gallery's groups, each with its tiles in their fixed order; a group with none is left out. */
export function kallorGroups(facts: KallorFacts): KallorGroup[] {
  const groups: KallorGroup[] = [
    { id: 'money', tiles: moneyTiles(facts) },
    { id: 'documents', tiles: documentTiles(facts) },
    { id: 'sales', tiles: salesTiles(facts) },
    { id: 'authorities', tiles: authorityTiles(facts) },
  ]
  return groups.filter((group) => group.tiles.length > 0)
}

/**
 * The one suggestion the page may show over the gallery, from a fact it
 * already read and that is certainly true; null when there is none. Today
 * one: the company sends e-invoices through Peppol and does not receive
 * them, so its suppliers' e-invoices could come straight in.
 */
export type KallorSuggestion = 'peppol_receive'

export function kallorSuggestion({ peppol, closed }: { peppol: 'receiving' | 'sending' | 'off' | null; closed: boolean }): KallorSuggestion | null {
  if (closed) return null
  return peppol === 'sending' ? 'peppol_receive' : null
}

/**
 * The first visit in the Inkorg: a card that asks for the bank, the mail and
 * the rest, shown to a person who may connect things while the company lacks
 * a bank connection or a mailbox, until they close it. Unknown facts show
 * nothing: a card that appears and then goes is worse than one a moment late.
 */
export interface FirstRunInput {
  canWrite: boolean
  sandbox: boolean
  /** This person closed the card for this company (ui_state.kallor_intro_closed). */
  closed: boolean
  /** Null until read. */
  hasBank: boolean | null
  /** Null until read. */
  hasMailbox: boolean | null
}

export function firstRunDue({ canWrite, sandbox, closed, hasBank, hasMailbox }: FirstRunInput): boolean {
  if (!canWrite || sandbox || closed) return false
  if (hasBank === null || hasMailbox === null) return false
  return !hasBank || !hasMailbox
}

/** The card's three steps, and how many are done. The third is never done: it is a choice. */
export function firstRunProgress({ hasBank, hasMailbox }: { hasBank: boolean; hasMailbox: boolean }): { bank: boolean; mail: boolean; done: number; of: number } {
  return { bank: hasBank, mail: hasMailbox, done: (hasBank ? 1 : 0) + (hasMailbox ? 1 : 0), of: 3 }
}

/**
 * What the card's third step offers, most relevant first: the sources that
 * bring the most underlag and money for the least effort. The bank, the
 * mailboxes and the intake address have steps of their own.
 */
const FIRST_RUN_ORDER: readonly string[] = [
  'kivra',
  'peppol',
  'skatteverket',
  'ai:claude',
  'stripe',
  'shopify',
  'whatsapp',
  'billo',
  'zettle',
  'woocommerce',
  'nyehandel',
  'ai:chatgpt',
]

export const FIRST_RUN_MORE_LIMIT = 6

export function firstRunMore(groups: readonly KallorGroup[], limit = FIRST_RUN_MORE_LIMIT): KallorTile[] {
  const byKey = new Map(groups.flatMap((group) => group.tiles).map((tile) => [tile.key, tile]))
  return FIRST_RUN_ORDER.map((key) => byKey.get(key)).filter((tile): tile is KallorTile => tile !== undefined).slice(0, limit)
}
