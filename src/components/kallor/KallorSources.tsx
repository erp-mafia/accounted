'use client'

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import { useBankConnectFlow, type BankConnectFlow } from '@/components/bank-feed/use-bank-connect-flow'
import { useOpenPaymentsAvailability, type OpenPaymentsAvailabilityState } from '@/components/bank-feed/use-open-payments-availability'
import { useOpenPaymentsConnections, type BankConnectionRow } from '@/components/bank-feed/use-open-payments-connections'
import { useAiConnect } from '@/components/dashboard/AgentConnectMenu'
import { readsAutomatically, summarizeMailboxes } from '@/components/extensions/general/mail-connections'
import { useGmailConnect, type GmailConnect } from '@/components/extensions/general/use-gmail-connect'
import { useMailConnections, type MailConnections } from '@/components/extensions/general/use-mail-connections'
import { useReceiptHunt, type ReceiptHunt } from '@/components/extensions/general/use-receipt-hunt'
import { useDigitalMailboxes } from '@/components/inkorg/AddMailboxDialog'
import { useCompany } from '@/contexts/CompanyContext'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { fetchPaymentsAvailability } from '@/components/payments/payments-client'
import { paymentsConnectionRow, type PaymentsConnectionRow } from '@/lib/payments/orders/connection-row'
import { isSelfHosted } from '@/lib/env/public-flags'
import { useFeedConnector, type FeedConnectorState } from '@/lib/hooks/use-feed-connector'
import { peppolConnectionState } from '@/lib/invoices/peppol-access'
import { kallorGroups, type KallorFacts, type KallorGroup, type KallorGroupId } from '@/lib/kallor/sources'
import { skvConnectionState, type SkvStatusLike } from '@/lib/notices/predicates'
import { aiConnectionFromWire, type AiClient, type AiConnection } from '@/lib/onboarding/ai-clients'
import { createClient } from '@/lib/supabase/client'

/** The bank dialog, loaded when it is first opened. */
const BankConnectDialog = dynamic(() => import('@/components/bank-feed/BankConnectDialog').then((mod) => mod.BankConnectDialog), { ssr: false })

/** A connected kassa, spend platform or payment provider, as the Kopplingar rows read it. */
export interface ConnectedPlatform {
  /** The provider's name ("Svea", "Zettle"). */
  provider: string
  /** What the connection is called there: the venue, the merchant, the company at the provider. */
  label: string | null
  attention: boolean
}

export type PeppolState = 'receiving' | 'sending' | 'off'
export type SkvState = 'connected' | 'reconnect' | 'off' | 'unknown'

interface KallorSourcesValue {
  groups: KallorGroup[]
  /** The groups whose tiles are known: the others show their skeleton. */
  ready: Record<KallorGroupId, boolean>
  canWrite: boolean
  bank: { rows: BankConnectionRow[] | null; openPayments: OpenPaymentsAvailabilityState; flow: BankConnectFlow }
  mail: MailConnections
  gmail: GmailConnect
  /** Null on the first visit's card, which runs no search. */
  hunt: ReceiptHunt | null
  digital: ReturnType<typeof useDigitalMailboxes>
  peppol: PeppolState | null
  skv: SkvState | null
  /** Null when none is connected, undefined while it is read. */
  pos: ConnectedPlatform[] | undefined
  spend: ConnectedPlatform[] | undefined
  paymentFeeds: ConnectedPlatform[] | undefined
  /** Betalningar via banken's state (lib/payments/orders/connection-row.ts); undefined while read. */
  bankPayments: PaymentsConnectionRow | undefined
  /** The venues Connect lists for the company's organisation number, by kassasystem; [] when none or the read failed. */
  posVenues: readonly PosVenueSeen[]
  /** Whether Stripe, Zettle and the shops have an active connection; undefined while read, or when the read failed. */
  shops: Partial<Record<ShopTable, boolean>>
  nyehandel: FeedConnectorState
  ai: AiConnection | null
  connectAi: (client: AiClient) => void
}

const KallorSourcesContext = createContext<KallorSourcesValue | null>(null)

export function useKallorSources(): KallorSourcesValue {
  const value = useContext(KallorSourcesContext)
  if (!value) throw new Error('useKallorSources outside KallorSourcesProvider')
  return value
}

/** A venue a kassasystem holds under the company's organisation number, as Connect lists it. */
export interface PosVenueSeen {
  provider: string
  name: string
  /** This company has connected it already. */
  connected: boolean
  /** No other company holds it. */
  available: boolean
}

/** The sources that connect on their own page under Importera, by the table their connection is kept in. */
const SHOP_TABLES = {
  stripe: 'stripe_connections',
  zettle: 'zettle_connections',
  shopify: 'shopify_connections',
  woocommerce: 'woocommerce_connections',
} as const
export type ShopTable = keyof typeof SHOP_TABLES

/** Rows of one platform table, as Kopplingar reads them: the active ones, the provider and what the connection is called. */
function platforms(rows: Array<Record<string, unknown>> | null, label: (row: Record<string, unknown>) => string | null): ConnectedPlatform[] {
  return (rows ?? []).map((row) => ({
    provider: String(row.provider_name ?? ''),
    label: label(row),
    attention: row.health === 'action_required' || row.status === 'reconnect_required',
  }))
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

/**
 * The reads behind Källor, once per page, and the connect flows the tiles
 * share (the bank dialog, Gmail's dialog, the AI connector, the receipt
 * search). The reads are the ones the rows on Vägar in and Kopplingar make,
 * run side by side; a failed one leaves its tile without a state rather than
 * holding the page. `scope="first-run"` reads only what the Inkorg's
 * first-visit card offers.
 */
export function KallorSourcesProvider({ scope = 'all', children }: { scope?: 'all' | 'first-run'; children: ReactNode }) {
  const { company, isSandbox, role } = useCompany()
  const companyId = company?.id ?? null
  const all = scope === 'all'
  const canWrite = role !== 'viewer'

  const openPayments = useOpenPaymentsAvailability()
  const banking = !isSandbox && (ENABLED_EXTENSION_IDS.has('enable-banking') || openPayments.status === 'available')
  const bankConnections = useOpenPaymentsConnections(banking ? companyId : null)
  const bankFlow = useBankConnectFlow('banking')

  const hasMail = ENABLED_EXTENSION_IDS.has('mail') && !isSandbox
  const hasInbox = ENABLED_EXTENSION_IDS.has('invoice-inbox') && !isSandbox
  const hasSkatteverket = ENABLED_EXTENSION_IDS.has('skatteverket') && !isSandbox
  const mail = useMailConnections(hasMail)
  const gmail = useGmailConnect({ automatic: readsAutomatically(mail.view), onRefused: () => void mail.reload() })
  const hunt = useReceiptHunt(() => void mail.reload())
  const digital = useDigitalMailboxes(hasInbox, { companyMailbox: true })
  const nyehandel = useFeedConnector('nyehandel', !isSandbox && all)
  const aiConnect = useAiConnect()

  const [peppol, setPeppol] = useState<PeppolState | null>(null)
  const [skv, setSkv] = useState<SkvState | null>(null)
  const [ai, setAi] = useState<AiConnection | null>(null)
  const [pos, setPos] = useState<ConnectedPlatform[] | undefined>(undefined)
  const [spend, setSpend] = useState<ConnectedPlatform[] | undefined>(undefined)
  const [paymentFeeds, setPaymentFeeds] = useState<ConnectedPlatform[] | undefined>(undefined)
  const [spendOffered, setSpendOffered] = useState<boolean | null>(null)
  const [feedsOffered, setFeedsOffered] = useState<string[] | null>(null)
  const [shops, setShops] = useState<Partial<Record<ShopTable, boolean>>>({})
  const [posOffer, setPosOffer] = useState<{ providers: string[]; venues: PosVenueSeen[] } | null>(null)
  // Betalningar via banken, as its row on Kopplingar read it; undefined while read.
  const [bankPayments, setBankPayments] = useState<PaymentsConnectionRow | undefined>(undefined)

  useEffect(() => {
    if (!companyId) return
    let cancelled = false
    const json = (url: string) => fetch(url).then((res) => (res.ok ? res.json() : null))
    // Each read lands on its own: a slow one holds back only its tile.
    json('/api/settings/peppol')
      .then((body: { data?: { access?: { send_enabled: boolean } | null; registration?: { status?: string } | null } } | null) => {
        if (!cancelled && body?.data) setPeppol(peppolConnectionState(body.data.access, body.data.registration?.status))
      })
      .catch(() => {
        // The Peppol tile then shows no state and keeps its link to the Peppol page, which says what went wrong.
      })
    if (hasSkatteverket) {
      json('/api/extensions/ext/skatteverket/status')
        .then((body: SkvStatusLike | null) => {
          if (!cancelled) setSkv(body ? skvConnectionState(body) : 'unknown')
        })
        .catch(() => {
          if (!cancelled) setSkv('unknown')
        })
    }
    json('/api/ai/connections')
      .then((body: { data?: AiClient[]; agentConnected?: boolean } | null) => {
        if (!cancelled) setAi(aiConnectionFromWire(Array.isArray(body?.data) ? body.data : [], body?.agentConnected))
      })
      .catch(() => {
        // Unknown reads as none: the tiles then offer the connect, which the client answers if one exists.
        if (!cancelled) setAi(aiConnectionFromWire([], false))
      })
    return () => {
      cancelled = true
    }
  }, [companyId, hasSkatteverket])

  useEffect(() => {
    if (!companyId || !all || isSandbox) return
    let cancelled = false
    const supabase = createClient()
    const table = async (name: 'pos_connections' | 'spend_connections' | 'payment_feed_connections', columns: string, statuses: string[]) => {
      const { data, error } = await supabase.from(name).select(columns).eq('company_id', companyId).in('status', statuses)
      return error ? null : ((data ?? []) as unknown as Array<Record<string, unknown>>)
    }
    // A failed read is no connection to show; the tile keeps its link to the page that manages it.
    void table('pos_connections', 'venue_name, provider_name, health', ['active'])
      .then((rows) => !cancelled && setPos(platforms(rows, (row) => text(row.venue_name))))
      .catch(() => !cancelled && setPos([]))
    void table('spend_connections', 'provider_name, provider_company_name, health', ['active'])
      .then((rows) => !cancelled && setSpend(platforms(rows, (row) => text(row.provider_company_name))))
      .catch(() => !cancelled && setSpend([]))
    void table('payment_feed_connections', 'provider_name, merchant_name, status, health', ['active', 'reconnect_required'])
      .then((rows) => !cancelled && setPaymentFeeds(platforms(rows, (row) => text(row.merchant_name))))
      .catch(() => !cancelled && setPaymentFeeds([]))
    // Stripe, Zettle and the shops: an active connection is one the tile says is connected. A failed
    // read says nothing, and the tile keeps its link to the page that does.
    for (const [shop, name] of Object.entries(SHOP_TABLES) as Array<[ShopTable, (typeof SHOP_TABLES)[ShopTable]]>) {
      void supabase
        .from(name)
        .select('id')
        .eq('company_id', companyId)
        .eq('status', 'active')
        .limit(1)
        .then(({ data, error }) => {
          if (!cancelled && !error) setShops((known) => ({ ...known, [shop]: (data ?? []).length > 0 }))
        })
    }
    // What Accounted Connect offers this company: a spend platform, payment providers by name.
    fetch('/api/spend/providers')
      .then(async (res) => {
        const body = (await res.json()) as { data?: { providers?: unknown[] } }
        if (!cancelled) setSpendOffered(res.ok && (body.data?.providers?.length ?? 0) > 0)
      })
      .catch(() => !cancelled && setSpendOffered(false))
    // The kassasystem Connect offers, each by name (Heynow), and the venues it holds under the
    // company's organisation number. A failed read names none: the tile is then Kassasystem.
    fetch('/api/pos-sales/venues')
      .then(async (res) => {
        const body = (await res.json()) as { data?: { providers?: Array<{ displayName: string }>; venues?: Array<{ provider: { displayName: string }; name: string; connected: boolean; available: boolean }> } }
        if (cancelled) return
        if (!res.ok) return setPosOffer({ providers: [], venues: [] })
        setPosOffer({
          providers: (body.data?.providers ?? []).map((p) => p.displayName),
          venues: (body.data?.venues ?? []).map((v) => ({ provider: v.provider.displayName, name: v.name, connected: v.connected, available: v.available })),
        })
      })
      .catch(() => !cancelled && setPosOffer({ providers: [], venues: [] }))
    fetchPaymentsAvailability()
      .then((data) => !cancelled && setBankPayments(paymentsConnectionRow(data, { selfHosted: isSelfHosted() })))
      .catch(() => !cancelled && setBankPayments('hidden'))
    fetch('/api/webshop-orders/payment-feeds/providers')
      .then(async (res) => {
        const body = (await res.json()) as { data?: { providers?: Array<{ displayName: string }> } }
        if (!cancelled) setFeedsOffered(res.ok ? (body.data?.providers ?? []).map((p) => p.displayName) : [])
      })
      .catch(() => !cancelled && setFeedsOffered([]))
    return () => {
      cancelled = true
    }
  }, [companyId, all, isSandbox])

  const digitalReady = digital.state.status !== 'loading'
  const offers = (provider: 'kivra' | 'billo') => digital.state.status === 'ready' && digital.state.providers[provider].available.receive
  const summary = summarizeMailboxes(mail.view)

  const facts: KallorFacts = {
    sandbox: isSandbox,
    extensions: ENABLED_EXTENSION_IDS,
    openPayments: openPayments.status === 'available',
    bankConnections: banking ? bankConnections.rows : [],
    bankPayments: all ? bankPayments : 'hidden',
    mail: !hasMail || mail.loading ? null : mail.view ? { connections: mail.view.connections, canConnect: summary.canConnect, configured: mail.view.configured } : 'failed',
    digital: { kivra: offers('kivra'), billo: offers('billo') },
    nyehandel: nyehandel.configured,
    paymentFeeds: { offered: feedsOffered ?? [], connected: (paymentFeeds ?? []).map((p) => p.provider) },
    pos: { offered: posOffer?.providers ?? [], connected: (pos ?? []).map((p) => p.provider) },
    spend: Boolean(spendOffered) || (spend?.length ?? 0) > 0,
    ai,
  }
  const groups = kallorGroups(facts)
  const ready: Record<KallorGroupId, boolean> = {
    money: (!banking || (bankConnections.rows !== null && openPayments.status !== 'loading')) && (!all || isSandbox || (feedsOffered !== null && spendOffered !== null && posOffer !== null && paymentFeeds !== undefined && spend !== undefined && bankPayments !== undefined)),
    documents: (!hasMail || !mail.loading) && (!hasInbox || digitalReady),
    sales: true,
    authorities: ai !== null && (!hasSkatteverket || skv !== null),
  }

  const value: KallorSourcesValue = {
    groups,
    ready,
    canWrite,
    bank: { rows: bankConnections.rows, openPayments, flow: bankFlow },
    mail,
    gmail,
    hunt: all ? hunt : null,
    digital,
    peppol,
    skv,
    pos: all ? pos : [],
    spend: all ? spend : [],
    paymentFeeds: all ? paymentFeeds : [],
    bankPayments: all ? bankPayments : 'hidden',
    shops: all ? shops : {},
    posVenues: all ? (posOffer?.venues ?? []) : [],
    nyehandel,
    ai,
    connectAi: aiConnect.connect,
  }

  return (
    <KallorSourcesContext.Provider value={value}>
      {children}
      {gmail.dialog}
      {aiConnect.dialog}
      {bankFlow.isOpen ? <BankConnectDialog flow={bankFlow} onClosed={bankConnections.refresh} /> : null}
    </KallorSourcesContext.Provider>
  )
}
