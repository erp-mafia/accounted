import { describe, expect, it, vi } from 'vitest'
import { control, drawn, redLines } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  // The key stands for its text: the tests press by it.
  const t = Object.assign((key: string) => key, { rich: (key: string) => key })
  return { useTranslations: () => t }
})

import { Dialog, DialogContent } from '@/components/ui/dialog'
import { paymentOnFile, RecordedPaymentDialog, type PaymentOnFile } from '../RecordedPaymentDialog'

const PAYMENT: PaymentOnFile = {
  journal_entry_id: 'je-1',
  voucher: 'E7',
  payment_date: '2026-03-10',
  amount: 400,
  currency: 'SEK',
  recorded_at: '2026-03-10T09:00:00Z',
  invoice_id: 'si-1',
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

  // The Enter that sent the payment again must not book it: left to itself the dialog opens on its first button, another one.
  it('opens on the answer that books nothing', async () => {
    const { page } = await draw()
    const focus = vi.fn()
    control(page, 'same').props.ref.current = { focus }
    const event = { preventDefault: vi.fn() }
    drawn(page.current).find((el) => el.type === DialogContent)!.props.onOpenAutoFocus(event)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledTimes(1)
    await page.unmount()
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
