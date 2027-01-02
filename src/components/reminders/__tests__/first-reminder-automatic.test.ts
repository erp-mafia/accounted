/**
 * Turning reminders on: the first reminder goes by itself unless the person
 * switches that off first, and when that second step is refused the sheet
 * says that the reminders are on and wait for approval. Afterwards each step
 * further is confirmed before it is saved, and going back is not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { control, drawn, json, press, redLines, type Drawn, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ company: { id: 'company-1' }, role: 'owner', isSandbox: false }) }))
vi.mock('@/lib/invoices/reminders-enabled', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/reminders-enabled')>()),
  REMINDERS_SENDING_ENABLED: true,
}))

import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import type { AutomaticReminderState } from '@/lib/reminders/automatic'
import { AutomaticRemindersControl } from '../AutomaticRemindersControl'
import { FirstReminderSwitch } from '../FirstReminderSwitch'
import { TurnOnRemindersSheet } from '../TurnOnRemindersSheet'

const STATE: AutomaticReminderState = { scope: 'off', since: null, eligible: false, cleanStreak: 0 }

let writes: Array<[string, unknown]>
let enabled: boolean
let refuseStep: boolean
beforeEach(() => {
  writes = []
  enabled = false
  refuseStep = false
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') {
      const body = JSON.parse(String(init.body)) as { scope?: AutomaticReminderState['scope'] }
      writes.push([url, body])
      if (url === '/api/settings') enabled = true
      if (url === '/api/reminders/automatic') {
        return refuseStep ? json(500, { error: { code: 'INTERNAL_ERROR' } }) : json(200, { data: { ...STATE, scope: body.scope } })
      }
      return json(200, { data: {} })
    }
    if (url.startsWith('/api/reminders/overview')) {
      return json(200, {
        data: {
          available: true, enabled, enabledAt: enabled ? '2026-12-20T09:00:00Z' : null, collectionsConnected: false, offerableCount: 0,
          schedule: { days: [10, 20, 30] }, overdueCount: 0, pickable: [], pickableTruncated: false, automatic: STATE,
        },
      })
    }
    return json(404, {})
  })
})
afterEach(() => vi.unstubAllGlobals())

const settle = (page: Page) =>
  page.act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  })
const propsOf = (page: Page, component: unknown) => drawn(page.current).find((el) => el.type === component)?.props

describe('turning reminders on', () => {
  async function sheet() {
    // The sheet only opens its content, behind the product's switch: the content is drawn.
    const { type, props } = TurnOnRemindersSheet({ open: true, onOpenChange: () => {} }) as Drawn
    const page = await renderHook(() => (type as (props: object) => unknown)(props), undefined)
    await settle(page)
    return page
  }

  it('lets the first reminder go by itself, preselected, once reminders are on', async () => {
    const page = await sheet()
    expect(propsOf(page, FirstReminderSwitch)).toMatchObject({ checked: true, disabled: false })
    await press(page, 'turn_on')
    await settle(page)
    expect(writes.map(([url]) => url)).toEqual(['/api/settings', '/api/reminders/automatic'])
    expect(writes[1]![1]).toEqual({ scope: 'first' })
    expect(redLines(page)).toEqual([])
    await page.unmount()
  })

  it('leaves every reminder to a person when the switch is off', async () => {
    const page = await sheet()
    await page.act(() => propsOf(page, FirstReminderSwitch)!.onCheckedChange(false))
    await press(page, 'turn_on')
    await settle(page)
    expect(writes.map(([url]) => url)).toEqual(['/api/settings'])
    await page.unmount()
  })

  it('says that reminders are on and wait for approval when the second step is refused', async () => {
    refuseStep = true
    const page = await sheet()
    await press(page, 'turn_on')
    await settle(page)
    expect(redLines(page)).toEqual([expect.stringContaining('first_not_saved')])
    expect(propsOf(page, AutomaticRemindersControl)).toMatchObject({ state: { scope: 'off' } })
    await page.unmount()
  })
})

describe('the steps afterwards', () => {
  const open = (state: Partial<AutomaticReminderState>, offerOnly = false) =>
    renderHook(() => AutomaticRemindersControl({ state: { ...STATE, ...state }, offerOnly }), undefined)
  const confirm = (page: Page) => page.act(() => propsOf(page, ConfirmDialog)!.onConfirm())

  it('confirms the first step before saving it, and goes back without asking', async () => {
    const page = await open({})
    await page.act(() => propsOf(page, FirstReminderSwitch)!.onCheckedChange(true))
    expect(writes).toEqual([])
    expect(propsOf(page, ConfirmDialog)).toMatchObject({ open: true, title: 'first_confirm_title', description: 'first_confirm_body' })
    await confirm(page)
    expect(writes).toEqual([['/api/reminders/automatic', { scope: 'first' }]])
    await page.unmount()

    writes = []
    const on = await open({ scope: 'first' })
    await on.act(() => propsOf(on, FirstReminderSwitch)!.onCheckedChange(false))
    await settle(on)
    expect(writes).toEqual([['/api/reminders/automatic', { scope: 'off' }]])
    await on.unmount()
  })

  it('offers every level only after the clean batches', async () => {
    const early = await open({ scope: 'first' })
    expect(() => control(early, 'automatic_turn_on')).toThrow()
    await early.unmount()

    const page = await open({ scope: 'first', eligible: true })
    await press(page, 'automatic_turn_on')
    expect(propsOf(page, ConfirmDialog)).toMatchObject({ open: true, title: 'automatic_confirm_title' })
    await confirm(page)
    expect(writes).toEqual([['/api/reminders/automatic', { scope: 'all' }]])
    await page.unmount()
  })

  it('after an approved batch shows only a step that can be taken', async () => {
    const off = await open({}, true)
    expect(control(off, 'first_turn_on')).toBeTruthy()
    await off.unmount()
    for (const state of [{ scope: 'first' as const }, { scope: 'all' as const, eligible: true }]) {
      const page = await open(state, true)
      expect(page.current).toBeNull()
      await page.unmount()
    }
  })
})
