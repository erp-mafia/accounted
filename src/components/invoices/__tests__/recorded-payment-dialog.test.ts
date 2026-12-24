import { describe, expect, it, vi } from 'vitest'
import { control, drawn, redLines, textOf, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  // The key stands for its text: the tests press by it.
  const t = Object.assign((key: string) => key, { rich: (key: string) => key })
  return { useTranslations: () => t }
})

import { Dialog } from '@/components/ui/dialog'
import { paymentOnFile, RecordedPaymentDialog, type PaymentOnFile } from '../RecordedPaymentDialog'

const PAYMENT: PaymentOnFile = {
  journal_entry_id: 'je-1',
  voucher: 'E7',
  payment_date: '2026-03-10',
  amount: 400,
  currency: 'SEK',
  recorded_at: '2026-03-10T09:00:00Z',
  invoice_id: 'si-1',
  remaining_amount: 850,
}

const draw = async (over: Partial<Parameters<typeof RecordedPaymentDialog>[0]> = {}) => {
  const onSame = vi.fn()
  const onAnother = vi.fn()
  const page = await renderHook(
    () => RecordedPaymentDialog({ payment: PAYMENT, busy: false, failure: null, onSame, onAnother, ...over }),
    undefined,
  )
  return { page, onSame, onAnother }
}
const says = (page: Page, key: string) => drawn(page.current).some((el) => textOf(el) === key)

describe('RecordedPaymentDialog', () => {
  it('takes the same payment as the answer when it is closed, and another one only when it is pressed', async () => {
    const { page, onSame, onAnother } = await draw()
    await page.act(() => drawn(page.current).find((el) => el.type === Dialog)!.props.onOpenChange(false))
    await page.act(() => control(page, 'same').props.onClick())
    expect(onSame).toHaveBeenCalledTimes(2)
    expect(onAnother).not.toHaveBeenCalled()
    await page.act(() => control(page, 'another').props.onClick())
    expect(onAnother).toHaveBeenCalledTimes(1)
    await page.unmount()
  })

  it('offers one more only when the invoice has room for it', async () => {
    const full = await draw({ payment: { ...PAYMENT, remaining_amount: 399 } })
    expect([says(full.page, 'another'), says(full.page, 'another_hint'), says(full.page, 'same')]).toEqual([false, false, true])
    await full.page.unmount()
    const exact = await draw({ payment: { ...PAYMENT, remaining_amount: 400 } })
    expect(says(exact.page, 'another')).toBe(true)
    await exact.page.unmount()
  })

  it('waits for the answer to another one, and says why it was refused', async () => {
    const { page } = await draw({ busy: true, failure: 'refused' })
    expect(['another', 'same'].map((name) => control(page, name).props.disabled)).toEqual([true, true])
    expect(redLines(page)).toEqual(['refused'])
    await page.unmount()
  })
})

describe('paymentOnFile', () => {
  it('reads the payment off the refusal, and nothing off any other answer', () => {
    expect(paymentOnFile({ error: { code: 'PAYMENT_ALREADY_RECORDED', details: PAYMENT } })).toEqual(PAYMENT)
    for (const body of [null, {}, 'x', { error: 'Unauthorized' }, { error: { code: 'SI_PAID_FAILED', details: PAYMENT } }]) {
      expect(paymentOnFile(body)).toBeNull()
    }
  })
})
