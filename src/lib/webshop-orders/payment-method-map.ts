import type { WebshopOrder, WebshopPaymentMethodPolicy, WebshopStoreSettings } from '@/types'
import { rememberPaymentAccount } from './booking-lines'

type PaymentMethodMap = Record<string, WebshopPaymentMethodPolicy>

const SETTINGS_URL = '/api/webshop-orders/settings'

/**
 * Saves a change to a store's payment methods from the browser. The settings
 * PUT replaces the whole map, so the change is applied to the map as it is
 * stored now, never to the one the page read when it opened: that would undo
 * what was saved since, and undoing Bokförs inte här on a method puts every
 * order it hid back in Att bokföra.
 *
 * `change` answers null to leave the store as it is. Answers the stored
 * settings, or null when nothing was to be saved; throws when a call fails.
 */
export async function savePaymentMethodMap(
  store: Pick<WebshopStoreSettings, 'platform' | 'store_scope'>,
  change: (stored: PaymentMethodMap) => PaymentMethodMap | null,
): Promise<WebshopStoreSettings | null> {
  const { platform, store_scope } = store
  const read = await fetch(`${SETTINGS_URL}?platform=${platform}&store_scope=${encodeURIComponent(store_scope)}`)
  if (!read.ok) throw new Error(`webshop store settings read failed: ${read.status}`)
  const { data: stores } = (await read.json()) as { data: WebshopStoreSettings[] }
  const map = change(stores[0]?.payment_method_account_map ?? {})
  if (!map) return null

  const saved = await fetch(SETTINGS_URL, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform, store_scope, payment_method_account_map: map }),
  })
  if (!saved.ok) throw new Error(`webshop store settings save failed: ${saved.status}`)
  return ((await saved.json()) as { data: WebshopStoreSettings }).data
}

/**
 * The stored map with what a form changed: `draft` against `loaded`, the map
 * the form opened with. A method the form left alone keeps what is stored now.
 */
export function withChangedMethods(
  stored: PaymentMethodMap,
  loaded: PaymentMethodMap,
  draft: PaymentMethodMap,
): PaymentMethodMap {
  const next = { ...stored }
  for (const method of new Set([...Object.keys(loaded), ...Object.keys(draft)])) {
    if (JSON.stringify(draft[method]) === JSON.stringify(loaded[method])) continue
    if (draft[method]) next[method] = draft[method]
    else delete next[method]
  }
  return next
}

/**
 * "Kom ihåg konto" in the Bokför dialog: the store books the order's payment
 * method on `account` from now on. Null when nothing was saved, also when the
 * store has set the method to Bokförs inte här since the page was opened.
 */
export async function saveRememberedPaymentAccount(
  order: Pick<WebshopOrder, 'platform' | 'store_scope' | 'payment_method'>,
  account: string,
): Promise<WebshopStoreSettings | null> {
  const method = order.payment_method
  if (!method) return null
  try {
    return await savePaymentMethodMap(order, (stored) =>
      stored[method]?.mode === 'not_booked' ? null : rememberPaymentAccount(stored, method, account),
    )
  } catch {
    // Safe to ignore: the order is booked, and a choice that was not saved
    // only means the next order is prefilled as before.
    return null
  }
}
