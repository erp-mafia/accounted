import { afterEach, expect, it, vi } from 'vitest'
import { control, drawn, json, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('next-intl', () => {
  // The key stands for its text: the tests press by it.
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/components/ui/use-toast', () => ({ toast, useToast: () => ({ toast }) }))

import PaymentFilesPage from '../supplier-invoices/payment-files/page'

/** A payment file that paid 800 kr of an invoice, opened; `paid` is what mark-paid has booked on it. */
async function openFile(remaining: number, paymentDate = '2026-12-01') {
  const paid: number[] = []
  const left = () => remaining - paid.reduce((sum, amount) => sum + amount, 0)
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const { amount } = JSON.parse(String(init.body)) as { amount: number }
      if (paid.includes(amount)) return json(409, { error: { code: 'PAYMENT_ALREADY_RECORDED' } })
      if (amount > left()) return json(400, { error: { code: 'MATCH_SI_AMOUNT_EXCEEDS_REMAINING' } })
      paid.push(amount)
      return json(200, { status: 'partially_paid' })
    }
    const batch = { id: 'file-1', created_at: '2026-12-01T09:00:00Z', format: 'pain001', status: 'created', item_count: 1, settled_count: 0, total_amount: 800 }
    if (!url.endsWith('/file-1')) return json(200, { data: [batch], count: 1 })
    const invoice = { id: 'si-1', status: 'approved', remaining_amount: left(), supplier_invoice_number: 'LF-1', arrival_number: 1 }
    return json(200, {
      data: { ...batch, items: [{ id: 'item-1', supplier_invoice_id: 'si-1', payee_name: 'Leverantör AB', reference: 'LF-1', amount: 800, payment_date: paymentDate, invoice }] },
    })
  })
  const page: Page = await renderHook(() => PaymentFilesPage(), undefined)
  await page.act(() => drawn(page.current).find((el) => el.type === 'tr' && el.props.onClick)!.props.onClick())
  const markAll = () => page.act(() => control(page, 'mark_all_paid').props.onClick())
  return { page, paid, markAll }
}

afterEach(() => {
  vi.unstubAllGlobals()
  toast.mockClear()
})

it('a second press books nothing more on an invoice the file paid in part', async () => {
  const { page, paid, markAll } = await openFile(1250)
  await markAll()
  expect(toast).toHaveBeenLastCalledWith({ title: 'mark_all_result_title', description: undefined })
  await markAll()
  expect(paid).toEqual([800])
  expect(toast).toHaveBeenLastCalledWith({ title: 'mark_all_result_title', description: 'mark_all_result_settled' })
  await page.unmount()
})

// Booked off its bank row already, or the invoice was credited since: the rest is no payment.
it('books nothing, and says why, when less is left than the file paid', async () => {
  const { page, paid, markAll } = await openFile(450)
  await markAll()
  expect(paid).toEqual([])
  expect(toast).toHaveBeenLastCalledWith({ title: 'mark_all_result_title', description: 'mark_all_result_failed' })
  await page.unmount()
})

it('offers no booking of a payment dated ahead, which the door refuses', async () => {
  const { page } = await openFile(800, '2999-12-01')
  const texts = drawn(page.current).flatMap((el) => [el.props.children].flat(Infinity))
  expect(texts).not.toContain('mark_all_paid')
  expect(texts.join(' ')).toContain('mark_all_from')
  await page.unmount()
})
