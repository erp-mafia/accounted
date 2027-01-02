import { afterEach, expect, it, vi } from 'vitest'
import { drawn, json, press, textOf } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

const toast = vi.hoisted(() => vi.fn())
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast }) }))
vi.mock('next-intl', () => {
  // The key stands for its text: the test presses and reads by it.
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})

import LinkVoucherPicker from '../LinkVoucherPicker'

afterEach(() => vi.unstubAllGlobals())

it('says what the sale or the registration booked before the link could not finish, and hands it on', async () => {
  const warnings = [{ code: 'ACCRUAL_SCHEDULE_FAILED', message: 'Periodiseringen saknas.', message_en: 'No accrual schedule.' }]
  const voucher = { journal_entry_id: 'v', voucher_series: 'A', voucher_number: 7, entry_date: '2026-12-01', description: '', ar_credit_amount: 100, currency: 'SEK', confidence: 1 }
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) =>
    json(200, init?.method === 'POST' ? { data: { reconciled_transaction_id: null }, warnings } : { data: { candidates: [voucher] } }),
  )
  const onLinked = vi.fn()
  const page = await renderHook(() => LinkVoucherPicker({ invoiceId: 'i', invoiceCurrency: 'SEK', onLinked, onCancel: () => {} }), undefined)
  await page.act(() => drawn(page.current).find((el) => el.type === 'button' && textOf(el).startsWith('A7'))!.props.onClick())
  await press(page, 'confirm')
  await page.unmount()

  expect(toast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: 'link_success_title', variant: 'destructive' }))
  expect(textOf(toast.mock.calls[0]![0].description)).toBe('Periodiseringen saknas.')
  expect(onLinked).toHaveBeenCalledExactlyOnceWith(warnings)
})
