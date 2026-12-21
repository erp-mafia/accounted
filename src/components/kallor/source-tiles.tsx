'use client'

import Link from 'next/link'
import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { ArrowUpTrayIcon, BuildingLibraryIcon, BuildingStorefrontIcon, CpuChipIcon, CreditCardIcon } from '@/components/icons'
import { connectionRowState } from '@/components/bank-feed/connection-kind'
import { BilloRow, IntakeAddressRow, KivraRow, WhatsAppRow } from '@/components/inkorg/AddMailboxDialog'
import { useDoorName } from '@/components/inkorg/door-icon'
import { useInboxUpload } from '@/components/inkorg/UploadButton'
import { Button } from '@/components/ui/button'
import { useFormat } from '@/lib/hooks/use-format'
import { bankLogoUrl } from '@/lib/cash-accounts/bank-logos'
import { POPULAR_BANKS } from '@/lib/cash-accounts/popular-banks'
import type { KallorTile } from '@/lib/kallor/sources'
import { AI_CLIENTS, type AiClient } from '@/lib/onboarding/ai-clients'
import { useKallorSources, type ConnectedPlatform } from './KallorSources'
import { GmailConnectTile, GmailRequestTile, GmailUnreadTile, MailboxTile } from './MailboxTiles'
import { DigitalTileFrame, DoorTileFrame, SourceTile, TileFrameOptionsProvider, type SourceLogoSpec } from './SourceTile'

/** Where a connected agent is managed. */
const AGENTS_HREF = '/settings/api'

/** One tile of the gallery or the first visit's card, by its kind (lib/kallor/sources.ts). */
export function KallorTileFor({ tile, compact = false }: { tile: KallorTile; compact?: boolean }) {
  switch (tile.kind) {
    case 'bank':
      return <BankConnectionTile connectionId={tile.connectionId} compact={compact} />
    case 'bank_connect':
      return <BankConnectTile more={tile.more} compact={compact} />
    case 'payment_feed':
      return <PaymentFeedTile provider={tile.provider} compact={compact} />
    case 'mailbox':
      return <MailboxTile connectionId={tile.connectionId} compact={compact} />
    case 'ai':
      return <AiTile client={tile.client} compact={compact} />
    case 'gmail_connect':
      return <GmailConnectTile compact={compact} />
    case 'mailbox_add':
      return <GmailConnectTile another compact={compact} />
    case 'gmail_request':
      return <GmailRequestTile compact={compact} />
    case 'gmail_unread':
      return <GmailUnreadTile />
    case 'intake':
      return <IntakeTile />
    case 'kivra':
    case 'billo':
      return <DigitalMailboxTile provider={tile.kind} compact={compact} />
    case 'whatsapp':
      return <WhatsAppTile compact={compact} />
    case 'peppol':
      return <PeppolTile compact={compact} />
    case 'upload':
      return <UploadTile compact={compact} />
    case 'pos':
      return <PlatformTile kind="pos" compact={compact} />
    case 'spend':
      return <PlatformTile kind="spend" compact={compact} />
    case 'skatteverket':
      return <SkatteverketTile compact={compact} />
    case 'ai_other':
      return <AiOtherTile compact={compact} />
    case 'stripe':
    case 'zettle':
    case 'shopify':
    case 'woocommerce':
    case 'nyehandel':
      return <ShopTile kind={tile.kind} compact={compact} />
  }
}

/** A tile whose action opens the page that manages the source, as its Kopplingar row did. */
function LinkAction({ href, label }: { href: string; label: string }) {
  return (
    <Button asChild variant="row">
      <Link href={href}>{label}</Link>
    </Button>
  )
}

/** A bank's wordmark where the app has one (POPULAR_BANKS), the bank glyph otherwise: never a favicon. */
function bankLogo(bankName: string | null): SourceLogoSpec {
  const icon = bankLogoUrl(bankName)
  const popular = icon ? POPULAR_BANKS.find((bank) => bank.logo === icon.replace('/logos/banks/', '/logos/banks/wordmarks/')) : undefined
  return popular ? { wordmark: popular.logo, height: popular.height } : { glyph: BuildingLibraryIcon }
}

/**
 * One live bank connection: its bank, where it stands (the same reading as
 * its row on Kopplingar, connectionRowState), and Hantera to the bank page,
 * where it is renewed, switched or removed.
 */
function BankConnectionTile({ connectionId, compact }: { connectionId: string; compact: boolean }) {
  const t = useTranslations('kallor')
  const tConn = useTranslations('settings_connections')
  const { formatDateLong } = useFormat()
  const { bank } = useKallorSources()
  const [now] = useState(() => Date.now())
  const row = bank.rows?.find((r) => r.id === connectionId)
  if (!row) return null
  const state = connectionRowState(row.status, row.consent_expires, now)
  const line =
    state.kind === 'choose_accounts'
      ? tConn('op_choose_accounts')
      : state.kind === 'sync_failed'
        ? tConn('sync_failed')
        : state.kind === 'ended'
          ? tConn('op_ended')
          : state.kind === 'active'
            ? tConn('op_active_until', { date: formatDateLong(state.until) })
            : state.kind === 'renew_by'
              ? tConn('op_renew_by', { date: formatDateLong(state.until) })
              : state.kind === 'expired'
                ? tConn('op_expired')
                : tConn('op_active')
  const attention = state.kind !== 'active' && state.kind !== 'unknown'
  return (
    <SourceTile
      logo={bankLogo(row.bank_name)}
      name={row.bank_name ?? t('bank_name')}
      maskName
      line={line}
      attention={attention}
      connected={!attention}
      compact={compact}
      actions={<LinkAction href="/settings/banking" label={t('manage')} />}
    />
  )
}

/**
 * Koppla banken, or Lägg till bank beside the connected ones: the BankID
 * dialog where Open Payments reads banks for the company (as Kopplingar's
 * Koppla bank), the bank page otherwise.
 */
function BankConnectTile({ more, compact }: { more: boolean; compact: boolean }) {
  const t = useTranslations('kallor')
  const { bank, canWrite } = useKallorSources()
  const inPlace = bank.openPayments.status === 'available'
  const label = more ? t('bank_more_action') : t('connect')
  return (
    <SourceTile
      logo={{ glyph: BuildingLibraryIcon }}
      name={more ? t('bank_more_name') : t('bank_name')}
      line={more ? t('bank_more_line') : t('bank_line')}
      compact={compact}
      actions={
        inPlace ? (
          <Button type="button" variant="row" disabled={!canWrite} onClick={() => bank.flow.open('new')}>
            {label}
          </Button>
        ) : (
          <LinkAction href="/settings/banking" label={label} />
        )
      }
    />
  )
}

/** A connected platform's state, as its Kopplingar row says it: the name there, or that it needs the person. */
function platformLine(connected: ConnectedPlatform[], attentionText: (provider: string) => string): { line: string | null; attention: boolean } {
  if (connected.length === 0) return { line: null, attention: false }
  const attention = connected.some((p) => p.attention)
  const label = connected.map((p) => p.label ?? p.provider).join(', ')
  return { line: attention ? attentionText(label) : label, attention }
}

/** One payment provider through Accounted Connect: its logo, and the page where it is connected (Betaltjänster). */
function PaymentFeedTile({ provider, compact }: { provider: string; compact: boolean }) {
  const t = useTranslations('kallor')
  const tConn = useTranslations('settings_connections')
  const { paymentFeeds } = useKallorSources()
  const mine = (paymentFeeds ?? []).filter((p) => p.provider.toLowerCase() === provider.toLowerCase())
  const { line, attention } = platformLine(mine, (label) => tConn('payment_feeds_state_attention', { provider: label }))
  const connected = mine.length > 0
  return (
    <SourceTile
      logo={{ brand: provider, src: bankLogoUrl(provider) ?? undefined }}
      name={provider}
      line={line ?? t('payment_feed_line')}
      attention={attention}
      connected={connected && !attention}
      compact={compact}
      actions={<LinkAction href="/settings/payment-feeds" label={connected ? t('manage') : t('connect')} />}
    />
  )
}

/** Kassasystem and Kortköp: the platform's state and its settings page, as on Kopplingar. */
function PlatformTile({ kind, compact }: { kind: 'pos' | 'spend'; compact: boolean }) {
  const t = useTranslations('kallor')
  const tConn = useTranslations('settings_connections')
  const sources = useKallorSources()
  const connected = (kind === 'pos' ? sources.pos : sources.spend) ?? []
  const { line, attention } = platformLine(connected, (label) => tConn(kind === 'pos' ? 'pos_state_attention' : 'spend_state_attention', { [kind === 'pos' ? 'venue' : 'provider']: label }))
  const on = connected.length > 0
  return (
    <SourceTile
      logo={{ glyph: kind === 'pos' ? BuildingStorefrontIcon : CreditCardIcon }}
      name={tConn(kind)}
      line={line ?? t(kind === 'pos' ? 'pos_line' : 'spend_line')}
      attention={attention}
      connected={on && !attention}
      compact={compact}
      actions={<LinkAction href={kind === 'pos' ? '/settings/pos' : '/settings/spend'} label={on ? t('manage') : t('connect')} />}
    />
  )
}

const SHOPS = {
  stripe: { logo: { brand: 'Stripe', vendor: 'stripe' }, href: '/import?mode=stripe', line: 'stripe_line' },
  zettle: { logo: { brand: 'Zettle', src: '/logos/zettle.svg' }, href: '/import?mode=zettle', line: 'zettle_line' },
  shopify: { logo: { brand: 'Shopify', vendor: 'shopify' }, href: '/import?mode=shopify', line: 'shop_line' },
  woocommerce: { logo: { brand: 'WooCommerce', src: '/logos/woocommerce.svg' }, href: '/import?mode=woocommerce', line: 'shop_line' },
  nyehandel: { logo: { brand: 'Nyehandel', src: '/logos/nyehandel.png' }, href: '/import?mode=nyehandel', line: 'shop_line' },
} as const satisfies Record<string, { logo: SourceLogoSpec; href: string; line: string }>

/**
 * Stripe, Zettle and the web shops: each connects on its own page under
 * Importera, as its Kopplingar row led there. The tile says whether one is
 * connected (Hantera) or not (Koppla); while that is unknown it opens the
 * page that says it.
 */
function ShopTile({ kind, compact }: { kind: keyof typeof SHOPS; compact: boolean }) {
  const t = useTranslations('kallor')
  const tConn = useTranslations('settings_connections')
  const { nyehandel, shops } = useKallorSources()
  const shop = SHOPS[kind]
  // Nyehandel's own read says whether a store can be connected here at all; where it cannot, the page says why.
  const connected = kind === 'nyehandel' ? (nyehandel.connected ? true : nyehandel.configured ? false : undefined) : shops[kind]
  return (
    <SourceTile
      logo={shop.logo}
      name={tConn(kind)}
      line={t(shop.line)}
      connected={connected === true}
      compact={compact}
      actions={<LinkAction href={shop.href} label={connected === true ? t('manage') : connected === false ? t('connect') : t('open')} />}
    />
  )
}

/** The intake address: the Inkorg's own row (copy, create, rename, an earlier address), laid out as a wide tile. */
function IntakeTile() {
  return (
    <TileFrameOptionsProvider value={{ compact: false, wide: true }}>
      <IntakeAddressRow Row={DoorTileFrame} actionVariant="row" />
    </TileFrameOptionsProvider>
  )
}

/** WhatsApp: the Inkorg's own row (the linked number, the WhatsApp page), laid out as a tile. */
function WhatsAppTile({ compact }: { compact: boolean }) {
  const t = useTranslations('kallor')
  return (
    <TileFrameOptionsProvider value={{ compact, line: t('whatsapp_line') }}>
      <WhatsAppRow Row={DoorTileFrame} actionVariant="row" connectedLabel={t('manage')} />
    </TileFrameOptionsProvider>
  )
}

/**
 * Kivra and Billo: the rows Vägar in and Kopplingar show, connected right
 * here (Kivra's connect dialog and its BankID step under the tile, Billo's
 * create dialog), laid out as tiles.
 */
function DigitalMailboxTile({ provider, compact }: { provider: 'kivra' | 'billo'; compact: boolean }) {
  const t = useTranslations('kallor')
  const { digital } = useKallorSources()
  return (
    <TileFrameOptionsProvider value={{ compact, line: t(provider === 'kivra' ? 'kivra_line' : 'billo_line') }}>
      {provider === 'kivra' ? (
        <KivraRow {...digital.rowProps('kivra')} Row={DigitalTileFrame} connectVariant="row" connectLabel={t('connect')} refusalInRow explained />
      ) : (
        <BilloRow {...digital.rowProps('billo')} Row={DigitalTileFrame} connectVariant="row" connectLabel={t('connect')} explained />
      )}
    </TileFrameOptionsProvider>
  )
}

/** Peppol: whether e-invoices are received, as the Peppol page reads it, and that page. */
function PeppolTile({ compact }: { compact: boolean }) {
  const t = useTranslations('kallor')
  const doorName = useDoorName()
  const { peppol } = useKallorSources()
  const line = peppol === 'receiving' ? t('peppol_receiving') : peppol === 'sending' ? t('peppol_sending') : t('peppol_line')
  return (
    <SourceTile
      logo={{ door: 'peppol' }}
      name={doorName('peppol')}
      line={line}
      connected={peppol === 'receiving'}
      compact={compact}
      actions={<LinkAction href="/settings/peppol" label={peppol === 'off' ? t('connect') : peppol === 'sending' ? t('peppol_receive_action') : t('open')} />}
    />
  )
}

/** Ladda upp: the Inkorg's own upload, from here. */
function UploadTile({ compact }: { compact: boolean }) {
  const t = useTranslations('kallor')
  const tInkorg = useTranslations('inkorg')
  const doorName = useDoorName()
  const { canWrite } = useKallorSources()
  const upload = useInboxUpload(async () => {})
  return (
    <SourceTile
      logo={{ door: 'upload' }}
      name={doorName('upload')}
      line={t('upload_line')}
      compact={compact}
      actions={
        <>
          {upload.input}
          <Button type="button" variant="row" onClick={upload.pick} loading={upload.progress !== null} disabled={!canWrite}>
            {upload.progress === null && <ArrowUpTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />}
            {upload.label ?? tInkorg('action_upload')}
          </Button>
        </>
      }
    />
  )
}

/** Skatteverket: the connection's state as its settings page judges it, and that page. */
function SkatteverketTile({ compact }: { compact: boolean }) {
  const t = useTranslations('kallor')
  const tConn = useTranslations('settings_connections')
  const { skv } = useKallorSources()
  const reconnect = skv === 'reconnect'
  return (
    <SourceTile
      logo={{ mark: '/logos/skatteverket_color.svg' }}
      name={tConn('skatteverket')}
      line={reconnect ? tConn('skatteverket_reconnect') : t('skatteverket_line')}
      attention={reconnect}
      connected={skv === 'connected'}
      compact={compact}
      actions={<LinkAction href="/settings/skatteverket" label={skv === 'connected' ? t('manage') : skv === 'unknown' ? t('open') : t('connect')} />}
    />
  )
}

/** One AI client: connected, where agents are managed; not yet, its connector (useAiConnect, as Hem's menu). */
function AiTile({ client, compact }: { client: AiClient; compact: boolean }) {
  const t = useTranslations('kallor')
  const { ai, connectAi } = useKallorSources()
  const known = AI_CLIENTS.find((c) => c.id === client)
  if (!known) return null
  const connected = ai?.clients.includes(client) ?? false
  const line = client === 'claude' ? t('ai_claude_line') : t('ai_client_line', { client: known.name })
  return (
    <SourceTile
      logo={{ brand: known.name, vendor: client === 'claude' ? 'claude' : undefined, src: known.logo }}
      name={known.name}
      line={line}
      connected={connected}
      compact={compact}
      actions={
        connected ? (
          <LinkAction href={AGENTS_HREF} label={t('manage')} />
        ) : (
          <Button type="button" variant="row" onClick={() => connectAi(client)}>
            {t('connect')}
          </Button>
        )
      }
    />
  )
}

/** An agent is connected through a client the app cannot name: one tile that says so, never a connect offer. */
function AiOtherTile({ compact }: { compact: boolean }) {
  const t = useTranslations('kallor')
  return (
    <SourceTile
      logo={{ glyph: CpuChipIcon }}
      name={t('ai_other_name')}
      line={t('ai_other_line')}
      connected
      compact={compact}
      actions={<LinkAction href={AGENTS_HREF} label={t('manage')} />}
    />
  )
}
