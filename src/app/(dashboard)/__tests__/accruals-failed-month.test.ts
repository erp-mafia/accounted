import { afterEach, expect, it, vi } from 'vitest'
import { drawn, json, textOf, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'
import { AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/components/ui/use-toast', () => ({ toast, useToast: () => ({ toast }) }))

import AccrualsPage from '../bookkeeping/periodiseringar/page'

const schedule = (id: string, status: string, lastError: string | null) => ({
  id, status, description: id, source_kind: 'supplier_invoice', supplier_invoice_id: null, invoice_id: null,
  balance_account: '1790', target_account: '5010', period_start: '2026-10-01', period_end: '2026-10-31', total_amount: 100,
  installments: [{ id: `${id}-1`, period_month: '2026-10-01', amount: 100, status: status === 'active' ? 'pending' : 'posted', last_error: lastError, journal_entry_id: null }],
})

async function openPage(lastError: string | null) {
  const reads: string[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return json(200, { data: { posted: 0, failed: 1 } })
    reads.push(url)
    return json(200, { data: [schedule('open', 'active', lastError), schedule('done', 'completed', null)], due_count: 1 })
  })
  const page: Page = await renderHook(() => AccrualsPage(), undefined)
  await page.act(() => {})
  const line = () => textOf(drawn(page.current).find((el) => el.type === AttnLine)?.props.children)
  return { page, reads, line }
}

afterEach(() => {
  vi.unstubAllGlobals()
  toast.mockClear()
})

it('says that a month failed, not that it is booked by itself every night', async () => {
  const failed = await openPage('Perioden är låst')
  expect(failed.line()).toBe('blocked_months')
  await failed.page.unmount()

  const waiting = await openPage(null)
  expect(waiting.line()).toContain('due_months')
  await waiting.page.unmount()
})

it('marks the row that holds the failed month, which the notice says to open', async () => {
  const marked = async (lastError: string | null) => {
    const { page } = await openPage(lastError)
    const badges = drawn(page.current).filter((el) => el.type === Badge).map((el) => textOf(el.props.children))
    await page.unmount()
    return badges
  }
  expect(await marked('Perioden är låst')).toEqual(['installment_error'])
  expect(await marked(null)).toEqual([])
})

it('reads the schedules once and lets the segment pick among them', async () => {
  const { page, reads } = await openPage(null)
  const rows = () => drawn(page.current).flatMap((el) => (el.type === 'span' && ['open', 'done'].includes(el.props.title) ? [el.props.title] : []))
  expect(rows()).toEqual(['open'])
  const segment = drawn(page.current).find((el) => Array.isArray(el.props.options) && el.props.onChange)!
  await page.act(() => segment.props.onChange('completed'))
  expect(rows()).toEqual(['done'])
  expect(reads).toEqual(['/api/bookkeeping/accruals?status=all'])
  await page.unmount()
})

it('keeps the confirm open with the reason when a month fails to book', async () => {
  const { page } = await openPage(null)
  const confirm = drawn(page.current).find((el) => el.props.title === 'post_confirm_title')!
  await page.act(async () => {
    expect(await confirm.props.onConfirm()).toBe('post_partial_description')
  })
  expect(toast).not.toHaveBeenCalled()
  await page.unmount()
})
