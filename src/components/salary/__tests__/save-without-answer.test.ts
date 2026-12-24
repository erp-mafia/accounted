import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { drawn, json, press, redLines, textOf, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ role: 'owner' }) }))
vi.mock('@/lib/reference-data/hooks', () => {
  const roster = { employees: [] }
  return { useEmployees: () => roster }
})
vi.mock('@/components/ui/use-toast', () => ({ toast: () => {}, useToast: () => ({ toast: () => {} }) }))

import { AttnLine } from '@/components/ui/attn-line'
import { EmployeeBenefitsPanel } from '../EmployeeBenefitsPanel'
import { PayTypesPanel } from '../pay-types/PayTypesPanel'
import { ShiftPremiumRulesPanel } from '../premium-rules/ShiftPremiumRulesPanel'

/** The requests, in order: "GET /api/...". */
let requests: string[]
/** What the list holds, or null when the connection is gone. */
let list: unknown[] | null
/** What a write gets for an answer. */
let answer: () => Promise<Response>
const noConnection = () => Promise.reject(new TypeError('Failed to fetch'))
const the = (page: Page, prop: string) => drawn(page.current).find((el) => el.props[prop])!.props

beforeEach(() => {
  // The watch a red line starts (lost-failure.ts) must not outlive its test.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  requests = []
  list = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`)
    if (init?.method) return answer()
    return list ? json(200, { data: list }) : noConnection()
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// What was saved after all is in the list: a second benefit would be taxed twice.
describe.each([
  ['no connection', noConnection],
  ['the platform gave up waiting', async () => new Response('<html>Gateway</html>', { status: 504 })],
])('%s: says that it may be saved, and reads the list again', (_what, lost) => {
  beforeEach(() => {
    answer = lost
  })

  it('a benefit', async () => {
    const page = await renderHook(() => EmployeeBenefitsPanel({ employeeId: 'e', canWrite: true }), undefined)
    await press(page, 'benefits_add')
    await press(page, 'form_save')
    expect(redLines(page)).toEqual(['save_no_answer'])
    const url = '/api/salary/employees/e/benefits'
    expect(requests).toEqual([`GET ${url}`, `POST ${url}`, `GET ${url}`])
    await page.unmount()
  })

  it.each([
    ['a pay type', PayTypesPanel, 'onAction', '/api/salary/pay-types'],
    ['an OB rule', ShiftPremiumRulesPanel, 'onNew', '/api/salary/premium-rules'],
  ])('%s', async (_name, panel, open, url) => {
    const page = await renderHook(() => panel(), undefined)
    await page.act(() => the(page, open)[open]())
    await page.act(() => the(page, 'onSave').onSave())
    expect(the(page, 'onSave')).toMatchObject({ serverError: 'save_no_answer', saving: false })
    expect(requests.filter((request) => request.endsWith(url))).toEqual([`GET ${url}`, `POST ${url}`, `GET ${url}`])
    await page.unmount()
  })
})

// The list on screen is then the one from before the save.
describe('a list that could not be read again says so', () => {
  const stale = (page: Page) => drawn(page.current).filter((el) => el.type === AttnLine).map((el) => textOf(el.props.children))

  it('the benefits', async () => {
    answer = noConnection
    list = [{ id: 'b', benefit_type: 'meals', description: '', valid_from: '2026-01-01', valid_to: null, monthly_value: 100 }]
    const page = await renderHook(() => EmployeeBenefitsPanel({ employeeId: 'e', canWrite: true }), undefined)
    await press(page, 'benefits_add')
    expect(stale(page)).toEqual([])
    list = null
    await press(page, 'form_save')
    expect(stale(page)).toEqual(['refresh_failed'])
    await page.unmount()
  })

  it('the pay types', async () => {
    answer = noConnection
    list = [{ id: 'p', code: '010', name: 'Månadslön', item_type: 'other', account_number: null, default_unit_price: null, employee_reportable: false, is_active: true }]
    const page = await renderHook(() => PayTypesPanel(), undefined)
    await press(page, 'new')
    expect(stale(page)).toEqual([])
    list = null
    await page.act(() => the(page, 'onSave').onSave())
    expect(stale(page)).toEqual(['load_failed'])
    await page.unmount()
  })

  it('the OB rules', async () => {
    answer = noConnection
    list = [{ id: 'r', name: 'Kväll' }]
    const page = await renderHook(() => ShiftPremiumRulesPanel(), undefined)
    await page.act(() => the(page, 'onNew').onNew())
    expect(stale(page)).toEqual([])
    list = null
    await page.act(() => the(page, 'onSave').onSave())
    expect(stale(page)).toEqual(['load_failed'])
    await page.unmount()
  })
})
