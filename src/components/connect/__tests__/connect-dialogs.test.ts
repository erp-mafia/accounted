/**
 * Every press that connects an outside service first says what connecting
 * means, in one shared dialog (use-connect-dialog.tsx, ConnectDialog.tsx),
 * or, where the connection already has a step of its own before the
 * service, that step wears the same picture (connect-header.tsx). Components
 * are not rendered in this suite (vitest runs in `node`), so the wiring and
 * the texts are pinned on the source.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const SRC = path.resolve(__dirname, '../../..')
const read = (file: string) => fs.readFileSync(path.join(SRC, file), 'utf8')

function sources(dir: string): string[] {
  return fs.readdirSync(path.join(SRC, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(rel)
    return /\.tsx?$/.test(entry.name) ? [rel] : []
  })
}

const services = read('components/connect/connect-services.tsx')
const svTexts = sv.connect_dialog as Record<string, string>
const enTexts = en.connect_dialog as Record<string, string>

/** The connect presses that open the dialog: the file, and the service it names. */
const DIALOG_SURFACES: ReadonlyArray<readonly [string, string]> = [
  ['components/inkorg/AddMailboxDialog.tsx', 'kivra'],
  ['components/settings/SkatteverketConnectPanel.tsx', 'skatteverket'],
  ['extensions/general/stripe/components/StripeSettingsPanel.tsx', 'stripe'],
  ['extensions/general/zettle/components/ZettleSettingsPanel.tsx', 'zettle'],
  ['extensions/general/woocommerce/components/WooCommerceSettingsPanel.tsx', 'woocommerce'],
  ['extensions/general/shopify/components/ShopifySettingsPanel.tsx', 'shopify'],
  ['extensions/general/nyehandel/components/NyehandelSettingsPanel.tsx', 'nyehandel'],
  ['components/settings/sections/PosSalesSettingsContent.tsx', 'pos'],
  ['components/settings/sections/SpendSettingsContent.tsx', 'spend'],
  ['components/settings/PeppolReceiveSettings.tsx', 'peppol'],
]

/** Connections whose own step stands before the service: they wear the picture, with no dialog in front. */
const STEP_SURFACES: ReadonlyArray<readonly [string, string]> = [
  ['components/inkorg/AddMailboxDialog.tsx', 'billo'],
  ['components/payment-feeds/ConnectPaymentFeedDialog.tsx', 'payment_feed'],
  ['components/collections/ActivationStepper.tsx', 'collections'],
  ['components/extensions/general/WhatsAppLinkPanel.tsx', 'whatsapp'],
]

/** The keys each service's case in connect-services.tsx reads. */
function keysOf(service: string): string[] {
  const start = services.indexOf(`case '${service}':`)
  expect(start, service).toBeGreaterThan(-1)
  const next = services.indexOf('    case ', start + 1)
  const body = services.slice(start, next === -1 ? undefined : next)
  return quotedKeys(body)
}

/** Every dialog text a piece of source names: in t('...'), and in a ternary inside t(...). */
function quotedKeys(source: string): string[] {
  return [...source.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!).filter((key) => key in svTexts)
}

describe('connect dialogs', () => {
  it('opens the dialog on every connect press that starts a connection', () => {
    for (const [file, service] of DIALOG_SURFACES) {
      const source = read(file)
      expect(source, file).toContain('useConnectDialog()')
      expect(source, file).toContain(`service="${service}"`)
      expect(source, file).toMatch(/<ConnectDialogSlot\b/)
      // The connect press asks; the connection starts from the dialog's main button.
      expect(source, file).toMatch(/onClick=\{(?:\(\) => \(explained \? )?\w+\.ask|ask\(/)
    }
  })

  it('puts the picture on a step that already stands before the service, never a second dialog', () => {
    for (const [file, service] of STEP_SURFACES) {
      const source = read(file)
      expect(source, file).toContain(`<ConnectHeader service="${service}"`)
      if (service !== 'billo') expect(source, file).not.toContain('useConnectDialog()')
    }
  })

  it('loads the dialog and the picture on demand, so the pages keep only their buttons', () => {
    expect(read('components/connect/use-connect-dialog.tsx')).toMatch(/dynamic\(\(\) => import\('\.\/ConnectServiceDialog'\)/)
    expect(read('components/connect/connect-header.tsx')).toMatch(/dynamic\(\(\) => import\('\.\/ConnectServiceHeader'\)/)
    const heavy = /from '@\/components\/connect\/(ConnectServiceDialog|ConnectServiceHeader|ConnectPicture|connect-services)'/
    for (const file of [...sources('components'), ...sources('extensions'), ...sources('app')]) {
      if (file.startsWith('components/connect/')) continue
      const source = read(file)
      const statics = source.split('\n').filter((line) => heavy.test(line) && !/^import type /.test(line))
      expect(statics, file).toEqual([])
    }
  })

  it('leaves the onboarding, the bank and Koppla igen as they were', () => {
    // Kivra and Billo explain themselves only where Vägar in and Kopplingar ask for it.
    expect(read('components/settings/sections/WaysInSettingsContent.tsx').match(/ explained \/>/g)).toHaveLength(2)
    expect(read('components/settings/sections/ConnectionsSettingsContent.tsx').match(/ explained \/>/g)).toHaveLength(2)
    expect(read('components/onboarding/books/steps/DocsStep.tsx')).not.toContain('explained')
    const mailboxList = read('components/inkorg/AddMailboxDialog.tsx')
    const list = mailboxList.slice(mailboxList.indexOf('export function MailboxList('), mailboxList.indexOf('function MailboxRow('))
    expect(list).not.toContain('explained')
    // Skatteverket's "Anslut igen" goes straight to Skatteverket; a payment provider's Koppla igen has no picture.
    expect(read('components/settings/SkatteverketConnectPanel.tsx').match(/onClick=\{startConnect\}/g)).toHaveLength(1)
    expect(read('components/settings/sections/PaymentFeedsSettingsContent.tsx')).toContain('explained={!reconnecting}')
    for (const file of sources('components/bank-feed').concat(sources('components/onboarding'), sources('components/client-link'))) {
      expect(read(file), file).not.toMatch(/use-connect-dialog|connect-header/)
    }
  })

  it('has every text in Swedish and English, without dashes', () => {
    expect(Object.keys(svTexts).sort()).toEqual(Object.keys(enTexts).sort())
    const named = [...services.matchAll(/\bt\('([a-z_]+)'/g)].map((m) => m[1]!)
    for (const key of named) {
      expect(svTexts[key], key).toBeTruthy()
      expect(enTexts[key], key).toBeTruthy()
    }
    const used = new Set([...named, ...quotedKeys(services), 'failed'])
    for (const key of used) {
      expect(svTexts[key], key).toBeTruthy()
      expect(enTexts[key], key).toBeTruthy()
    }
    // Nothing kept that no dialog says (the WooCommerce panel reads woocommerce_store itself).
    const panels = read('extensions/general/woocommerce/components/WooCommerceSettingsPanel.tsx')
    for (const key of Object.keys(svTexts)) {
      expect(used.has(key) || panels.includes(`tConnect('${key}')`), key).toBe(true)
    }
    for (const text of [...Object.values(svTexts), ...Object.values(enTexts)]) {
      expect(text).not.toMatch(/[\u2013\u2014]/)
    }
  })

  it('promises receiving through Peppol only to a company that can receive', () => {
    const settings = read('components/settings/PeppolReceiveSettings.tsx')
    expect(settings).toMatch(/receiving=\{peppolOrderReceiving\(\{ receivingBlocked,/)
    const peppol = services.slice(services.indexOf("case 'peppol':"), services.indexOf("case 'whatsapp':"))
    const never = peppol.slice(peppol.indexOf("ask.receiving === 'never'"), peppol.indexOf('            : ['))
    expect(never).toContain("t('peppol_receive_never')")
    expect(never).not.toMatch(/peppol_off|peppol_receive_later|'peppol_receive'/)
  })

  it('says what a disconnect keeps, and where it can be refused does not promise "whenever"', () => {
    // A payment provider is not disconnected while invoices are handed to it (PAYMENT_FEED_HOLDS_INVOICES); its keys go, the rows stay.
    expect(svTexts.payment_feed_off).not.toMatch(/när du vill/)
    expect(svTexts.payment_feed_off).toMatch(/nycklarna/)
    expect(enTexts.payment_feed_off).not.toMatch(/whenever/)
  })

  it('claims read-only only where the code only reads, and never automatic booking', () => {
    // Read-only lines: the shops (read scopes, no writes), Zettle (READ scopes) and the kassa (nothing written to the POS).
    const READ_ONLY_SERVICES = new Set(['zettle', 'woocommerce', 'shopify', 'nyehandel', 'pos'])
    const readOnly = /läser bara|bara läs|ändrar aldrig|Inget ändras/i
    const all = ['kivra', 'skatteverket', 'stripe', 'zettle', 'woocommerce', 'shopify', 'nyehandel', 'pos', 'spend', 'peppol', 'whatsapp', 'billo', 'payment_feed', 'collections']
    for (const service of all) {
      for (const key of keysOf(service)) {
        const text = svTexts[key] ?? ''
        if (readOnly.test(text)) expect(READ_ONLY_SERVICES.has(service), `${service}: ${key}`).toBe(true)
      }
    }
    // Spend sends the chart of accounts, a payment provider gets booked marks, Stripe can make payment links: never "only reads".
    for (const service of ['spend', 'payment_feed', 'stripe', 'kivra', 'skatteverket']) {
      for (const key of keysOf(service)) expect(svTexts[key] ?? '', `${service}: ${key}`).not.toMatch(readOnly)
    }
    for (const text of Object.values(svTexts)) {
      expect(text).not.toMatch(/automatiskt|av sig själv|bokförs direkt/i)
    }
  })
})
