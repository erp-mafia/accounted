import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { control, drawn, held, json, redLines, textOf, type, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  // The key stands for its text: the tests press by it.
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))
vi.mock('@/lib/reference-data/hooks', () => {
  const chart = { accounts: [], isLoading: false }
  return { useAccounts: () => chart, usePaymentBankLedger: () => '1930' }
})
vi.mock('@/components/payments/BankHeldPaymentNotes', () => ({
  BankHeldPaymentNotes: () => null,
  useBankHeldPaymentWarnings: () => ({ warnings: [], failed: false, pending: false }),
}))

import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import { PaymentPreviewLinesCard } from '@/components/bookkeeping/PaymentPreviewLinesCard'
import { SupplierPaymentDialog } from '../SupplierPaymentDialog'

const ROWS = [
  { account_number: '2440', debit_amount: 1100, credit_amount: 0, line_description: 'Leverantörsskuld' },
  { account_number: '1930', debit_amount: 0, credit_amount: 1100, line_description: 'Bank' },
]
const DUPLICATE = { error: { code: 'SI_PAID_LIKELY_DUPLICATE', details: { candidates: [{ id: 'row', date: '2026-12-01', amount: -1234, description: null, merchant_name: null }] } } }

/** Enters a payment the server holds as a likely duplicate, books it anyway, and answers what was sent both times. */
async function bookAnyway(enter: (page: Page) => Promise<void>) {
  const sent: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return json(200, { entry_type: 'clearing', lines: ROWS, paid_sek: 1100 })
    sent.push(JSON.parse(String(init.body)))
    return sent.length === 1 ? json(409, DUPLICATE) : json(200, { status: 'paid' })
  })
  // The page holds `open`, as the invoice page does.
  let open = true
  const invoice = { id: 'invoice', currency: 'EUR', remaining_amount: 100 } as never
  const page = await renderHook(
    () => SupplierPaymentDialog({ invoice, open, onOpenChange: (next) => (open = next), defaultPaymentAccount: '1930', onPaid: () => {} }),
    undefined,
  )
  await enter(page)
  await page.act(() => control(page, 'register_payment').props.onClick())
  await page.render(undefined)
  expect(open).toBe(false)
  await page.act(() => control(page, 'create_voucher_anyway').props.onClick())
  await page.unmount()
  return sent
}

beforeEach(() => {
  // The watch a red line starts (lost-failure.ts) must not outlive its test.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('books the SEK the person typed when a likely duplicate is booked anyway', async () => {
  const [refused, forced] = await bookAnyway((page) => type(page, 'payment-amount-sek', '1234'))
  expect(refused).toMatchObject({ amount: 100, payment_account: '1930', amount_sek: 1234 })
  expect(forced).toEqual({ ...refused, force: true })
})

it('books the rows the person edited when a likely duplicate is booked anyway', async () => {
  const editor = (page: Page) => drawn(page.current).find((el) => el.type === PaymentPreviewLinesCard)!.props.editor
  const [refused, forced] = await bookAnyway(async (page) => {
    await page.act(() => editor(page).toggleEditing())
    await page.act(() => editor(page).updateLine(1, { account_number: '1940' }))
  })
  expect(refused.lines).toMatchObject([{ account_number: '2440' }, { account_number: '1940', credit_amount: 1100 }])
  expect(forced).toEqual({ ...refused, force: true })
})

describe('while a payment is on its way', () => {
  const invoice = { id: 'invoice', currency: 'EUR', remaining_amount: 100 } as never
  async function pay(answer: () => Promise<Response>) {
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) =>
      init?.method === 'POST' ? answer() : json(200, { entry_type: 'clearing', lines: ROWS, paid_sek: 1100 }),
    )
    const page = await renderHook(
      () => SupplierPaymentDialog({ invoice, open: true, onOpenChange: () => {}, defaultPaymentAccount: '1930', onPaid: () => {} }),
      undefined,
    )
    await page.act(() => void control(page, 'register_payment').props.onClick())
    return page
  }

  it('nothing in the dialog can be changed or left, so what is booked is what it shows', async () => {
    const { answer, give } = held()
    const page = await pay(() => answer)
    const locked = () => [
      ...['payment-date', 'payment-amount', 'payment-amount-sek'].map((field) => control(page, field, 0, 'onChange').props.disabled),
      drawn(page.current).find((el) => el.type === AccountCombobox)!.props.disabled,
      drawn(page.current).find((el) => el.props.value === 'existing' && textOf(el) === 'tab_existing_voucher')!.props.disabled,
      control(page, 'cancel').props.disabled,
    ]
    expect(locked()).toEqual(Array(6).fill(true))
    await page.act(() => give(json(409, {})))
    expect(locked()).toEqual(Array(6).fill(false))
    expect(redLines(page)).toContainEqual(expect.stringContaining('payment_failed_title: '))
    await page.unmount()
  })

  it('an answer that never comes is not said to be a refusal: a second part payment would be booked too', async () => {
    const page = await pay(() => Promise.reject(new TypeError('Failed to fetch')))
    expect(redLines(page)).toContain('payment_no_answer')
    await page.unmount()
  })
})
