import { afterEach, expect, it, vi } from 'vitest'
import { drawn, json, press, redLines, type, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

const toast = vi.hoisted(() => vi.fn())
vi.mock('@/components/ui/use-toast', () => ({ toast, useToast: () => ({ toast }) }))
vi.mock('next-intl', () => {
  // The key stands for its text: the test presses by it.
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ role: 'owner', company: null }) }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))

import { LoadError } from '@/components/ui/empty-state'
import { InvoicePaymentAccountsSettings } from '../InvoicePaymentAccountsSettings'

const loadErrors = (page: Page) => drawn(page.current).filter((el) => el.type === LoadError)

afterEach(() => {
  vi.unstubAllGlobals()
})

it('says a new account is saved when the list cannot be read again after it, never that the save failed', async () => {
  let created = false
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      created = true
      return json(200, { data: { id: 'new', name: 'Kassan', currency: 'SEK' } })
    }
    return created ? json(500, {}) : json(200, { data: { accounts: [], defaults: [], enabled: false } })
  })
  const settings = {} as never
  const page = await renderHook(() => InvoicePaymentAccountsSettings({ settings, onUpdate: () => {} }), undefined)
  await press(page, 'add_account')
  await type(page, 'payee-new-name', 'Kassan')
  await press(page, 'create_account')

  expect(created).toBe(true)
  expect(toast).toHaveBeenCalledExactlyOnceWith({ title: 'saved_title', description: 'saved_account' })
  expect(redLines(page)).toEqual([])
  expect(loadErrors(page)).toHaveLength(1)
  await page.unmount()
})
