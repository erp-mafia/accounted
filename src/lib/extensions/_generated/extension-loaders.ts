// AUTO-GENERATED: do not edit. Run `npm run setup:extensions` to regenerate.
// One loader per enabled extension (lib/extensions/load-one.ts): a request to
// one extension loads that one, not the whole list.
import type { Extension } from '../types'

export const EXTENSION_LOADERS: Readonly<Record<string, () => Promise<Extension>>> = {
  'calendar': () => import('@/extensions/general/calendar').then((m) => m.calendarExtension),
  'enable-banking': () => import('@/extensions/general/enable-banking').then((m) => m.enableBankingExtension),
  'email': () => import('@/extensions/general/email').then((m) => m.emailExtension),
  'arcim-migration': () => import('@/extensions/general/arcim-migration').then((m) => m.arcimMigrationExtension),
  'tic': () => import('@/extensions/general/tic').then((m) => m.ticExtension),
  'mcp-server': () => import('@/extensions/general/mcp-server').then((m) => m.mcpServerExtension),
  'cloud-backup': () => import('@/extensions/general/cloud-backup').then((m) => m.cloudBackupExtension),
  'skatteverket': () => import('@/extensions/general/skatteverket').then((m) => m.skatteverketExtension),
  'bolagsverket': () => import('@/extensions/general/bolagsverket').then((m) => m.bolagsverketExtension),
  'invoice-inbox': () => import('@/extensions/general/invoice-inbox').then((m) => m.invoiceInboxExtension),
  'document-extraction': () => import('@/extensions/general/document-extraction').then((m) => m.documentExtractionExtension),
  'stripe': () => import('@/extensions/general/stripe').then((m) => m.stripeExtension),
  'whatsapp-inbox': () => import('@/extensions/general/whatsapp-inbox').then((m) => m.whatsappInboxExtension),
  'woocommerce': () => import('@/extensions/general/woocommerce').then((m) => m.woocommerceExtension),
  'shopify': () => import('@/extensions/general/shopify').then((m) => m.shopifyExtension),
  'nyehandel': () => import('@/extensions/general/nyehandel').then((m) => m.nyehandelExtension),
  'zettle': () => import('@/extensions/general/zettle').then((m) => m.zettleExtension),
  'mail': () => import('@/extensions/general/mail').then((m) => m.mailExtension),
}
