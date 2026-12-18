'use client'

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import {
  ArrowTopRightOnSquareIcon,
  ArrowsRightLeftIcon,
  BanknotesIcon,
  BuildingStorefrontIcon,
  CalendarDaysIcon,
  ChatBubbleLeftIcon,
  CreditCardIcon,
  DocumentCheckIcon,
  DocumentTextIcon,
  EyeIcon,
  InboxArrowDownIcon,
  LockClosedIcon,
  PaperAirplaneIcon,
  ShoppingBagIcon,
  WalletIcon,
} from '@/components/icons'
import { WhatsAppMark } from '@/components/extensions/general/WhatsAppMark'
import { useBranding } from '@/lib/branding/brand-context'
import { bankLogoUrl } from '@/lib/cash-accounts/bank-logos'
import { vendorLook } from '@/lib/vendor-marks'
import type { ConnectLine } from './ConnectDialog'
import type { ConnectMark, ConnectPictureProps } from './ConnectPicture'

/**
 * The services a connect dialog stands in front of (use-connect-dialog.tsx),
 * and those whose own step or dialog wears the same picture
 * (ConnectServiceHeader.tsx). Gmail has its own (GmailConnectDialog.tsx).
 */
export type ConnectService =
  | 'kivra'
  | 'skatteverket'
  | 'stripe'
  | 'zettle'
  | 'woocommerce'
  | 'shopify'
  | 'nyehandel'
  | 'pos'
  | 'spend'
  | 'peppol'
  | 'whatsapp'
  | 'billo'
  | 'payment_feed'
  | 'collections'

/** What a surface tells the dialog about the connection it offers. */
export interface ConnectServiceAsk {
  service: ConnectService
  /**
   * The provider's or the place's own name where only the catalogue knows it
   * (a kassa venue, a spend platform, a payment provider, the collections
   * provider).
   */
  name?: string
  /** The name under the service's mark when the title names something else (a kassa venue's provider). */
  serviceName?: string
  /** The provider's square mark where the catalogue serves one (collections). */
  markUrl?: string | null
  /**
   * 'key': the connection is made here, from keys typed into the dialog,
   * not at the service's own page (Spend's API key, WooCommerce's REST keys).
   */
  mode?: 'service' | 'key'
  /**
   * Peppol: the order includes receiving ('on'), receiving can be switched on
   * later ('later'), or this company cannot receive through Peppol at all
   * ('never': a sole trader, whose org number is a personnummer, or an
   * installation that does not receive).
   */
  receiving?: 'on' | 'later' | 'never'
  /** What the connection needs typed in, under the lines. */
  fields?: ReactNode
  /** Where those values are made at the service, small, under the fields. */
  hint?: ReactNode
  /** The fields are not filled in yet. */
  continueDisabled?: boolean
}

export interface ConnectCopy {
  picture: ConnectPictureProps
  title: string
  lines: ReadonlyArray<ConnectLine>
  continueLabel: string
}

const TILES = {
  kivra: '/logos/kivra.png',
  billo: '/logos/billo.png',
  nyehandel: '/logos/nyehandel.png',
  woocommerce: '/logos/woocommerce.svg',
  zettle: '/logos/zettle.svg',
} as const

/** Brand names, the same in every language. */
const NAMES: Partial<Record<ConnectService, string>> = {
  kivra: 'Kivra',
  skatteverket: 'Skatteverket',
  stripe: 'Stripe',
  zettle: 'Zettle',
  woocommerce: 'WooCommerce',
  shopify: 'Shopify',
  nyehandel: 'Nyehandel',
  peppol: 'Peppol',
  whatsapp: 'WhatsApp',
  billo: 'Billo',
}

function pathMark(key: 'stripe' | 'shopify'): ConnectMark | null {
  const look = vendorLook(key)
  return look?.kind === 'mark' ? { kind: 'path', path: look.path, fill: look.fill } : null
}

/**
 * Every line here says what the integration's code does, and nothing more:
 * what is read and where it lands, what is sent or written back, and how it
 * is turned off. The sources are named beside each service.
 */
export function useConnectCopy(ask: ConnectServiceAsk): ConnectCopy {
  const t = useTranslations('connect_dialog')
  const { appName } = useBranding()
  const brand = NAMES[ask.service] ?? ask.name ?? ''
  const name = ask.name ?? brand
  const toApp = t('title_to_app', { service: brand, app: appName })
  const toService = t('continue_to', { service: name })
  const keyed = ask.mode === 'key'

  switch (ask.service) {
    // lib/digital-mailboxes: receive.ts (filed into Inkommande, nothing booked),
    // connect.ts (Kivra's onboarding page; disconnect stops reading). Sending is its own switch.
    case 'kivra':
      return {
        picture: { service: { mark: { kind: 'tile', src: TILES.kivra }, name: brand }, place: t('place_incoming'), traveler: 'letter' },
        title: toApp,
        lines: [
          [InboxArrowDownIcon, t('kivra_lands')],
          [ArrowTopRightOnSquareIcon, t('kivra_tab')],
          [LockClosedIcon, t('kivra_nothing_sent')],
        ],
        continueLabel: toService,
      }
    // skatteverket extension: post-connect-refresh.ts and the skattekonto cron
    // (reads); vat-submit.ts and agi-submit.ts (filing is the person's own
    // signature at Skatteverket); /disconnect drops the tokens.
    case 'skatteverket':
      return {
        picture: { service: { mark: { kind: 'image', src: '/logos/skatteverket_color.svg' }, name: brand }, place: t('place_tax_account'), traveler: 'payment' },
        title: toApp,
        lines: [
          [WalletIcon, t('skatteverket_tax_account')],
          [DocumentCheckIcon, t('skatteverket_you_sign')],
          [LockClosedIcon, t('skatteverket_bankid')],
        ],
        continueLabel: toService,
      }
    // stripe extension: transaction-sync.ts (balance transactions, nightly cron,
    // into a bank account of their own); payment links only with the invoicing switch.
    case 'stripe':
      return {
        picture: { service: { mark: pathMark('stripe') ?? { kind: 'image', src: '/logos/banks/stripe.png' }, name: brand }, place: t('place_bank_rows'), traveler: 'payment' },
        title: toApp,
        lines: [
          [BanknotesIcon, t('stripe_rows')],
          [DocumentTextIcon, t('stripe_links')],
          [LockClosedIcon, t('approve_at', { service: brand })],
        ],
        continueLabel: toService,
      }
    // zettle extension: oauth.ts asks READ:PURCHASE READ:USERINFO; purchases and refunds to the orders.
    case 'zettle':
      return {
        picture: { service: { mark: { kind: 'tile', src: TILES.zettle }, name: brand }, place: t('place_orders'), traveler: 'order' },
        title: toApp,
        lines: [
          [ShoppingBagIcon, t('zettle_rows')],
          [EyeIcon, t('shop_read_only')],
          [LockClosedIcon, t('approve_at', { service: brand })],
        ],
        continueLabel: toService,
      }
    // woocommerce extension: connect.ts asks scope read (or read keys), order-sync.ts reads orders and refunds.
    case 'woocommerce':
      return {
        picture: { service: { mark: { kind: 'tile', src: TILES.woocommerce }, name: brand }, place: t('place_orders'), traveler: 'order' },
        title: toApp,
        lines: [
          [ShoppingBagIcon, t('shop_rows')],
          [EyeIcon, t('shop_read_only')],
          keyed ? [LockClosedIcon, t('shop_disconnect_keys', { service: brand })] : [LockClosedIcon, t('woocommerce_approve')],
        ],
        continueLabel: keyed ? t('continue') : toService,
      }
    // shopify extension: GraphQL queries only (orders, refunds); no revoke at
    // Shopify, so the app is removed there.
    case 'shopify':
      return {
        picture: { service: { mark: pathMark('shopify') ?? { kind: 'image', src: '/logos/shopify.svg' }, name: brand }, place: t('place_orders'), traveler: 'order' },
        title: toApp,
        lines: [
          [ShoppingBagIcon, t('shopify_rows')],
          [EyeIcon, t('shop_read_only')],
          [LockClosedIcon, t('shopify_disconnect')],
        ],
        continueLabel: t('continue'),
      }
    // nyehandel extension: api-client.ts asks order:read payment-method:read.
    case 'nyehandel':
      return {
        picture: { service: { mark: { kind: 'tile', src: TILES.nyehandel }, name: brand }, place: t('place_orders'), traveler: 'order' },
        title: toApp,
        lines: [
          [ShoppingBagIcon, t('nyehandel_rows')],
          [EyeIcon, t('nyehandel_read_only')],
          [LockClosedIcon, t('nyehandel_disconnect')],
        ],
        continueLabel: t('continue'),
      }
    // lib/pos-sales: sync.ts (closed days), book-day.ts (a person books each day); nothing written to the POS.
    case 'pos':
      return {
        picture: { service: { mark: { kind: 'icon', icon: BuildingStorefrontIcon }, name: ask.serviceName ?? name }, place: t('place_till'), traveler: 'receipt' },
        title: t('title_named', { name }),
        lines: [
          [CalendarDaysIcon, t('pos_days')],
          [EyeIcon, t('pos_read_only')],
          [LockClosedIcon, t('pos_disconnect')],
        ],
        continueLabel: t('continue'),
      }
    // lib/spend: sync.ts (exported expenses with receipts), master-data.ts
    // (accounts, VAT codes, dimensions sent), book-item.ts (a person books).
    case 'spend':
      return {
        picture: { service: { mark: { kind: 'icon', icon: CreditCardIcon }, name }, place: t('place_card_spend'), traveler: 'card' },
        title: t('title_named', { name }),
        lines: [
          [InboxArrowDownIcon, t('spend_rows')],
          [ArrowsRightLeftIcon, t('spend_master_data', { service: name })],
          [LockClosedIcon, t('spend_book')],
        ],
        continueLabel: keyed ? t('continue') : toService,
      }
    // lib/invoices/peppol-*: a person sends each invoice; receiving publishes
    // the company's id and fills Inkommande; the switch withdraws it. A
    // company that cannot receive (preparePeppolParticipant) is told so, and
    // offered no switch it will never see.
    case 'peppol':
      return {
        picture: { service: { mark: { kind: 'image', src: '/logos/peppol.png' }, name: brand }, place: t('place_invoices'), traveler: 'invoice', direction: 'out' },
        title: t('peppol_title'),
        lines:
          ask.receiving === 'never'
            ? [
                [PaperAirplaneIcon, t('peppol_send')],
                [InboxArrowDownIcon, t('peppol_receive_never')],
              ]
            : [
                [PaperAirplaneIcon, t('peppol_send')],
                [InboxArrowDownIcon, t(ask.receiving === 'on' ? 'peppol_receive' : 'peppol_receive_later')],
                [LockClosedIcon, t('peppol_off')],
              ],
        continueLabel: t('peppol_continue'),
      }
    // whatsapp-inbox extension: process-inbound.ts (only what is sent to the
    // app's number), replies in the chat; /link/revoke.
    case 'whatsapp':
      return {
        picture: { service: { mark: { kind: 'tile', node: <WhatsAppMark size={40} /> }, name: brand }, place: t('place_incoming'), traveler: 'receipt' },
        title: toApp,
        lines: [
          [InboxArrowDownIcon, t('whatsapp_lands')],
          [ChatBubbleLeftIcon, t('whatsapp_chat')],
          [LockClosedIcon, t('whatsapp_off')],
        ],
        continueLabel: t('continue'),
      }
    // Billo's own dialog says what is sent (billo_consent); the picture only.
    case 'billo':
      return {
        picture: { service: { mark: { kind: 'tile', src: TILES.billo }, name: brand }, place: t('place_incoming'), traveler: 'letter' },
        title: toApp,
        lines: [],
        continueLabel: t('continue'),
      }
    // lib/webshop-orders/payment-feeds: sync.ts (rows as bank rows, payouts
    // proposed on theirs); the disconnect deletes the keys at Connect.
    case 'payment_feed': {
      const logo = bankLogoUrl(name)
      return {
        picture: { service: { mark: logo ? { kind: 'image', src: logo } : { kind: 'icon', icon: WalletIcon }, name }, place: t('place_bank_rows'), traveler: 'payment' },
        title: t('title_named', { name }),
        lines: [
          [BanknotesIcon, t('payment_feed_rows')],
          [LockClosedIcon, t('payment_feed_off')],
        ],
        continueLabel: t('continue'),
      }
    }
    // The activation step says the rest (terms, what is sent); the picture only.
    case 'collections':
      return {
        picture: {
          service: { mark: ask.markUrl ? { kind: 'tile', src: ask.markUrl } : { kind: 'icon', icon: BanknotesIcon }, name },
          place: t('place_invoices'),
          traveler: 'invoice',
          direction: 'out',
        },
        title: t('title_named', { name }),
        lines: [],
        continueLabel: t('continue'),
      }
  }
}
