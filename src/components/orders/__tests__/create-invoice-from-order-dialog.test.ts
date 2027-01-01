/**
 * Skapa faktura for a webshop order. The box that puts the buyer's VAT number
 * on the customer: it is ticked when the dialog opens, sent as the person left
 * it, and shown only for an order whose number the route could fill in. And an
 * order with another country's VAT, which opens Granska och bokför instead.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { drawn, json, press, textOf } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'
import type { WebshopOrder, WebshopStoreSettings } from '@/types'

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('next-intl', () => {
  // The key stands for its text.
  const t = (key: string, values?: Record<string, string>) => (key.startsWith('invoice_vat_abroad') && values ? `${key} ${Object.values(values)}` : key)
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => {
  const router = { push: () => {} }
  return { useRouter: () => router }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast }) }))

import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import CreateInvoiceFromOrderDialog from '../CreateInvoiceFromOrderDialog'
import OrderVatAbroadDialog from '../OrderVatAbroadDialog'

const german = {
  id: 'order-1', order_number: '1001', platform: 'woocommerce', customer_company: 'Beispiel GmbH', customer_name: null, customer_email: 'kund@example.se',
  customer_country: 'DE', customer_country_taxed: true, customer_address_country: 'DE', customer_vat_number: 'DE123456789', order_date: '2026-08-01',
  currency: 'SEK', total: 500, total_tax: 0, vat_breakdown: [{ rate: 0, net: 500, tax: 0 }],
  line_items: [{ name: 'Produkt A', quantity: 1, total: 500, total_tax: 0, vat_rate: 0 }],
} as unknown as WebshopOrder

let sent: unknown[]
let answer: object
beforeEach(() => {
  toast.mockClear()
  sent = []
  answer = { invoice_id: 'invoice-1', customer_vat_number_filled: false }
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)))
    return json(200, answer)
  })
})
afterEach(() => vi.unstubAllGlobals())

const onBook = vi.fn()
const open = (order: WebshopOrder, storeSettings: WebshopStoreSettings | null = null, paidAtIssue = false) =>
  renderHook(() => CreateInvoiceFromOrderDialog({ open: true, onOpenChange: () => {}, onCreated: () => {}, onBook, order, storeSettings, paidAtIssue }), undefined)
const box = (page: Awaited<ReturnType<typeof open>>) => drawn(page.current).find((el) => el.type === Checkbox)

it('is ticked, sent, and answered with what it did', async () => {
  answer = { invoice_id: 'invoice-1', customer_vat_number_filled: true }
  const page = await open(german)
  expect(box(page)?.props.checked).toBe(true)
  await press(page, 'invoice_confirm')
  expect(sent).toEqual([{ fill_customer_vat_number: true }])
  expect(toast).toHaveBeenCalledWith({ title: 'invoice_created', description: 'invoice_vat_number_filled' })
  await page.unmount()
})

it.each([
  ['the customer still has none', false, 'invoice_vat_number_not_filled'],
  ['the customer had one, or was created with it', true, undefined],
])('says when nothing was filled in and %s', async (_what, customer_has_vat_number, description) => {
  answer = { invoice_id: 'invoice-1', customer_vat_number_filled: false, customer_has_vat_number }
  const page = await open(german)
  await press(page, 'invoice_confirm')
  expect(toast).toHaveBeenCalledWith({ title: 'invoice_created', description })
  await page.unmount()
})

it('is sent cleared when the person cleared it', async () => {
  answer = { invoice_id: 'invoice-1', customer_vat_number_filled: false, customer_has_vat_number: false }
  const page = await open(german)
  await page.act(() => box(page)!.props.onCheckedChange(false))
  expect(box(page)?.props.checked).toBe(false)
  await press(page, 'invoice_confirm')
  expect(sent).toEqual([{ fill_customer_vat_number: false }])
  expect(toast).toHaveBeenCalledWith({ title: 'invoice_created', description: undefined })
  await page.unmount()
})

it.each([
  ['has no VAT number', { customer_vat_number: null }],
  ['is delivered in Sweden', { customer_country: 'SE' }],
])('is not there, and nothing is sent, for an order that %s', async (_what, over) => {
  const page = await open({ ...german, ...over } as WebshopOrder)
  expect(box(page)).toBeUndefined()
  await press(page, 'invoice_confirm')
  expect(sent).toEqual([{}])
  await page.unmount()
})

const oss = { country_account_rules: [{ country: 'EU', vat_rate: null, mode: 'accounts', revenue_account: '3106', vat_account: '2670' }] } as unknown as WebshopStoreSettings
const danish = {
  ...german, customer_country: 'DK', customer_vat_number: null, customer_company: null, customer_name: 'Test Person', is_paid: true, total: 125, total_tax: 25,
  vat_breakdown: [{ rate: 25, net: 100, tax: 25 }], line_items: [{ name: 'Produkt A', quantity: 1, total: 100, total_tax: 25, vat_rate: 25 }],
} as unknown as WebshopOrder
const at = (rate: number, over: object = {}) =>
  ({ ...danish, vat_breakdown: [{ rate, net: 100, tax: rate }], line_items: [], ...over }) as unknown as WebshopOrder

/** What the dialog shows in place of the invoice, and its page to press on. */
async function instead(order: WebshopOrder, storeSettings: WebshopStoreSettings | null, paidAtIssue = false) {
  const page = await open(order, storeSettings, paidAtIssue)
  const view = drawn(page.current).find((el) => el.type === OrderVatAbroadDialog)
  await page.unmount()
  return view && renderHook(() => OrderVatAbroadDialog(view.props as Parameters<typeof OrderVatAbroadDialog>[0]), undefined)
}

it.each([
  ['Danish VAT in a store that reports OSS', danish, oss, 'invoice_vat_abroad_country Danmark', 'invoice_vat_abroad_book_oss'],
  ['Finnish VAT in a store without accounts for it', at(25.5, { customer_country: 'FI' }), null, 'invoice_vat_abroad_rate 25,5', 'invoice_vat_abroad_book'],
  ['German VAT charged to a business, which OSS is seldom for', at(19, { customer_country: 'DE', customer_vat_number: 'DE123456789' }), oss, 'invoice_vat_abroad_rate 19', 'invoice_vat_abroad_book'],
  ['a foreign rate without a known country', at(25.5, { platform: 'zettle', customer_country: null }), null, 'invoice_vat_abroad_rate 25,5', 'invoice_vat_abroad_book'],
])('%s: says why there is no invoice, and Granska och bokför opens instead', async (_what, order, store, why, how) => {
  onBook.mockClear()
  const page = (await instead(order, store, true))!
  const text = textOf(drawn(page.current)[0])
  expect(text).toContain('cash_invoice_title')
  expect(text).toContain(why)
  expect(drawn(page.current).map((el) => textOf(el))).toContain(how)
  await press(page, 'action_review_and_book')
  expect(onBook).toHaveBeenCalledOnce()
  expect(sent).toEqual([])
  await page.unmount()
})

it('gives an unpaid order no button: it books once it is paid', async () => {
  const page = (await instead({ ...danish, is_paid: false } as WebshopOrder, oss))!
  const texts = drawn(page.current).map((el) => textOf(el))
  expect(texts).toContain('invoice_vat_abroad_unpaid')
  expect(texts).not.toContain('action_review_and_book')
  await page.unmount()
})

it('sends a held order to be booked by hand: it is paid, though stored as unpaid', async () => {
  const page = (await instead({ ...danish, is_paid: false, status: 'needs_review' } as WebshopOrder, oss))!
  const texts = drawn(page.current).map((el) => textOf(el))
  expect(texts).toContain('invoice_vat_abroad_held')
  expect(texts).not.toContain('invoice_vat_abroad_unpaid')
  expect(texts).not.toContain('action_review_and_book')
  await page.unmount()
})

it('goes on to the invoice of a business the order does not name, once the company is there', async () => {
  let contact = { name: 'Test Person', company: null as string | null, email: null, withheld: [] }
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/customer')) return json(200, contact)
    sent.push(JSON.parse(String(init?.body)))
    return json(200, answer)
  })
  const shopify = { ...danish, platform: 'shopify', customer_name: null, customer_email: null } as WebshopOrder
  const saidBusiness = async () => {
    const page = await open(shopify, oss)
    await page.act(() => (drawn(page.current).find((el) => el.type === OrderVatAbroadDialog)!.props as { onBusinessBuyer: () => void }).onBusinessBuyer())
    return page
  }
  const nameless = await saidBusiness()
  expect(drawn(nameless.current).find((el) => el.type === Button && textOf(el) === 'invoice_confirm')?.props.disabled).toBe(true)
  await nameless.unmount()

  contact = { ...contact, company: 'Eksempel ApS' }
  const page = await saidBusiness()
  await press(page, 'invoice_confirm')
  expect(sent).toEqual([{ customer: { name: 'Test Person', company: 'Eksempel ApS', email: null } }])
  await page.unmount()

})

it('asks for the company of a buyer the order names without one, filled in with what the order says', async () => {
  const page = await open(danish, oss)
  await page.act(() => (drawn(page.current).find((el) => el.type === OrderVatAbroadDialog)!.props as { onBusinessBuyer: () => void }).onBusinessBuyer())
  const fields = () => drawn(page.current).find((el) => 'onDraftChange' in el.props)!.props as { draft: object; onDraftChange: (draft: object) => void }
  expect(fields().draft).toEqual({ name: 'Test Person', company: '', email: 'kund@example.se' })
  expect(drawn(page.current).find((el) => el.type === Button && textOf(el) === 'invoice_confirm')?.props.disabled).toBe(true)
  await page.act(() => fields().onDraftChange({ ...fields().draft, company: 'Eksempel ApS' }))
  await press(page, 'invoice_confirm')
  // Nothing was asked of Shopify: the one call is the invoice's.
  expect(sent).toEqual([{ customer: { name: 'Test Person', company: 'Eksempel ApS', email: 'kund@example.se' } }])
  await page.unmount()
})

it.each([
  ['a rate Sweden does not have', at(25.5, { customer_country: 'FI' }), oss],
  ["another country's VAT outside the EU", at(25, { customer_country: 'NO' }), { country_account_rules: [{ country: 'NO', vat_rate: null, mode: 'accounts', revenue_account: '3105', vat_account: '2890' }] } as unknown as WebshopStoreSettings],
])('offers no invoice to a business for %s', async (_what, order, store) => {
  const page = await open(order, store)
  expect(drawn(page.current).find((el) => el.type === OrderVatAbroadDialog)!.props.onBusinessBuyer).toBeUndefined()
  await page.unmount()
})

it('asks the store for no customer when there is no invoice to make', async () => {
  const asked = vi.fn(async () => json(200, { name: null, company: null, email: null, withheld: [] }))
  vi.stubGlobal('fetch', asked)
  const noNames = { platform: 'shopify', customer_company: null, customer_name: null, customer_email: null }
  expect(await instead({ ...danish, ...noNames } as WebshopOrder, oss)).toBeTruthy()
  expect(asked).not.toHaveBeenCalled()
  // The same order in a store that charges Swedish VAT is invoiced, and asks.
  expect(await instead({ ...danish, ...noNames } as WebshopOrder, null)).toBeUndefined()
  expect(asked).toHaveBeenCalled()
})
