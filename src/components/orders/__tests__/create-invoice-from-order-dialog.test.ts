/**
 * Skapa faktura for a webshop order: the box that puts the buyer's VAT number
 * on the customer. It is ticked when the dialog opens, sent as the person left
 * it, and shown only for an order whose number the route could fill in.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { drawn, json, press } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'
import type { WebshopOrder } from '@/types'

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('next-intl', () => {
  // The key stands for its text.
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => {
  const router = { push: () => {} }
  return { useRouter: () => router }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast }) }))

import { Checkbox } from '@/components/ui/checkbox'
import CreateInvoiceFromOrderDialog from '../CreateInvoiceFromOrderDialog'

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

const open = (order: WebshopOrder) =>
  renderHook(() => CreateInvoiceFromOrderDialog({ open: true, onOpenChange: () => {}, onCreated: () => {}, order }), undefined)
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
