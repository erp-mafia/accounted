import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { control, drawn, held, json, press } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('@/components/ui/use-toast', () => ({ toast: vi.fn(), useToast: () => ({ toast: vi.fn() }) }))
vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})

import { EmployeeExpenseReportsPanel } from '../EmployeeExpenseReportsPanel'
import RegisterExpenseDialog from '@/components/extensions/general/RegisterExpenseDialog'

/** One person's two reports: each proposal names the account their latest claim is on when the list is read. */
let usual: string
let waiting: string[]
let unreadable: boolean
let approved: Promise<Response>
/** The next reading of the list, when the test answers it itself. */
let reading: Promise<Response> | null
let sent: Record<string, unknown>[]
const report = (id: string) => ({
  id, employee_id: 'emp-1', employee_name: 'Test Testsson', expense_date: '2026-12-01', amount_sek: 100, stated_amount_sek: null,
  description: 'Lunch', document_id: null, reading: null, own: false,
  proposal: { description: 'Lunch', expense_date: '2026-12-01', amount: 100, vat_amount: 0, expense_account: '7690', expense_account_name: null, liability_account: usual, liability_is_own: usual !== '2820' },
})

beforeEach(() => {
  usual = '2820'
  waiting = ['r-1', 'r-2']
  unreadable = false
  approved = Promise.resolve(json(200, { data: {} }))
  reading = null
  sent = []
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    if (init?.method) {
      sent.push(JSON.parse(String(init.body)))
      return (await approved).clone()
    }
    if (reading) return reading
    return unreadable ? json(500, {}) : json(200, { data: waiting.map(report) })
  })
})
afterEach(() => vi.unstubAllGlobals())

const panel = (claimsChanged: number) => EmployeeExpenseReportsPanel({ canWrite: true, claimsChanged })
const form = (page: { current: unknown }) => drawn(page.current).find((el) => el.type === RegisterExpenseDialog)

it('one press after a report approved in the form books on the account that was picked there', async () => {
  const page = await renderHook(panel, 0)
  await press(page, 'requests_change')
  usual = '2895'
  waiting = ['r-2']
  await page.act(() => form(page)!.props.onSuccess())
  await page.act(() => form(page)!.props.onOpenChange(false))
  await press(page, 'requests_approve')
  expect(sent).toMatchObject([{ decision: 'approve', liability_account: '2895' }])
  await page.unmount()
})

it('one press after a claim registered on the page books on the account of that claim', async () => {
  const page = await renderHook(panel, 0)
  usual = '2895'
  await page.render(1)
  await press(page, 'requests_approve')
  expect(sent).toMatchObject([{ liability_account: '2895' }])
  await page.unmount()
})

it('one press after a claim registered while another approval was on its way books on the account of that claim', async () => {
  const page = await renderHook(panel, 0)
  const approval = held()
  approved = approval.answer
  await press(page, 'requests_approve')
  // Registered on the page meanwhile: that reading of the list still has the report being approved.
  usual = '2895'
  const rows = held()
  reading = rows.answer
  await page.render(1)
  reading = null
  waiting = ['r-2']
  await page.act(() => approval.give(json(200, { data: {} })))
  await page.act(() => rows.give(json(200, { data: ['r-1', 'r-2'].map(report) })))
  await press(page, 'requests_approve')
  expect(sent).toMatchObject([{ liability_account: '2820' }, { liability_account: '2895' }])
  await page.unmount()
})

it('a proposal that could not be read anew is not booked with one press: the form opens', async () => {
  const page = await renderHook(panel, 0)
  unreadable = true
  await page.render(1)
  expect(control(page, 'requests_approve').props.disabled).toBe(false)
  await press(page, 'requests_approve')
  expect(sent).toEqual([])
  expect(form(page)).toBeDefined()
  await page.unmount()
})
