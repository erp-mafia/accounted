import { afterEach, expect, it, vi } from 'vitest'
import { drawn, json, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => {
  const router = { push: vi.fn(), replace: vi.fn() }
  const params = new URLSearchParams('new=1')
  return { useRouter: () => router, useSearchParams: () => params }
})
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }))

import RotRutOverviewPage from '../invoices/rot-rut/page'

afterEach(() => vi.unstubAllGlobals())

/** Every request the page has out is answered and drawn. */
const answered = (page: Page) => page.act(() => new Promise<void>((done) => setTimeout(done, 0)))

it('opens the file dialog on the kind that has an invoice ready, whatever the list of requests answers', async () => {
  const ready: Record<string, number> = { rot: 0, rut: 1, gron_teknik: 1 }
  vi.stubGlobal('fetch', async (url: string) => {
    const kind = new URL(url, 'https://app.example').searchParams.get('type')
    return kind ? json(200, { data: { eligible: Array(ready[kind]).fill({}) } }) : json(500, {})
  })
  const page: Page = await renderHook(() => RotRutOverviewPage(), undefined)
  await answered(page)
  // Loaded on demand, so found by what it is given.
  const dialog = () => drawn(page.current).find((el) => 'initialType' in el.props)
  expect(dialog()?.props.initialType).toBe('rut')

  // The last RUT invoice is in a file now: opened again, the dialog waits for the new counts.
  ready.rut = 0
  await page.act(() => dialog()!.props.onOpenChange(false))
  await answered(page)
  expect(dialog()?.props.initialType).toBe('gron_teknik')
  await page.unmount()
})
