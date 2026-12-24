import { afterEach, expect, it, vi } from 'vitest'
import { control, drawn, json, press, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/components/payments/BankHeldPaymentNotes', () => ({
  BankHeldPaymentNotes: () => null,
  useBankHeldPaymentWarnings: () => ({ warnings: [], failed: false, pending: false }),
}))

import { PaymentPreviewLinesCard } from '@/components/bookkeeping/PaymentPreviewLinesCard'
import InvoiceMatchDialog from '../InvoiceMatchDialog'

const ROWS = [
  { account_number: '1930', debit_amount: 1000, credit_amount: 0, line_description: 'Bank' },
  { account_number: '1510', debit_amount: 0, credit_amount: 1000, line_description: 'Kundfordran' },
]
const TRANSACTION = {
  id: 'row',
  date: '2026-12-01',
  amount: 1000,
  currency: 'SEK',
  potential_invoice: { id: 'invoice', invoice_number: '17', status: 'sent', currency: 'SEK', total: 1000, remaining_amount: 1000, customer: null },
}
const CANDIDATE = { journal_entry_id: 'v', voucher_label: 'A7', amount: 1000, entry_date: '2026-12-01', description: null, reason: 'exact_amount_same_date' }

afterEach(() => {
  vi.unstubAllGlobals()
})

it('books a customer payment past the duplicate warning only with rows that balance, and with those rows', async () => {
  vi.stubGlobal('fetch', async (url: string) =>
    json(200, url.includes('duplicate-payment-check') ? { candidate: CANDIDATE } : { entry_type: 'clearing', lines: ROWS, accounting_method: 'accrual' }),
  )
  const confirmed = vi.fn()
  const props = { open: true, onOpenChange: () => {}, transaction: TRANSACTION as never, isConfirming: false, onConfirm: confirmed, onLinkToExisting: () => {} }
  const page = await renderHook(() => InvoiceMatchDialog(props), undefined)
  const editor = (of: Page) => drawn(of.current).find((el) => el.type === PaymentPreviewLinesCard)!.props.editor
  const anyway = () => control(page, 'create_new_anyway').props.disabled
  expect(anyway()).toBe(false)
  await page.act(() => editor(page).toggleEditing())
  await page.act(() => editor(page).updateLine(1, { amount: '900' }))
  expect(anyway()).toBe(true)

  await page.act(() => editor(page).updateLine(1, { account_number: '3001', amount: '1000' }))
  expect(anyway()).toBe(false)
  await press(page, 'create_new_anyway')
  expect(confirmed).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ force: true, lines: [expect.objectContaining({ account_number: '1930' }), expect.objectContaining({ account_number: '3001', credit_amount: 1000 })] }),
  )
  await page.unmount()
})
