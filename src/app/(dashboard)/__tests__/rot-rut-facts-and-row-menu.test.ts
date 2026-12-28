import { afterEach, expect, it, vi } from 'vitest'
import { drawn, json, textOf, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'
import { Button } from '@/components/ui/button'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'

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

import RotRutOverviewPage from '../invoices/rot-rut/page'

afterEach(() => vi.unstubAllGlobals())

const request = (status: string) => ({
  id: status, name: status, deduction_type: 'rut', status, requested_total: 100, decided_total: null, file_name: 'f.xml', file_document_id: 'doc',
  created_at: '2026-12-01T09:00:00Z', submitted_at: null, decided_at: null, settlement_journal_entry_id: null, reclaim_journal_entry_id: null,
  reclaimed_at: null, skv_referensnummer: null, items: [],
})

async function openPage(requests: unknown[]): Promise<Page> {
  vi.stubGlobal('fetch', async (url: string) =>
    json(200, { data: new URL(url, 'https://app.example').searchParams.has('type') ? { eligible: [] } : requests }))
  const page: Page = await renderHook(() => RotRutOverviewPage(), undefined)
  await page.act(() => new Promise<void>((done) => setTimeout(done, 0)))
  return page
}
const facts = (page: Page) => drawn(page.current).filter((el) => el.type === 'dt').map((el) => textOf(el.props.children))

it('shows no row of zeros over an empty page, and a refused amount only when there is one', async () => {
  const empty = await openPage([])
  expect(facts(empty)).toEqual([])
  await empty.unmount()

  const waiting = await openPage([request('submitted')])
  expect(facts(waiting)).toEqual(['tile_at_skv', 'tile_awaiting', 'tile_ready'])
  await waiting.unmount()
})

it('keeps the next step as the row button and download and cancel in its menu', async () => {
  const page = await openPage([request('generated')])
  const labels = (type: unknown) => drawn(page.current).filter((el) => el.type === type).map((el) => textOf(el.props.children))
  expect(labels(Button)).toContain('mark_uploaded')
  expect(labels(Button)).not.toContain('cancel_request')
  expect(labels(DropdownMenuItem)).toEqual(expect.arrayContaining(['download', 'cancel_request']))
  await page.unmount()
})
