import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { control, drawn, held, json, press, redLines, textOf, type, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

const toast = vi.hoisted(() => vi.fn())
vi.mock('@/components/ui/use-toast', () => ({ toast, useToast: () => ({ toast }) }))
vi.mock('next-intl', () => {
  // The key stands for its text: the tests press and read by it.
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/contexts/CompanyContext', () => {
  const context = { company: { id: 'company', entity_type: 'aktiebolag' }, role: 'owner' }
  return { useCompany: () => context, useCompanyOptional: () => context, useFreeEmails: () => null }
})
vi.mock('@/components/providers/FiscalScopeProvider', () => ({ useFiscalScope: () => ({ period: null, periodId: null, ready: true }), useUrlFiscalPeriod: () => {} }))
vi.mock('@/lib/reference-data/hooks', () => {
  const none: unknown[] = []
  const reference = { isLoading: false, error: null, articles: none, customers: none, settings: null, accounts: none, dimensions: none, templates: none, periods: [{ id: 'p', period_start: '2000-01-01', period_end: '2099-12-31' }] }
  return new Proxy({}, { has: () => true, get: (_, name) => (name === 'then' ? undefined : () => reference) })
})

import InboxDocumentPicker from '@/components/bookkeeping/InboxDocumentPicker'
import TemplateBookDialog from '@/components/bookkeeping/TemplateBookDialog'
import { ClientLinkDialog } from '@/components/client-link/ClientLinkDialog'
import { EmployeeExpenseReportsPanel } from '@/components/expenses/EmployeeExpenseReportsPanel'
import LinkVoucherPicker from '@/components/invoices/LinkVoucherPicker'
import NewRecurringScheduleDialog from '@/components/invoices/NewRecurringScheduleDialog'
import { SigningLinkRowNote } from '@/components/payments/RequestSigningLinkDialog'
import { ManualMatchMode } from '@/components/reconciliation/ManualMatchMode'
import SpendVoucherPicker from '@/components/spend/SpendVoucherPicker'

const nothing = () => {}
/** What the reads answer, and what the action answers when it is pressed. */
let read: (url: string) => unknown = () => null
let answer: () => Response | Promise<Response>

/** The part of a dialog that holds its state, run as the dialog draws it. */
async function inside(name: string, dialog: () => unknown) {
  const frame = await renderHook(dialog, undefined)
  const part = drawn(frame.current).find((el) => (el.type as { name?: string }).name === name)!
  await frame.unmount()
  return () => (part.type as unknown as (props: unknown) => unknown)(part.props)
}

/** A minute goes, and nothing on the page says the reason. */
const aMinuteLater = () => vi.advanceTimersByTime(60_000)
const saidInToast = (reason: string) =>
  expect(toast).toHaveBeenCalledExactlyOnceWith({ title: expect.stringContaining(reason), variant: 'destructive' })

beforeEach(() => {
  toast.mockClear()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => (init?.method ? answer() : json(200, { data: read(url) })))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a refusal whose place was left while the request ran', () => {
  const VOUCHER = { journal_entry_id: 'v', voucher_series: 'A', voucher_number: 7, entry_date: '2026-12-01', description: '', ap_debit_amount: 100, amount_matches: true, confidence: 1 }
  const pickVoucher = (page: Page) =>
    page.act(() => drawn(page.current).find((el) => el.type === 'button' && textOf(el).startsWith('A7'))!.props.onClick())

  /** Presses, leaves, and only then is refused. */
  async function refusedAfterLeaving(place: () => unknown, start: (page: Page) => Promise<void>) {
    const { answer: refusal, give } = held()
    answer = () => refusal
    const page = await renderHook(place, undefined)
    await start(page)
    await page.unmount()
    await page.act(() => give(json(409, {})))
    aMinuteLater()
  }

  it('a payment that was to be linked to a booked verifikat', async () => {
    read = () => ({ candidates: [VOUCHER] })
    await refusedAfterLeaving(
      () => LinkVoucherPicker({ invoiceId: 'i', invoiceCurrency: 'SEK', onLinked: nothing, onCancel: nothing }),
      async (page) => {
        await pickVoucher(page)
        await press(page, 'confirm')
      },
    )
    saidInToast('link_failed_title: ')
  })

  it('a card expense that was to be linked to a booked verifikat', async () => {
    read = () => ({ candidates: [VOUCHER] })
    const expense = { itemId: 'i', rawSha256: 'x', currentEntryId: null, amount: 100, currency: 'SEK' }
    await refusedAfterLeaving(
      () => SpendVoucherPicker({ ...expense, onLinked: nothing, onCancel: nothing, onStale: nothing }),
      async (page) => {
        await pickVoucher(page)
        await press(page, 'link_confirm_button')
      },
    )
    saidInToast('link_failed: ')
  })

  it('a signing link that was to be cancelled, and still works', async () => {
    const link = { signing_link_id: 'l' } as never
    await refusedAfterLeaving(
      () => SigningLinkRowNote({ link, canCancel: true, onCancelled: nothing }),
      (page) => press(page, 'cancel_link'),
    )
    saidInToast('cancel_link_failed: ')
  })

  it('a recurring invoice that was to be changed', async () => {
    const schedule = {
      id: 's', customer_id: '3f0c1f0e-6f0a-4c5e-9d55-0d3a3c6f7a10', name: 'Hyra', status: 'active', day_of_month: 1, interval_months: 1,
      next_run_date: '2099-01-01', payment_terms_days: 30, currency: 'SEK', auto_send: false,
      items: [{ sort_order: 0, line_type: 'product', description: 'Hyra', quantity: 1, unit: 'st', unit_price: 100, vat_rate: 25 }],
    } as never
    const form = await inside('NewRecurringScheduleForm', () =>
      NewRecurringScheduleDialog({ open: true, onOpenChange: nothing, onSaved: nothing, schedule }),
    )
    await refusedAfterLeaving(form, (page) =>
      page.act(() => void drawn(page.current).find((el) => el.props.onSubmit)!.props.onSubmit({ preventDefault: nothing })),
    )
    saidInToast('update_failed_title: ')
  })

  it('a document that was to be linked, when a search took its row away', async () => {
    read = (url) =>
      url.includes('arkiv') ? [] : [{ inbox_item_id: 'i', document_id: 'd', file_name: 'kvitto.pdf', mime_type: 'application/pdf', supplier_name: null, amount: null, invoice_date: null }]
    const { answer: refusal, give } = held()
    answer = () => refusal
    const page = await renderHook(() => InboxDocumentPicker({ open: true, onClose: nothing, journalEntryId: 'v' }), undefined)
    await page.act(() => void drawn(page.current).find((el) => el.type === 'button' && textOf(el).includes('kvitto.pdf'))!.props.onClick())
    await type(page, 'picker_search_placeholder', 'annan')
    await page.act(() => give(json(409, {})))
    expect(redLines(page)).toEqual([])
    aMinuteLater()
    saidInToast('picker_link_failed')
    await page.unmount()
  })
})

describe('bank rows matched by hand', () => {
  const account = { account_key: '1930', currency: 'SEK', kind: 'bank' } as never
  const window = { from: '2026-12-01', to: '2026-12-31' }

  async function match() {
    read = (url) => {
      const ids = url.includes('unmatched_external') ? ['row'] : url.includes('unmatched_ledger') ? ['entry'] : []
      return { items: ids.map((item_id) => ({ item_id, amount: 100, currency: 'SEK', date: '2026-12-01' })) }
    }
    const page = await renderHook(() => ManualMatchMode({ account, window, onChanged: nothing }), undefined)
    for (const row of ['row', 'entry']) await page.act(() => drawn(page.current).find((el) => el.key === row)!.props.onClick())
    await press(page, 'match_apply')
    return page
  }

  it('say why they were not matched when the page was left', async () => {
    const { answer: refusal, give } = held()
    answer = () => refusal
    const page = await match()
    await page.unmount()
    await page.act(() => give(json(409, {})))
    aMinuteLater()
    saidInToast('toast_failed: ')
  })

  it('say so when the request never got an answer', async () => {
    answer = () => Promise.reject(new TypeError('Failed to fetch'))
    const page = await match()
    expect(redLines(page)).toEqual([expect.stringContaining('toast_failed: ')])
    await page.unmount()
  })
})

it('an expense that could not be approved says why when a colleague had decided it and its row goes', async () => {
  let waiting = [
    {
      id: 'r', employee_name: 'Test Testsson', expense_date: '2026-12-01', amount_sek: 100, stated_amount_sek: null, description: 'Lunch', document_id: null, reading: null, own: false,
      proposal: { description: 'Lunch', expense_date: '2026-12-01', amount: 100, vat_amount: 0, expense_account: '7690', expense_account_name: null },
    },
  ]
  read = () => waiting
  answer = () => {
    waiting = []
    return json(409, {})
  }
  const page = await renderHook(() => EmployeeExpenseReportsPanel({ canWrite: true }), undefined)
  await press(page, 'requests_approve')
  expect(page.current).toBeNull()
  aMinuteLater()
  saidInToast('approve_failed_title: ')
  await page.unmount()
})

it('another template cannot be picked while one is being booked, and does not take over its refusal', async () => {
  const { answer: refusal, give } = held()
  answer = () => refusal
  const line = (account: string, side: string, kind: string) => ({ account, label: account, side, type: kind, ratio: 1 })
  const template = { id: 'a', name: 'a', lines: [line('5410', 'debit', 'business'), line('1930', 'credit', 'settlement')] }
  const page = await renderHook(() => TemplateBookDialog({ open: true, onOpenChange: nothing, onCreated: nothing }), undefined)
  const pick = () => page.act(() => drawn(page.current).find((el) => el.props.onPickLibraryTemplate)!.props.onPickLibraryTemplate(template))
  await pick()
  await type(page, 'tpl-amount', '100')
  await press(page, 'tpl_book')
  expect(control(page, 'tpl_back').props.disabled).toBe(true)
  await page.act(() => give(json(409, {})))
  expect(redLines(page)).toEqual([expect.stringContaining('toast_post_failed: ')])
  await press(page, 'tpl_back')
  await pick()
  expect(redLines(page)).toEqual([])
  await page.unmount()
})

it('a link to a client cannot be cancelled away while it is being sent', async () => {
  read = () => ({ suggested_email: 'kund@example.com', defaults: ['bank'], steps: [], withheld: [], latest: null })
  const { answer: sent, give } = held()
  answer = () => sent
  const body = await inside('ClientLinkDialogBody', () => ClientLinkDialog({ target: { companyId: 'c', name: 'Kunden AB' }, onClose: nothing, onSent: nothing }))
  const page = await renderHook(body, undefined)
  await press(page, 'connect_send_button')
  expect(control(page, 'connect_cancel').props.disabled).toBe(true)
  await page.act(() => give(json(500, {})))
  expect(redLines(page)).toHaveLength(1)
  expect(control(page, 'connect_cancel').props.disabled).toBe(false)
  await page.unmount()
})
