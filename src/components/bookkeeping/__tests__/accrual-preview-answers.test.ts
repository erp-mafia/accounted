/**
 * "Ändra periodisering" and "Ny periodisering" confirm only the months that
 * were previewed. The answer used to stand beside the fields it came from, so
 * a preview that failed, or a field changed while the answer was on its way,
 * left the months of something else on the screen with the button enabled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { drawn, held, json, press, textOf, type, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))
vi.mock('@/contexts/CompanyContext', () => ({ useCompanyOptional: () => null }))
vi.mock('@/lib/reference-data/hooks', () => ({ useFiscalPeriods: () => ({ periods: [] }) }))

import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { LateReveal } from '@/components/ui/skeleton'
import { AccrualReleaseDaySelect } from '../AccrualReleaseDaySelect'
import { AccrualReplanDialog, type ReplannableSchedule } from '../AccrualReplanDialog'
import { ManualAccrualDialog } from '../ManualAccrualDialog'

/** What was asked of the periodisering, in order. What is left on an account is read beside it. */
let sent: Array<Record<string, unknown>>
/** What it gets for an answer. */
let answer: () => Promise<Response>
const noConnection = () => Promise.reject(new TypeError('Failed to fetch'))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  sent = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init) {
      sent.push(JSON.parse(String(init.body)))
      return answer()
    }
    const account = new URLSearchParams(url.split('?')[1]).get('balance_account')
    return json(200, { data: { balance_account: account, deferral: true, available_sek: 6000 } })
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const dialog = (page: Page) => drawn(page.current).find((el) => el.type === ConfirmDialog)!.props
const says = (page: Page, key: string) => drawn(page.current).some((el) => textOf(el) === key)
/** Past the quarter of a second a field waits before it asks. */
const pause = (page: Page) => page.act(async () => void (await vi.advanceTimersByTimeAsync(250)))

describe('Ändra periodisering', () => {
  const schedule: ReplannableSchedule = {
    id: 'schedule-1',
    status: 'active',
    direction: 'expense',
    balance_account: '1710',
    description: 'Lokalhyra',
    period_start: '2026-10-01',
    period_end: '2027-03-31',
    release_day: null,
    total_amount: 6000,
    installments: [{ status: 'pending', amount: 6000 }],
  }
  const opened = () =>
    renderHook(() => AccrualReplanDialog({ schedule, onOpenChange: () => {}, onReplanned: () => {} }), undefined)

  beforeEach(() => {
    const month = { period_month: '2026-10-01', amount: 6000, booking_date: '2026-10-01' }
    answer = async () => json(200, { data: { remaining_amount: 6000, before: [month], after: [month] } })
  })

  it('does not confirm a date whose preview failed on the preview of the date before it', async () => {
    const page = await opened()
    await type(page, 'accrual-replan-end', '2027-06-30')
    await pause(page)
    expect(dialog(page).confirmDisabled).toBe(false)

    answer = noConnection
    await type(page, 'accrual-replan-end', '2027-12-31')
    expect(dialog(page).confirmDisabled).toBe(true)
    await pause(page)
    expect(dialog(page).confirmDisabled).toBe(true)
    await page.unmount()
  })

  it('waits for nothing when the date is cleared, and is not confirmed without one', async () => {
    const page = await opened()
    await type(page, 'accrual-replan-end', '2027-06-30')
    await type(page, 'accrual-replan-end', '')
    await pause(page)
    expect(drawn(page.current).some((el) => el.type === LateReveal)).toBe(false)
    expect(says(page, 'replan_unchanged')).toBe(true)

    await type(page, 'accrual-replan-name', 'Kontorshyra')
    expect(dialog(page).confirmDisabled).toBe(true)
    expect(sent).toEqual([])
    await page.unmount()
  })

  it('confirms a new name alone, which moves no month, without a preview', async () => {
    const page = await opened()
    await type(page, 'accrual-replan-name', 'Kontorshyra')
    await pause(page)
    expect(sent).toEqual([])
    expect(dialog(page).confirmDisabled).toBe(false)
    await page.act(() => dialog(page).onConfirm())
    expect(sent).toEqual([{ description: 'Kontorshyra' }])
    await page.unmount()
  })

  it('sends the months that were previewed, and the new name with them', async () => {
    const page = await opened()
    await type(page, 'accrual-replan-end', '2027-06-30')
    await pause(page)
    await type(page, 'accrual-replan-name', '')
    expect(dialog(page).confirmDisabled).toBe(true)
    await type(page, 'accrual-replan-name', 'Kontorshyra')
    expect(dialog(page).confirmDisabled).toBe(false)
    await page.act(() => dialog(page).onConfirm())
    expect(sent).toEqual([
      { period_end: '2027-06-30', dry_run: true },
      { period_end: '2027-06-30', description: 'Kontorshyra' },
    ])
    await page.unmount()
  })
})

describe('Ny periodisering', () => {
  /** The dialog with a whole plan of three months typed into it. */
  async function filled() {
    const page = await renderHook(
      () => ManualAccrualDialog({ open: true, onOpenChange: () => {}, onCreated: () => {} }),
      undefined,
    )
    await type(page, 'manual-accrual-target', '5010')
    await type(page, 'manual-accrual-start', '2027-01-01')
    await type(page, 'manual-accrual-months', '3')
    await type(page, 'manual-accrual-description', 'Lokalhyra')
    await pause(page)
    return page
  }
  const preview = () => json(200, { data: { installments: [{ period_month: '2027-01-01', amount: 6000, booking_date: '2027-01-01' }] } })

  beforeEach(() => {
    answer = async () => preview()
  })

  it('does not create six months on the preview of three', async () => {
    const page = await filled()
    const late = held()
    answer = () => late.answer
    await press(page, 'manual_preview')
    await type(page, 'manual-accrual-months', '6')
    await page.act(() => late.give(preview()))
    expect(dialog(page).confirmDisabled).toBe(true)

    answer = async () => preview()
    await press(page, 'manual_preview')
    expect(dialog(page).confirmDisabled).toBe(false)
    await page.act(() => dialog(page).onConfirm())
    expect(sent.map((plan) => [plan.months, plan.dry_run])).toEqual([[3, true], [6, true], [6, false]])
    await page.unmount()
  })

  it('asks for a new preview when the months book on another day', async () => {
    const page = await filled()
    await press(page, 'manual_preview')
    expect(dialog(page).confirmDisabled).toBe(false)
    await page.act(() => drawn(page.current).find((el) => el.type === AccrualReleaseDaySelect)!.props.onChange('15'))
    expect(dialog(page).confirmDisabled).toBe(true)
    await press(page, 'manual_preview')
    expect(sent.map((plan) => plan.release_day)).toEqual([null, 15])
    await page.unmount()
  })

  it('never says what is left on one account under the number of another', async () => {
    const page = await filled()
    expect(says(page, 'manual_room')).toBe(true)
    await type(page, 'manual-accrual-balance', '1710')
    expect(says(page, 'manual_room')).toBe(false)
    await pause(page)
    expect(says(page, 'manual_room')).toBe(true)
    await page.unmount()
  })
})
