import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { drawn, json, press, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  // The key stands for its text: the tests press by it.
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => {
  const router = { push: () => {}, replace: () => {} }
  const params = new URLSearchParams()
  return { useRouter: () => router, useSearchParams: () => params }
})
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))

import { DestructiveConfirmDialog } from '@/components/ui/destructive-confirm-dialog'
import RecurringInvoicesPage from '../invoices/recurring/page'

/** A schedule that ran in October. The server creates an invoice for a press that names its last run, and loses the first answer. */
async function opened(row: { auto_send?: boolean; next_run_date?: string } = {}) {
  let lastRun = '2026-10-06T07:00:00+00:00'
  let created = 0
  let lose = true
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') {
      return json(200, { data: [{ id: 's-1', name: 'Serviceavtal', status: 'active', interval_months: 1, day_of_month: 6, next_run_date: '2026-12-06', generated_count: 2, last_run_at: lastRun, last_run_warning: null, items: [], ...row }] })
    }
    const { expected_last_run_at: seen } = JSON.parse(String(init.body ?? '{}')) as { expected_last_run_at?: string | null }
    if (seen !== undefined && seen !== lastRun) return json(409, { error: { code: 'RECURRING_RUN_IN_PROGRESS', message: 'Ingen ny faktura skapades.' } })
    created += 1
    lastRun = `2026-11-02T09:00:0${created}+00:00`
    if (lose) {
      lose = false
      throw new TypeError('Failed to fetch')
    }
    return json(200, { data: { invoiceId: `inv-${created}`, warning: null } })
  })
  const page: Page = await renderHook(() => RecurringInvoicesPage(), undefined)
  const confirm = () => drawn(page.current).find((el) => el.type === DestructiveConfirmDialog)!.props
  return {
    page,
    confirm,
    created: () => created,
    runNow: () => press(page, 'run_now'),
    // As DestructiveConfirmDialog does: it stays open while the action says why it failed.
    yes: () => page.act(async () => {
      if ((await confirm().onConfirm()) !== false) confirm().onOpenChange(false)
    }),
    close: () => page.act(() => confirm().onOpenChange(false)),
  }
}

beforeEach(() => {
  // The watch a red line starts (lost-failure.ts) must not outlive its test.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('an answer that is lost and the press after it make one invoice', async () => {
  const { page, confirm, created, runNow, yes } = await opened()
  await runNow()
  await yes()
  const said = [confirm().failure]
  await yes()
  expect(created()).toBe(1)
  said.push(confirm().failure)
  expect(said).toEqual(['run_now_no_answer', 'run_now_failed_title: Ingen ny faktura skapades.'])
  expect(confirm().open).toBe(true)
  await page.unmount()
})

it('a person who has seen the invoice can make another from the row', async () => {
  const { page, confirm, created, runNow, yes, close } = await opened()
  await runNow()
  await yes()
  await close()

  await runNow()
  await yes()
  expect(created()).toBe(2)
  expect(confirm().open).toBe(false)
  await page.unmount()
})

it.each([
  [{ auto_send: true, next_run_date: '2999-01-06' }, 'run_now_confirm_sends run_now_confirm_keeps'],
  [{ auto_send: false, next_run_date: '2020-01-06' }, 'run_now_confirm_draft run_now_confirm_replaces'],
])('the confirm says what this schedule will do (%o)', async (row, said) => {
  const { page, confirm, runNow } = await opened(row)
  await runNow()
  expect(confirm().description).toBe(said)
  await page.unmount()
})
