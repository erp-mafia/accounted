import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { drawn, json, press, redLines, type Page } from '@/tests/drawn'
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

import { EmployeeBenefitsPanel } from '../EmployeeBenefitsPanel'
import { PayTypesPanel } from '../pay-types/PayTypesPanel'
import { ShiftPremiumRulesPanel } from '../premium-rules/ShiftPremiumRulesPanel'

/** The requests, in order: "GET /api/...". A write gets no answer. */
let requests: string[]
const the = (page: Page, prop: string) => drawn(page.current).find((el) => el.props[prop])!.props

beforeEach(() => {
  // The watch a red line starts (lost-failure.ts) must not outlive its test.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  requests = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`)
    if (init?.method) throw new TypeError('Failed to fetch')
    return json(200, { data: [] })
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// What was saved after all is in the list: a second benefit would be taxed twice.
it('a benefit: says that it may be saved, and reads the list again', async () => {
  const page = await renderHook(() => EmployeeBenefitsPanel({ employeeId: 'e', canWrite: true }), undefined)
  await press(page, 'benefits_add')
  await press(page, 'form_save')
  expect(redLines(page)).toEqual(['save_no_answer'])
  const list = '/api/salary/employees/e/benefits'
  expect(requests).toEqual([`GET ${list}`, `POST ${list}`, `GET ${list}`])
  await page.unmount()
})

it.each([
  ['a pay type', PayTypesPanel, 'onAction', '/api/salary/pay-types'],
  ['an OB rule', ShiftPremiumRulesPanel, 'onNew', '/api/salary/premium-rules'],
])('%s: says that it may be saved, and reads the list again', async (_name, panel, open, list) => {
  const page = await renderHook(() => panel(), undefined)
  await page.act(() => the(page, open)[open]())
  await page.act(() => the(page, 'onSave').onSave())
  expect(the(page, 'onSave')).toMatchObject({ serverError: 'save_no_answer', saving: false })
  expect(requests.filter((request) => request.endsWith(list))).toEqual([`GET ${list}`, `POST ${list}`, `GET ${list}`])
  await page.unmount()
})
