'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import {
  ArrowUpTrayIcon,
  BanknotesIcon,
  BuildingLibraryIcon,
  BuildingStorefrontIcon,
  CheckIcon,
  CreditCardIcon,
  EllipsisHorizontalIcon,
  EnvelopeIcon,
  ExclamationTriangleIcon,
  Square2StackIcon,
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { BankConnectDialog } from '@/components/bank-feed/BankConnectDialog'
import { OpenPaymentsConnectionRow } from '@/components/bank-feed/OpenPaymentsConnectionRows'
import { SignatoryLinkDialog, useSignatoryLinkFlow } from '@/components/bank-feed/SignatoryLinkDialog'
import { useBankConnectFlow } from '@/components/bank-feed/use-bank-connect-flow'
import { useBankConnectResume } from '@/components/bank-feed/use-bank-connect-resume'
import { useOpenPaymentsAvailability } from '@/components/bank-feed/use-open-payments-availability'
import { useOpenPaymentsConnections } from '@/components/bank-feed/use-open-payments-connections'
import { useBankSwitchCampaign } from '@/components/bank-feed/use-bank-switch-campaign'
import { replacedAccountContext } from '@/components/bank-feed/connection-kind'
import { usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { BANK_FILE_IMPORT_PATH, SWITCH_DEEP_LINK_PARAM } from '@/lib/bank-feed/switch-link'
import { bankCoveredByOpenPayments } from '@/lib/bank-feed/bank-coverage'
import { useFormat } from '@/lib/hooks/use-format'
import { useFeedConnector } from '@/lib/hooks/use-feed-connector'
import { bankLogoUrl } from '@/lib/cash-accounts/bank-logos'
import { PaymentProviderMark } from '@/components/payment-feeds/PaymentProviderMark'
import { ImgLogo, LogoTile } from '@/components/settings/ConnectionLogo'
import { collectionsEntryShown, useCollectionsAvailability } from '@/components/collections/collections-client'
import { GoogleMark } from '@/components/ui/provider-marks'
import { HelpPopover } from '@/components/ui/help-popover'
import { WhatsAppMark } from '@/components/extensions/general/WhatsAppMark'
import {
  BilloRow,
  KivraRow,
  useDigitalMailboxes,
  type DigitalMailboxRowFrameProps,
} from '@/components/inkorg/AddMailboxDialog'
import {
  fetchMailConnections,
  readsAutomatically,
  summarizeMailboxes,
  MAIL_SETTINGS_HREF,
  type MailboxSummary,
} from '@/components/extensions/general/mail-connections'
import {
  SettingsGroup,
  SettingsInput,
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
  SettingsSectionHeader,
} from '@/components/settings/SettingsRows'
import { copyInboxAddress, type AddressCopyState } from '@/components/extensions/general/inbox-address-copy'
import { useCompany, useInboxHref } from '@/contexts/CompanyContext'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { createClient } from '@/lib/supabase/client'
import { fetchPaymentsAvailability } from '@/components/payments/payments-client'
import { paymentsConnectionRow, type PaymentsConnectionRow } from '@/lib/payments/orders/connection-row'
import { isSelfHosted } from '@/lib/env/public-flags'
import { skvConnectionState, type SkvStatusLike } from '@/lib/notices/predicates'
import { peppolConnectionState } from '@/lib/invoices/peppol-access'
import { firstSentence } from '@/lib/settings/first-sentence'

/**
 * A provider's square mark filling the tile: the collections provider's from
 * Connect (lib/collections/provider-mark.ts), Kivra's and Billo's own app
 * icons. The children when there is none or it does not load.
 */
function ProviderMarkOr({ src, children }: { src: string | null; children: React.ReactNode }) {
  const [failed, setFailed] = useState(false)
  if (!src || failed) return <>{children}</>
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="" className="h-full w-full object-cover" onError={() => setFailed(true)} />
}

/**
 * The label of a connection row: mark, name, and the first sentence of the
 * row's help as one muted line under the name.
 *
 * This is the ONE place settings show help in the page flow (design
 * conventions 7 and 15 name the exception): Kopplingar is a catalogue people
 * choose from, and what a connection does is what its row is. Every other
 * settings row keeps its help behind the "?" through SettingsRow's `help`.
 * The "?" stays here only when the help has more than that first sentence,
 * and then opens the rest.
 */
function ConnectionLabel({ logo, name, help }: { logo: React.ReactNode; name: React.ReactNode; help: string }) {
  const { first, rest } = firstSentence(help)
  return (
    <span className="flex items-center gap-3">
      <LogoTile>{logo}</LogoTile>
      <span className="flex min-w-0 flex-col">
        <span className="flex items-center gap-2">
          {name}
          {rest ? <HelpPopover className="shrink-0">{rest}</HelpPopover> : null}
        </span>
        <SettingsRowNote>{first}</SettingsRowNote>
      </span>
    </span>
  )
}

/** Kivra's and Billo's app icons, the same files the Inkorg's doors wear (components/inkorg/door-icon.tsx). */
const DIGITAL_MAILBOX_LOGO = { kivra: '/logos/kivra.png', billo: '/logos/billo.png' } as const

/**
 * A Kivra or Billo row: the row "Lägg till brevlåda" in the Inkorg shows
 * (the state, the buttons, Billo's dialog and the sending switch are that
 * row's own), laid out as a connection row. The state sits beside the
 * buttons like on every row here; what only a mailbox has (Billo's scanning
 * address, a failed read, the sending switch) takes lines of its own under
 * them, the width of the control column.
 */
function DigitalMailboxConnectionRow({ door, status, connected = false, notes, extra, children }: DigitalMailboxRowFrameProps) {
  const t = useTranslations('settings_connections')
  const tInkorg = useTranslations('inkorg')
  return (
    <SettingsRow
      label={
        <ConnectionLabel
          logo={
            <ProviderMarkOr src={DIGITAL_MAILBOX_LOGO[door]}>
              <EnvelopeIcon className="h-4 w-4 text-foreground" aria-hidden="true" />
            </ProviderMarkOr>
          }
          name={tInkorg(`mailbox_${door}_name`)}
          help={tInkorg(`mailbox_${door}_body`)}
        />
      }
    >
      <div className={`min-w-0 flex-1 basis-0 text-xs ${connected ? 'text-foreground' : 'text-muted-foreground'}`}>
        {status ?? t('not_connected')}
      </div>
      <SettingsRowEnd>{children}</SettingsRowEnd>
      {notes ? <div className="basis-full text-xs text-muted-foreground">{notes}</div> : null}
      {extra ? <div className="basis-full">{extra}</div> : null}
    </SettingsRow>
  )
}

interface Status {
  bankName: string | null
  /** Null when the connections could not be read: unknown, never "not connected". */
  bankCount: number | null
  /** The caller's Skatteverket connection, as the settings panel and the agent's tool judge it; 'unknown' when /status could not be read. */
  skv: 'connected' | 'reconnect' | 'off' | 'unknown'
  /** Receiving published, sending access only, or neither: the Peppol page's own reading. */
  peppol: 'receiving' | 'sending' | 'off'
  /** Null when the mailboxes could not be read (the row then shows no state). */
  mail: MailboxSummary | null
  /** The company's mailboxes can be read automatically (mail-connections.ts, readsAutomatically): the row's help says so. */
  mailReadsAutomatically: boolean
  /** The connected POS venue(s); null when none. */
  pos: { label: string; attention: boolean } | null
  /** The connected spend platform(s); null when none, 'unknown' when they could not be read. */
  spend: { label: string; attention: boolean } | null | 'unknown'
  /** The connected payment provider(s); null when none, 'unknown' when they could not be read. */
  paymentFeeds: { label: string; provider: string; attention: boolean } | null | 'unknown'
}

/**
 * Kopplingar → Kopplingar: every connection that fetches or sends data
 * for the company, in one list. Until 2026-09-24 the bank sat under Verktyg,
 * the Skatteverket connection under Skatt, Peppol under Fakturering and
 * WhatsApp under Verktyg. Each row shows its state and links to the page that
 * manages it; those pages keep their own URLs because OAuth callbacks and
 * deep links land on them.
 */
export function ConnectionsSettingsContent() {
  const t = useTranslations('settings_connections')
  const locale = useLocale()
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')
  const { company, isSandbox, role, entitlementState } = useCompany()
  const inboxPageHref = useInboxHref()
  const companyId = company?.id ?? null
  // A switch starts on the account type the Enable Banking row read under (a sole trader's private one).
  const soleTrader = company ? usesPersonnummerAsOrgNumber(company.entity_type) : false
  const [status, setStatus] = useState<Status | null>(null)
  // Påminnelser och inkasso shows only where the installation offers it to
  // this company, or where a connection already exists.
  const collections = useCollectionsAvailability()
  const showCollections = collectionsEntryShown(collections)
  const collectionsState = collections?.connection?.state ?? null

  const hasBanking = ENABLED_EXTENSION_IDS.has('enable-banking') && !isSandbox
  // Bank reading through Open Payments: switched on per company. When it is,
  // the bank rows are per connection (Enable Banking rows offer the switch,
  // Open Payments rows their renewal) and Koppla bank opens the flow here.
  const openPayments = useOpenPaymentsAvailability()
  const opAvailable = openPayments.status === 'available' && !isSandbox
  // The new bank connection is for paying companies (lib/bank-feed/door.ts:
  // the seeded trial does not open it); a trial without a card is told how
  // to get it rather than shown nothing.
  const trialWithoutCard = openPayments.status === 'unavailable' && entitlementState === 'trial' && !isSandbox
  const bankFlow = useBankConnectFlow('connections')
  // The signatory link: a firmatecknare who holds the bank access signs the
  // consent from a link, without a login. Owners and admins send it (the
  // route and the table's policy say the same).
  const signatoryLink = useSignatoryLinkFlow()
  const canInvite = role === 'owner' || role === 'admin'
  const { canWrite, lockedTitle } = useViewerLock()
  const bankConnections = useOpenPaymentsConnections(opAvailable ? companyId : null)
  const [bankGeneration, setBankGeneration] = useState(0)
  // A second signatory arrives with ?bank_connect=<id> (the reminder link),
  // and a bank that signs on its own page sends the person back the same way:
  // open the flow at its BankID step, once, and drop the params. An agent's
  // connect link (?bank_connect=new&bic=...) opens the flow for a new
  // connection with that bank preselected from the loaded list.
  useBankConnectResume(bankFlow, opAvailable, openPayments.banks)
  // The switch campaign (Enable Banking to Open Payments before a deadline):
  // the deadline the switch intro names, and which Enable Banking rows still
  // wait, so their state line says "Byt senast" instead of "Ansluten".
  const switchCampaign = useBankSwitchCampaign()
  const { formatDateLong } = useFormat()
  const switchDeadline = switchCampaign.deadline
  const switchPassed = switchCampaign.progress?.campaign.passed ?? false
  const pendingSwitchIds = useMemo(
    () => new Set(switchCampaign.progress?.company?.pending.map((p) => p.connection_id) ?? []),
    [switchCampaign.progress],
  )
  // A nudge arrives with ?bank_connect_switch=<id> (the Att göra row, the
  // notice line, the campaign mails): once the rows and the campaign have
  // loaded, open Koppla banken in switch mode for that Enable Banking row,
  // once, and drop the param. An id no live row carries opens nothing.
  const searchParams = useSearchParams()
  const openBankFlow = bankFlow.open
  const switchId = searchParams.get(SWITCH_DEEP_LINK_PARAM)
  const switchHandled = useRef(false)
  const enableBankingRows = bankConnections.enableBanking
  const rowsLoaded = bankConnections.rows !== null
  const campaignLoaded = switchCampaign.loaded
  useEffect(() => {
    if (!opAvailable || !switchId || switchHandled.current || !rowsLoaded || !campaignLoaded) return
    const row = enableBankingRows.find((r) => r.id === switchId)
    const timer = setTimeout(() => {
      switchHandled.current = true
      if (row) openBankFlow('switch', { bank: { bic: '', name: row.bank_name ?? '' }, replaceConnectionId: row.id, context: replacedAccountContext(row, soleTrader), deadline: switchDeadline })
      const url = new URL(window.location.href)
      url.searchParams.delete(SWITCH_DEEP_LINK_PARAM)
      window.history.replaceState(window.history.state, '', url.pathname + url.search)
    }, 0)
    return () => clearTimeout(timer)
  }, [opAvailable, switchId, rowsLoaded, campaignLoaded, enableBankingRows, openBankFlow, switchDeadline, soleTrader])
  const hasSkatteverket = ENABLED_EXTENSION_IDS.has('skatteverket') && !isSandbox
  const hasWhatsApp = ENABLED_EXTENSION_IDS.has('whatsapp-inbox') && !isSandbox
  const hasMail = ENABLED_EXTENSION_IDS.has('mail') && !isSandbox
  // The inbox is open on every plan; only reading a document with AI needs the
  // AI capability (lib/entitlements/keys.ts).
  const hasInvoiceInbox = ENABLED_EXTENSION_IDS.has('invoice-inbox') && !isSandbox
  // Kivra and Billo deliver into the inbox, so they follow its gate. A row
  // shows once the read says this deployment receives from the provider for
  // this company (Accounted's credentials and the rollout).
  const digitalMailboxes = useDigitalMailboxes(hasInvoiceInbox)
  const offersKivra = digitalMailboxes.state.status === 'ready' && digitalMailboxes.state.providers.kivra.available.receive
  const offersBillo = digitalMailboxes.state.status === 'ready' && digitalMailboxes.state.providers.billo.available.receive
  const hasStripe = ENABLED_EXTENSION_IDS.has('stripe')
  const hasShopify = ENABLED_EXTENSION_IDS.has('shopify')
  const hasWooCommerce = ENABLED_EXTENSION_IDS.has('woocommerce')
  const hasZettle = ENABLED_EXTENSION_IDS.has('zettle')
  // Enabled on every hosted build but dormant without its key: the row shows
  // once the status says this installation can connect a store.
  const nyehandel = useFeedConnector('nyehandel', !isSandbox)

  useEffect(() => {
    if (!companyId) return
    let cancelled = false
    const supabase = createClient()
    // Best-effort readouts: a failed read shows the row without a state
    // rather than blocking the page.
    // Skatteverket sessions are per user (each user signs their own BankID
    // consent). The readout asks /status, the panel's own source, so a
    // stored but expired session reads as such instead of as Ansluten.
    const skvState: Promise<Status['skv']> = hasSkatteverket
      ? fetch('/api/extensions/ext/skatteverket/status').then(async (res) =>
          res.ok ? skvConnectionState((await res.json()) as SkvStatusLike) : 'unknown',
        )
      : Promise.resolve('off')
    Promise.allSettled([
      supabase
        .from('bank_connections')
        .select('bank_name')
        .eq('company_id', companyId)
        .eq('status', 'active'),
      skvState,
      fetch('/api/settings/peppol').then((res) => (res.ok ? res.json() : null)),
      hasMail ? fetchMailConnections() : Promise.resolve(null),
      supabase
        .from('pos_connections')
        .select('venue_name, provider_name, health')
        .eq('company_id', companyId)
        .eq('status', 'active'),
      supabase
        .from('spend_connections')
        .select('provider_name, provider_company_name, health')
        .eq('company_id', companyId)
        .eq('status', 'active'),
      supabase
        .from('payment_feed_connections')
        .select('provider_name, merchant_name, status, health')
        .eq('company_id', companyId)
        .in('status', ['active', 'reconnect_required']),
    ]).then(([bank, skv, peppol, mail, pos, spend, paymentFeeds]) => {
      if (cancelled) return
      // A failed read (rejected, or an error with no rows) is unknown: the row
      // must not offer Koppla to a company whose bank may be connected.
      const banks =
        bank.status === 'fulfilled' && !bank.value.error
          ? ((bank.value.data ?? []) as Array<{ bank_name: string | null }>)
          : null
      const peppolData =
        peppol.status === 'fulfilled'
          ? (peppol.value as {
              data?: { access?: { send_enabled: boolean } | null; registration?: { status?: string } | null }
            } | null)?.data
          : null
      setStatus({
        bankName: banks?.[0]?.bank_name ?? null,
        bankCount: banks ? banks.length : null,
        skv: skv.status === 'fulfilled' ? skv.value : 'unknown',
        peppol: peppolConnectionState(peppolData?.access, peppolData?.registration?.status),
        mail: mail.status === 'fulfilled' && mail.value ? summarizeMailboxes(mail.value) : null,
        mailReadsAutomatically: mail.status === 'fulfilled' && readsAutomatically(mail.value),
        pos: (() => {
          const venues = pos.status === 'fulfilled' ? ((pos.value.data ?? []) as Array<{ venue_name: string; provider_name: string; health: string }>) : []
          if (venues.length === 0) return null
          return {
            label: venues.length === 1 ? `${venues[0].venue_name} (${venues[0].provider_name})` : venues.map((v) => v.venue_name).join(', '),
            attention: venues.some((v) => v.health === 'action_required'),
          }
        })(),
        spend: (() => {
          // A failed read is unknown, as for the bank: the row must not offer Koppla to a company that may be connected.
          if (spend.status !== 'fulfilled' || spend.value.error) return 'unknown' as const
          const rows = (spend.value.data ?? []) as Array<{ provider_name: string; provider_company_name: string | null; health: string }>
          if (rows.length === 0) return null
          return {
            label: rows.map((r) => (r.provider_company_name ? `${r.provider_name} (${r.provider_company_name})` : r.provider_name)).join(', '),
            attention: rows.some((r) => r.health === 'action_required'),
          }
        })(),
        paymentFeeds: (() => {
          // A failed read is unknown, as for the bank: the row must not offer Koppla to a company that may be connected.
          if (paymentFeeds.status !== 'fulfilled' || paymentFeeds.value.error) return 'unknown' as const
          const rows = (paymentFeeds.value.data ?? []) as Array<{ provider_name: string; merchant_name: string | null; status: string; health: string }>
          if (rows.length === 0) return null
          return {
            label: rows.map((r) => (r.merchant_name ? `${r.provider_name} (${r.merchant_name})` : r.provider_name)).join(', '),
            provider: rows[0].provider_name,
            attention: rows.some((r) => r.status === 'reconnect_required' || r.health === 'action_required'),
          }
        })(),
      })
    })
    return () => {
      cancelled = true
    }
  }, [companyId, hasMail, hasSkatteverket, bankGeneration])

  // The document inbox address (crm#1174): until now it was shown only behind
  // the sources chip on the inbox page, so a person setting up a forwarding
  // rule from their own kvitto@ mailbox looked here and found nothing.
  // undefined while loading, null when the company has none yet (404), and
  // the row stays out when the install receives no email (configured: false)
  // or the address read failed.
  const [inboxAddress, setInboxAddress] = useState<string | null | undefined>(undefined)
  const [inboxAddressReadable, setInboxAddressReadable] = useState(true)
  useEffect(() => {
    if (!companyId || !hasInvoiceInbox) return
    let cancelled = false
    fetch('/api/extensions/ext/invoice-inbox/inbox/address')
      .then(async (res) => {
        if (cancelled) return
        if (res.ok) {
          const body = (await res.json()) as { data?: { address?: string | null; configured?: boolean } }
          if (cancelled) return
          if (body.data?.configured === false) setInboxAddressReadable(false)
          else setInboxAddress(body.data?.address ?? null)
          return
        }
        if (res.status === 404) setInboxAddress(null)
        else setInboxAddressReadable(false)
      })
      .catch(() => {
        if (!cancelled) setInboxAddressReadable(false)
      })
    return () => {
      cancelled = true
    }
  }, [companyId, hasInvoiceInbox])
  const [inboxCopyState, setInboxCopyState] = useState<AddressCopyState>('idle')
  async function handleCopyInboxAddress(address: string) {
    // The clipboard write is the first await, so the click's user activation
    // still holds when it runs.
    const next = await copyInboxAddress(address)
    setInboxCopyState(next)
    if (next === 'copied') setTimeout(() => setInboxCopyState('idle'), 2000)
  }

  // Bank payments answer in well under a second; the row must not wait for
  // the slowest of the other readouts (mail, Peppol) to appear. The row shows
  // where payments are open to the company, and stays, pointing at
  // Abonnemang, where a paid plan is all that is missing; every other answer
  // leaves it out (lib/payments/orders/connection-row.ts). Null while loading.
  const [bankPayments, setBankPayments] = useState<PaymentsConnectionRow | null>(null)
  useEffect(() => {
    if (!companyId) return
    let cancelled = false
    fetchPaymentsAvailability()
      .then((data) => {
        if (!cancelled) setBankPayments(paymentsConnectionRow(data, { selfHosted: isSelfHosted() }))
      })
      .catch(() => {
        if (!cancelled) setBankPayments(paymentsConnectionRow(null))
      })
    return () => {
      cancelled = true
    }
  }, [companyId])

  // Kortköp is offered once Accounted Connect lists a spend provider for this
  // company (the switch-on lives there, with the provider's credentials); a
  // company that already has a connection keeps the row whatever Connect says.
  const [spendOffered, setSpendOffered] = useState(false)
  useEffect(() => {
    if (!companyId) return
    let cancelled = false
    fetch('/api/spend/providers')
      .then(async (res) => {
        const json = (await res.json()) as { data?: { providers?: unknown[] } }
        if (!cancelled) setSpendOffered(res.ok && (json.data?.providers?.length ?? 0) > 0)
      })
      .catch(() => {
        if (!cancelled) setSpendOffered(false)
      })
    return () => {
      cancelled = true
    }
  }, [companyId])

  // Betaltjänster is offered once Accounted Connect lists a payment provider
  // for this company; a company that already has a connection keeps the row
  // whatever Connect says. The names say which, so a person sees theirs here.
  const [paymentFeedsOffered, setPaymentFeedsOffered] = useState<string[]>([])
  useEffect(() => {
    if (!companyId) return
    let cancelled = false
    fetch('/api/webshop-orders/payment-feeds/providers')
      .then(async (res) => {
        const json = (await res.json()) as { data?: { providers?: Array<{ displayName: string }> } }
        if (!cancelled) setPaymentFeedsOffered(res.ok ? (json.data?.providers ?? []).map((p) => p.displayName) : [])
      })
      .catch(() => {
        if (!cancelled) setPaymentFeedsOffered([])
      })
    return () => {
      cancelled = true
    }
  }, [companyId])

  const bankLogo = bankLogoUrl(status?.bankName)
  // The connected provider's mark; before that, the offered one's while there is only one to choose.
  const paymentFeedsMarkName =
    status?.paymentFeeds && status.paymentFeeds !== 'unknown'
      ? status.paymentFeeds.provider
      : paymentFeedsOffered.length === 1
        ? paymentFeedsOffered[0]
        : null

  function row(opts: {
    logo: React.ReactNode
    name: string
    help: string
    state?: string | null
    href: string
    /** null: the state is not read here, so the button just opens the page. */
    connected: boolean | null
    /** The state is an exception the person has to act on (ochre). */
    attention?: boolean
    /** Replaces the default link button (the bank rows carry their own actions). */
    actions?: React.ReactNode
    /** The label carries user data (a bank name) and is masked in session replays. */
    maskLabel?: boolean
  }) {
    return (
      <SettingsRow
        label={
          <ConnectionLabel
            logo={opts.logo}
            name={opts.maskLabel ? <span data-ph-mask="">{opts.name}</span> : opts.name}
            help={opts.help}
          />
        }
      >
        {opts.state ? (
          <SettingsRowNote fill className={opts.attention ? 'text-attn' : opts.connected ? 'text-foreground' : undefined}>
            {opts.state}
          </SettingsRowNote>
        ) : null}
        <SettingsRowEnd>
          {opts.actions ?? (
            <Button variant="outline" asChild>
              <Link href={opts.href}>{opts.connected === null ? t('open') : opts.connected ? t('manage') : t('connect')}</Link>
            </Button>
          )}
        </SettingsRowEnd>
      </SettingsRow>
    )
  }

  const bankLandmark = <BuildingLibraryIcon className="h-4 w-4 text-foreground" aria-hidden="true" />

  // The bank rows when Open Payments reads for this company: one row per
  // connection. An Enable Banking row offers the switch; an Open Payments row
  // its state and renewal; none at all offers Koppla bank.
  function openPaymentsBankRows() {
    const rows = bankConnections.rows ?? []
    if (rows.length === 0) {
      return row({
        logo: bankLandmark,
        name: t('bank'),
        help: t('bank_help'),
        state: t('not_connected'),
        href: '/settings/banking',
        connected: false,
        actions: (
          <>
            {hasBanking && (
              <Button variant="outline" asChild>
                <Link href="/settings/banking">{t('open')}</Link>
              </Button>
            )}
            <Button onClick={() => bankFlow.open('new')} disabled={!canWrite} title={lockedTitle}>
              {t('connect_bank')}
            </Button>
            {canInvite && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="icon" aria-label={t('more_actions')}>
                    <EllipsisHorizontalIcon className="h-[15px] w-[15px]" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => signatoryLink.open()}>{t('send_signatory_link')}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </>
        ),
      })
    }
    return (
      <>
        {bankConnections.enableBanking.map((connection) => {
          const logo = bankLogoUrl(connection.bank_name)
          // A row the campaign waits for says so in the one attention line;
          // past the deadline, that its feed has stopped. Once the old feed
          // has stopped, a bank the new provider does not reach offers the
          // file import instead of the switch (the campaign's own list,
          // lib/bank-feed/bank-coverage.ts), and an active row the campaign
          // no longer waits for already has its new connection: it says it
          // was replaced and offers neither. Before that, a bank the new
          // provider does not reach offers no switch either: it would end at
          // the bank's refusal after the BankID. While the campaign runs, its
          // row says the feed ends on the deadline and offers the file import.
          const stoppedFeed = Boolean(switchDeadline) && switchPassed
          const pendingSwitch = pendingSwitchIds.has(connection.id)
          const uncovered = !bankCoveredByOpenPayments(connection.bank_name)
          const uncoveredStopped = stoppedFeed && uncovered
          const uncoveredEnding = Boolean(switchDeadline) && !switchPassed && uncovered && connection.status === 'active'
          const replacedStopped = stoppedFeed && !uncoveredStopped && !pendingSwitch && connection.status === 'active'
          const state = uncoveredStopped
            ? t('switch_stopped_uncovered')
            : uncoveredEnding && switchDeadline
              ? t('switch_uncovered_by', { date: formatDateLong(switchDeadline) })
              : replacedStopped
                ? t('switch_replaced')
                : stoppedFeed
                  ? t('switch_stopped')
                  : pendingSwitch && switchDeadline
                    ? t('switch_by', { date: formatDateLong(switchDeadline) })
                    : connection.status === 'error'
                      ? t('sync_failed')
                      : t('connected')
          // One button per row and the rest behind its menu, so the state,
          // the button and the menu share one line in the control column and
          // every bank row ends on the same edge. With no switch or import to
          // offer, Hantera is the button.
          const primaryAction = uncoveredStopped || uncoveredEnding ? (
            <Button asChild>
              <Link href={BANK_FILE_IMPORT_PATH}><ArrowUpTrayIcon className="h-4 w-4" />{t('import_statements')}</Link>
            </Button>
          ) : replacedStopped || uncovered ? null : (
            <Button
              disabled={!canWrite}
              title={lockedTitle}
              onClick={() => bankFlow.open('switch', { bank: { bic: '', name: connection.bank_name ?? '' }, replaceConnectionId: connection.id, context: replacedAccountContext(connection, soleTrader), deadline: switchDeadline })}
            >
              {t('switch_connection')}
            </Button>
          )
          // The signatory link is the byrå's path, always in the menu.
          const offersSignatoryLink = canInvite && !uncovered
          return (
            <div key={connection.id}>
              {row({
                logo: logo ? <ImgLogo src={logo} /> : bankLandmark,
                name: connection.bank_name ?? t('bank'),
                maskLabel: true,
                help: t('bank_help'),
                state,
                href: '/settings/banking',
                connected: true,
                attention: pendingSwitch || uncoveredEnding || (stoppedFeed && !replacedStopped) || connection.status === 'error',
                actions: (
                  <>
                    {primaryAction ?? (
                      <Button variant="outline" asChild>
                        <Link href="/settings/banking">{t('manage')}</Link>
                      </Button>
                    )}
                    {(primaryAction || offersSignatoryLink) && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="outline" size="icon" aria-label={t('more_actions')}>
                            <EllipsisHorizontalIcon className="h-[15px] w-[15px]" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          {primaryAction && (
                            <DropdownMenuItem asChild>
                              <Link href="/settings/banking">{t('manage')}</Link>
                            </DropdownMenuItem>
                          )}
                          {offersSignatoryLink && (
                            <DropdownMenuItem onSelect={() => signatoryLink.open({ bank: { bic: null, name: connection.bank_name }, replaceConnectionId: connection.id })}>
                              {t('send_signatory_link')}
                            </DropdownMenuItem>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </>
                ),
              })}
            </div>
          )
        })}
        {bankConnections.openPayments.map((connection) => (
          <OpenPaymentsConnectionRow key={connection.id} connection={connection} flow={bankFlow} onChanged={bankConnections.refresh} />
        ))}
      </>
    )
  }

  const off = status ? t('not_connected') : null

  // Gmail shows once its read says there is something to offer: a mailbox,
  // or a company that may connect one. While Google's review keeps new
  // consents closed, a row whose button leads to a page with no connect
  // button is a dead end. A failed read still shows the row, stateless,
  // like every other row here.
  const mail = status?.mail ?? null
  const showMail = hasMail && status !== null && (mail === null || mail.available)
  const mailState = mail
    ? mail.needsReconnect.length > 0
      ? t('gmail_reconnect')
      : mail.active.length > 0
        ? t('gmail_connected', { count: mail.active.length })
        : off
    : null

  return (
    <div>
      <SettingsSectionHeader title={tNav('connections')} intro={tIntro('connections')} />

      {hasBanking || opAvailable || hasSkatteverket ? (
        <SettingsGroup label={t('group_bank_authorities')}>
          {opAvailable && bankConnections.rows !== null
            ? openPaymentsBankRows()
            : hasBanking &&
            row({
              logo: bankLogo ? <ImgLogo src={bankLogo} /> : <BuildingLibraryIcon className="h-4 w-4 text-foreground" aria-hidden="true" />,
              name: t('bank'),
              help: t('bank_help'),
              state: status
                ? status.bankCount === null
                  ? t('status_unknown')
                  : status.bankCount > 0
                    ? status.bankCount > 1
                      ? t('bank_connected_many', { bank: status.bankName ?? '', count: status.bankCount })
                      : t('bank_connected', { bank: status.bankName ?? '' })
                    : off
                : null,
              href: '/settings/banking',
              connected: status?.bankCount === null ? null : (status?.bankCount ?? 0) > 0,
              // A cardless trial with a bank connection: the new connection
              // (Open Payments) opens once a card is in,
              // so say so where the switch would be instead of hiding it.
              actions:
                trialWithoutCard && (status?.bankCount ?? 0) > 0 ? (
                  <>
                    <Button variant="outline" asChild>
                      <Link href="/settings/banking">{t('manage')}</Link>
                    </Button>
                    <Button variant="outline" asChild>
                      <Link href="/settings/billing">{t('bank_switch_add_card')}</Link>
                    </Button>
                  </>
                ) : undefined,
            })}
          {hasSkatteverket &&
            row({
              logo: <ImgLogo src="/logos/skatteverket_color.svg" />,
              name: t('skatteverket'),
              help: t('skatteverket_help'),
              state: status
                ? status.skv === 'connected'
                  ? t('connected')
                  : status.skv === 'reconnect'
                    ? t('skatteverket_reconnect')
                    : status.skv === 'unknown'
                      ? t('status_unknown')
                      : off
                : null,
              href: '/settings/skatteverket',
              connected: status?.skv === 'unknown' ? null : status?.skv === 'connected',
              attention: status?.skv === 'reconnect',
            })}
          {bankPayments === 'on' &&
            row({
              // Payments go from the connected bank: its logo where it has one.
              logo: bankLogo ? <ImgLogo src={bankLogo} /> : bankLandmark,
              name: t('bank_payments'),
              help: t('bank_payments_help'),
              href: '/settings/bank-payments',
              connected: null,
            })}
          {/* Not on yet because the company has no paid plan: the row stays
              so the feature can be found, says what switches it on and leads
              to Abonnemang, like the card prompt on the bank row above. Only
              the first sentence of the help: the rest describes the page the
              row opens once payments are on. */}
          {bankPayments === 'subscription' &&
            row({
              // Payments go from the connected bank: its logo where it has one.
              logo: bankLogo ? <ImgLogo src={bankLogo} /> : bankLandmark,
              name: t('bank_payments'),
              help: firstSentence(t('bank_payments_help')).first,
              state: t('bank_payments_requires_subscription'),
              href: '/settings/billing',
              connected: false,
              actions: (
                <Button variant="outline" asChild>
                  <Link href="/settings/billing">{t('bank_payments_add_card')}</Link>
                </Button>
              ),
            })}
        </SettingsGroup>
      ) : null}

      <SettingsGroup label={t('group_documents')}>
        {hasInvoiceInbox && inboxAddressReadable && inboxAddress !== undefined &&
          (inboxAddress ? (
            <SettingsRow
              label={
                <ConnectionLabel
                  logo={<EnvelopeIcon className="h-4 w-4 text-foreground" aria-hidden="true" />}
                  name={t('inbox_address')}
                  help={t('inbox_address_help')}
                />
              }
            >
              {/* Read-only, not disabled: selecting it by hand is the way
                  out when the clipboard refuses the write. */}
              <SettingsInput
                readOnly
                value={inboxAddress}
                aria-label={t('inbox_address')}
                onFocus={(e) => e.currentTarget.select()}
                data-ph-mask=""
                className="font-mono text-xs"
              />
              <SettingsRowEnd>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => { void handleCopyInboxAddress(inboxAddress) }}
                  aria-label={inboxCopyState === 'failed' ? t('inbox_address_copy_failed') : t('inbox_address_copy')}
                  title={inboxCopyState === 'failed' ? t('inbox_address_copy_failed') : t('inbox_address_copy')}
                >
                  {inboxCopyState === 'copied' ? (
                    <CheckIcon className="h-3.5 w-3.5 text-success" />
                  ) : inboxCopyState === 'failed' ? (
                    <ExclamationTriangleIcon className="h-3.5 w-3.5 text-attn" />
                  ) : (
                    <Square2StackIcon className="h-3.5 w-3.5" />
                  )}
                </Button>
                <Button variant="outline" asChild>
                  <Link href={inboxPageHref}>{t('open')}</Link>
                </Button>
              </SettingsRowEnd>
            </SettingsRow>
          ) : (
            row({
              logo: <EnvelopeIcon className="h-4 w-4 text-foreground" aria-hidden="true" />,
              name: t('inbox_address'),
              help: t('inbox_address_help'),
              state: t('inbox_address_off'),
              href: inboxPageHref,
              connected: false,
            })
          ))}
        {row({
          logo: <ImgLogo src="/logos/peppol.png" />,
          name: t('peppol'),
          help: t('peppol_help'),
          state: status ? { receiving: t('peppol_on'), sending: t('peppol_sending'), off }[status.peppol] : null,
          href: '/settings/peppol',
          connected: status ? status.peppol !== 'off' : false,
        })}
        {hasWhatsApp &&
          row({
            logo: <WhatsAppMark size={28} />,
            name: t('whatsapp'),
            help: t('whatsapp_help'),
            href: '/settings/whatsapp',
            connected: null,
          })}
        {showMail &&
          row({
            logo: <GoogleMark className="h-4 w-4" />,
            name: t('gmail'),
            help: t(status?.mailReadsAutomatically ? 'gmail_help_auto' : 'gmail_help'),
            state: mailState,
            href: MAIL_SETTINGS_HREF,
            connected: mail ? mail.active.length + mail.needsReconnect.length > 0 : null,
            attention: (mail?.needsReconnect.length ?? 0) > 0,
          })}
        {/* Connected here, in the row: Kivra and Billo have no settings page of their own. */}
        {offersBillo && <BilloRow {...digitalMailboxes.rowProps('billo')} Row={DigitalMailboxConnectionRow} connectVariant="outline" explained />}
        {offersKivra && <KivraRow {...digitalMailboxes.rowProps('kivra')} Row={DigitalMailboxConnectionRow} connectVariant="outline" refusalInRow explained />}
      </SettingsGroup>

      {!isSandbox || hasStripe || hasShopify || hasWooCommerce || nyehandel.configured || hasZettle || showCollections ? (
        <SettingsGroup label={t('group_payments_shop')}>
          {/* Kassasystem: core, not an extension (provider code runs in the Connect service). */}
          {!isSandbox &&
            row({
              logo: <BuildingStorefrontIcon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />,
              name: t('pos'),
              help: t('pos_help'),
              state: status?.pos ? (status.pos.attention ? t('pos_state_attention', { venue: status.pos.label }) : status.pos.label) : null,
              href: '/settings/pos',
              connected: status ? status.pos !== null : null,
              attention: status?.pos?.attention ?? false,
            })}
          {/* Kortköp: core, not an extension (provider code lives in Accounted Connect). */}
          {!isSandbox &&
            (spendOffered || (status?.spend && status.spend !== 'unknown')) &&
            row({
              logo: <CreditCardIcon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />,
              name: t('spend'),
              help: t('spend_help'),
              state:
                status?.spend && status.spend !== 'unknown'
                  ? status.spend.attention
                    ? t('spend_state_attention', { provider: status.spend.label })
                    : status.spend.label
                  : null,
              href: '/settings/spend',
              // Unknown while the connections cannot be read: Öppna, never Koppla.
              connected: status && status.spend !== 'unknown' ? status.spend !== null : null,
              attention: status?.spend && status.spend !== 'unknown' ? status.spend.attention : false,
            })}
          {/* Betaltjänster: core, not an extension (provider code lives in Accounted Connect). */}
          {!isSandbox &&
            (paymentFeedsOffered.length > 0 || (status?.paymentFeeds && status.paymentFeeds !== 'unknown')) &&
            row({
              logo: <PaymentProviderMark name={paymentFeedsMarkName} />,
              name: t('payment_feeds'),
              help:
                paymentFeedsOffered.length > 0
                  ? t('payment_feeds_help_named', { providers: new Intl.ListFormat(locale, { type: 'conjunction' }).format(paymentFeedsOffered) })
                  : t('payment_feeds_help'),
              state:
                status?.paymentFeeds && status.paymentFeeds !== 'unknown'
                  ? status.paymentFeeds.attention
                    ? t('payment_feeds_state_attention', { provider: status.paymentFeeds.label })
                    : status.paymentFeeds.label
                  : null,
              href: '/settings/payment-feeds',
              // Unknown while the connections cannot be read: Öppna, never Koppla.
              connected: status && status.paymentFeeds !== 'unknown' ? status.paymentFeeds !== null : null,
              attention: status?.paymentFeeds && status.paymentFeeds !== 'unknown' ? status.paymentFeeds.attention : false,
            })}
          {showCollections &&
            row({
              logo: (
                <ProviderMarkOr src={collections?.markUrl ?? null}>
                  <BanknotesIcon className="h-4 w-4 text-foreground" aria-hidden="true" />
                </ProviderMarkOr>
              ),
              name: t('collections'),
              help: t('collections_help'),
              state:
                collectionsState === 'active'
                  ? collections?.displayName
                    ? t('collections_active_with', { provider: collections.displayName })
                    : t('collections_active')
                  : collectionsState === 'connecting' || collectionsState === 'needs_setup'
                    ? t('collections_connecting')
                    : t('not_connected'),
              href: '/settings/collections',
              connected: collectionsState === 'active',
              attention:
                collectionsState === 'needs_setup' ||
                collections?.connection?.health === 'degraded' ||
                collections?.connection?.health === 'action_required',
            })}
          {hasStripe &&
            row({
              logo: <ImgLogo src="/logos/banks/stripe.png" />,
              name: t('stripe'),
              help: t('stripe_help'),
              href: '/import?mode=stripe',
              connected: null,
            })}
          {hasShopify &&
            row({
              logo: <ImgLogo src="/logos/shopify.svg" />,
              name: t('shopify'),
              help: t('shop_help'),
              href: '/import?mode=shopify',
              connected: null,
            })}
          {hasWooCommerce &&
            row({
              logo: <ImgLogo src="/logos/woocommerce.svg" />,
              name: t('woocommerce'),
              help: t('shop_help'),
              href: '/import?mode=woocommerce',
              connected: null,
            })}
          {nyehandel.configured &&
            row({
              logo: <ImgLogo src="/logos/nyehandel.png" />,
              name: t('nyehandel'),
              help: t('shop_help'),
              href: '/import?mode=nyehandel',
              connected: nyehandel.connected,
            })}
          {hasZettle &&
            row({
              logo: <ImgLogo src="/logos/zettle.svg" />,
              name: t('zettle'),
              help: t('zettle_help'),
              href: '/import?mode=zettle',
              connected: null,
            })}
        </SettingsGroup>
      ) : null}

      {opAvailable && (
        <>
          <BankConnectDialog
            flow={bankFlow}
            onConnected={() => {
              bankConnections.refresh()
              switchCampaign.refresh()
              setBankGeneration((g) => g + 1)
            }}
          />
          <SignatoryLinkDialog flow={signatoryLink} />
        </>
      )}
    </div>
  )
}
