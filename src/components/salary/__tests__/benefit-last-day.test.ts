import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { control, drawn, json, press, type, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string, values?: { name: string }) => (values ? `${key} ${values.name}` : key)
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
const toasts = vi.hoisted(() => [] as Array<{ title?: string; description?: string }>)
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: (said: { title?: string }) => void toasts.push(said) }) }))

import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { EmployeeBenefitsPanel } from '../EmployeeBenefitsPanel'

const URL = '/api/salary/employees/e/benefits'
const car = { id: 'car', benefit_type: 'car', description: 'Volvo', valid_from: '2026-02-01', valid_to: null as string | null, monthly_value: 5000, is_active: true }

/** The writes, in order, with what they sent. */
let writes: Array<{ request: string; sent: unknown }>
let answer: () => Response | Promise<Response>

beforeEach(() => {
  writes = []
  toasts.length = 0
  answer = () => json(200, { data: {} })
})
afterEach(() => {
  vi.unstubAllGlobals()
})

const open = async (benefit: typeof car, canWrite = true) => {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (!init?.method) return json(200, { data: [benefit] })
    writes.push({ request: `${init.method} ${url}`, sent: init.body ? JSON.parse(String(init.body)) : undefined })
    return answer()
  })
  return renderHook(() => EmployeeBenefitsPanel({ employeeId: 'e', canWrite }), undefined)
}
const asked = (page: Page) => drawn(page.current).filter((el) => el.type === ConfirmDialog && el.props.open).map((el) => el.props)
/** Presses the open dialog's own button: what it says when it stays open. */
async function confirm(page: Page) {
  let said: unknown
  await page.act(async () => {
    said = await asked(page)[0].onConfirm()
  })
  return said
}

describe('the last day of a registered benefit', () => {
  it('is set on an ongoing one', async () => {
    const page = await open(car)
    await press(page, 'benefits_end')
    await type(page, 'end_valid_to', '2027-01-15')
    expect(await confirm(page)).toBeUndefined()
    expect(writes).toEqual([{ request: `PATCH ${URL}/car`, sent: { valid_to: '2027-01-15' } }])
    expect(toasts).toEqual([{ title: 'benefits_end_saved' }])
    await page.unmount()
  })

  it('is taken away again by saying that the benefit goes on', async () => {
    const page = await open({ ...car, valid_to: '2027-01-15' })
    await press(page, 'benefits_change_end')
    await page.act(() => control(page, 'end_goes_on', 0, 'onCheckedChange').props.onCheckedChange(true))
    await confirm(page)
    expect(writes).toEqual([{ request: `PATCH ${URL}/car`, sent: { valid_to: null } }])
    expect(toasts).toEqual([{ title: 'benefits_end_cleared' }])
    await page.unmount()
  })

  // The date field hands over '' for a text it cannot read ("10 jan"): that is no answer.
  it.each([null, '2027-01-15'])('cannot be saved without a date (stored: %s)', async (valid_to) => {
    const page = await open({ ...car, valid_to })
    await press(page, valid_to ? 'benefits_change_end' : 'benefits_end')
    expect(asked(page)[0].confirmDisabled).toBe(false)
    await type(page, 'end_valid_to', '')
    expect(asked(page)[0].confirmDisabled).toBe(true)
    await page.unmount()
  })

  it('says in the dialog why it was not saved, or that it may have been', async () => {
    const page = await open(car)
    await press(page, 'benefits_end')
    answer = () => json(500, { error: { code: 'DB_PERMISSION_DENIED' } })
    expect(await confirm(page)).toMatch(/^benefits_save_failed: ./)
    answer = () => Promise.reject(new TypeError('Failed to fetch'))
    expect(await confirm(page)).toBe('save_no_answer')
    expect(toasts).toEqual([])
    await page.unmount()
  })
})

describe('removing a benefit', () => {
  it('asks first, and leads to the last day for one that has ended', async () => {
    const page = await open(car)
    await press(page, 'benefits_remove')
    expect(writes).toEqual([])
    const [question] = asked(page)
    expect(question).toMatchObject({ title: 'benefits_remove_title Volvo', secondaryLabel: 'benefits_end' })
    await page.act(() => {
      question.onOpenChange(false)
      question.onSecondary()
    })
    expect(asked(page).map((dialog) => dialog.title)).toEqual(['benefits_end_title Volvo'])
    expect(writes).toEqual([])
    await page.unmount()
  })

  it('removes one entered by mistake, and says when it stays in the history', async () => {
    const page = await open({ ...car, valid_to: '2026-12-31' })
    await press(page, 'benefits_remove')
    expect(asked(page)[0].secondaryLabel).toBeUndefined()
    answer = () => json(200, { data: { deleted: false, deactivated: true } })
    expect(await confirm(page)).toBeUndefined()
    expect(writes).toEqual([{ request: `DELETE ${URL}/car`, sent: undefined }])
    expect(toasts).toEqual([{ title: 'benefits_removed', description: 'benefits_deactivated_hint' }])
    await page.unmount()
  })

  it('stays in its question when it was refused, or may have been carried out', async () => {
    const page = await open({ ...car, description: 'Bilförmån' })
    await press(page, 'benefits_remove')
    expect(asked(page)[0].title).toBe('benefits_remove_title benefits_type_car')
    answer = () => json(500, { error: { code: 'INTERNAL_ERROR' } })
    expect(await confirm(page)).toBe('benefits_remove_failed')
    answer = () => Promise.reject(new TypeError('Failed to fetch'))
    expect(await confirm(page)).toBe('benefits_remove_no_answer')
    expect(toasts).toEqual([])
    await page.unmount()
  })
})

it('a reader sees the benefit without its actions', async () => {
  const page = await open(car, false)
  await expect(press(page, 'benefits_end')).rejects.toThrow('nothing on the page is named benefits_end')
  await expect(press(page, 'benefits_remove')).rejects.toThrow('nothing on the page is named benefits_remove')
  await page.unmount()
})
