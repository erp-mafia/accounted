import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { control, drawn, held, json, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  // The key stands for its text: the tests read by it.
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }))

import { VoucherChoiceList } from '@/components/bookkeeping/VoucherChoiceList'
import { LinkBookedVoucherDialog } from '../LinkBookedVoucherDialog'

const voucher = (warnings: unknown[] = []) => ({
  journal_entry_id: 'je-1',
  label: 'B45',
  entry_date: '2026-03-02',
  description: 'Leverantörsfaktura 7781',
  warnings,
})
const offer = (candidates: unknown[]) => json(200, { data: { candidates, more: 0 } })

// The dialog tells its openings apart by the clock, and two of them here can fall in the same millisecond.
let clock = Date.now()
const open = () => {
  vi.setSystemTime((clock += 1000))
  return renderHook(
    () =>
      LinkBookedVoucherDialog({
        ledger: 'supplier',
        invoiceId: 'si-1',
        amount: 10000,
        currency: 'SEK',
        onOpenChange: vi.fn(),
        onLinked: vi.fn(async () => {}),
      }),
    undefined,
  )
}
const waits = (page: Page) => drawn(page.current).some((el) => el.props.role === 'status')
const offered = (page: Page) =>
  drawn(page.current)
    .filter((el) => el.type === VoucherChoiceList)
    .flatMap((el) => drawn(VoucherChoiceList(el.props as ComponentProps<typeof VoucherChoiceList>)))
    .filter((el) => el.props.role === 'radio')
    .map((el) => [el.key, el.props['aria-checked']])
const canLink = (page: Page) => !control(page, 'confirm').props.disabled

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('LinkBookedVoucherDialog', () => {
  // An SIE file imported between two openings can bring the verifikat, or one that corrects it.
  it.each([
    ['found none', []],
    ['found the one', [voucher()]],
  ])('waits for a new answer when it is opened again, though the last one %s', async (_what, before) => {
    const fetched = vi.fn(async () => offer(before))
    vi.stubGlobal('fetch', fetched)
    const first = await open()
    expect(waits(first)).toBe(false)
    expect(offered(first)).toEqual(before.map(() => ['je-1', true]))
    await first.unmount()

    const late = held()
    fetched.mockImplementation(() => late.answer)
    vi.stubGlobal('fetch', fetched)
    const again = await open()
    expect(waits(again)).toBe(true)
    expect(canLink(again)).toBe(false)

    await again.act(() => late.give(offer([voucher([{ code: 'LINK_TAKEN_BACK', message_sv: 'B46 kan rätta det', message_en: 'B46 may correct it' }])])))
    expect(waits(again)).toBe(false)
    expect(offered(again)).toEqual([['je-1', false]])
    expect(canLink(again)).toBe(false)
    await again.unmount()
  })
})
