import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { control, drawn, held, json, press, type, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

const library = vi.hoisted(() => ({ templates: [] as unknown[] }))

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => {
  const router = { push: vi.fn(), replace: vi.fn() }
  const params = new URLSearchParams()
  return { useRouter: () => router, useSearchParams: () => params }
})
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }))
vi.mock('@/lib/hooks/use-proposal-preview', () => ({ useProposalPreview: () => ({ lines: [], status: 'idle' }) }))
vi.mock('@/lib/reference-data/hooks', () => {
  const none = { employees: [], accounts: [], cashAccounts: [], settings: null }
  return { useAccounts: () => none, useBookingTemplates: () => library, useCashAccounts: () => none, useCompanySettings: () => none, useEmployees: () => none }
})
vi.mock('@/contexts/CompanyContext', () => ({
  useCapability: () => true,
  useCompanyOptional: () => ({ company: { id: 'company-1', entity_type: 'aktiebolag' }, role: 'owner' }),
}))

import { ClaimantLiabilityField, type ClaimantLiability } from '@/components/expenses/ClaimantLiabilityField'
import ExpensesPage from '../expenses/page'

/** One owner, Kim Berg, whose latest utlägg is on `account`. */
const claimOn = (account: string) => ({
  id: 'c-1', employee_id: null, claimant_name: 'Kim Berg', liability_account: account, created_at: '2026-12-01T00:00:00Z',
  description: 'Taxi', expense_date: '2026-12-01', amount_sek: 100, status: 'paid', awaits_payout: false,
})

/** What the next reading of the list answers, and the utlägg that were sent. */
let list: () => Response | Promise<Response>
let sent: { liability_account: string; lines: { account_number: string; debit_amount: number; credit_amount: number }[] }[]

beforeEach(() => {
  library.templates = []
  list = () => json(200, { data: [claimOn('2893')] })
  sent = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url !== '/api/expense-claims') return json(200, { data: url.includes('/invoice-inbox/') ? { items: [] } : [] })
    if (init?.method !== 'POST') return list()
    sent.push(JSON.parse(String(init.body)))
    return json(200, { data: {} })
  })
})
afterEach(() => vi.unstubAllGlobals())

const settle = (page: Page) => page.act(() => new Promise<void>((done) => setTimeout(done, 0)))
const liability = (page: Page): ClaimantLiability => drawn(page.current).find((el) => el.type === ClaimantLiabilityField)!.props.liability

async function openForm() {
  const page: Page = await renderHook(() => ExpensesPage(), undefined)
  await settle(page)
  await type(page, 'ec_description', 'Lunch')
  await type(page, 'ec_amount', '100')
  return page
}

it('asks for a check of the account when the list could not be read again after an utlägg', async () => {
  list = () => json(200, { data: [claimOn('2895')] })
  const page = await openForm()
  expect(liability(page)).toMatchObject({ account: '2895', valid: true, unread: false })
  await page.act(() => liability(page).pick('2894'))
  const reread = held()
  list = () => reread.answer
  await press(page, 'form_next')
  await press(page, 'book_manuallybook_manually_help')
  await press(page, 'form_register')
  await settle(page)
  expect(sent).toMatchObject([{ liability_account: '2894' }])
  // The rows on the page are from before it: the next one waits for the list, and then says that it was not read.
  expect(liability(page)).toMatchObject({ account: '2895', valid: false })
  reread.give(json(500, {}))
  await settle(page)
  expect(liability(page)).toMatchObject({ account: '2895', valid: true, unread: true })
  await page.unmount()
})

it("books a template saved from another person's utlägg on the account of the person in the form", async () => {
  const cost = (account: string) => ({ account, label: '', side: 'debit', type: 'business', ratio: 0.5 })
  library.templates = [{
    id: 't-1', name: 'Delad lunch', description: null, category: 'other', is_active: true, is_hidden: false, last_used_at: null,
    lines: [cost('6071'), cost('6072'), { account: '2894', label: '', side: 'credit', type: 'settlement', ratio: 1 }],
  }]
  const page = await openForm()
  await press(page, 'form_next')
  await press(page, 'Delad lunch')
  expect(control(page, 'form_register').props.disabled).toBe(false)
  await press(page, 'form_register')
  expect(sent[0].lines).toEqual([
    { account_number: '6071', debit_amount: 50, credit_amount: 0 },
    { account_number: '6072', debit_amount: 50, credit_amount: 0 },
    { account_number: '2893', debit_amount: 0, credit_amount: 100 },
  ])
  await page.unmount()
})
