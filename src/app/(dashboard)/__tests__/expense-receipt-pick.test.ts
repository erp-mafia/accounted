import { afterEach, expect, it, vi } from 'vitest'
import { drawn, held, json, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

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
  const none = { employees: [], accounts: [], cashAccounts: [], templates: [], settings: null }
  return { useAccounts: () => none, useBookingTemplates: () => none, useCashAccounts: () => none, useCompanySettings: () => none, useEmployees: () => none }
})
vi.mock('@/contexts/CompanyContext', () => ({
  useCapability: () => true,
  useCompanyOptional: () => ({ company: { id: 'company-1', entity_type: 'aktiebolag' }, role: 'owner' }),
}))

import InboxDocumentPicker from '@/components/bookkeeping/InboxDocumentPicker'
import ExpensesPage from '../expenses/page'

/** An item older than the page's list, as the picker names it and as its own read answers. */
const named = (id: string) => ({ inbox_item_id: id, document_id: `doc-${id}`, file_name: `${id}.pdf`, supplier_name: id, amount: null })
const reading = (id: string, total: number) =>
  json(200, {
    data: {
      id, document_id: `doc-${id}`, created_journal_entry_id: null, created_supplier_invoice_id: null,
      extracted_data: { supplier: { name: id }, totals: { total, vatAmount: total / 5 }, invoice: { invoiceDate: '2026-10-02', currency: 'SEK' } },
    },
  })

async function openPage(answers: Record<string, Promise<Response>>) {
  vi.stubGlobal('fetch', async (url: string) => {
    const item = Object.keys(answers).find((id) => url.endsWith(`/items/${id}`))
    return item ? answers[item] : json(200, { data: url.includes('/invoice-inbox/') ? { items: [] } : [] })
  })
  const page: Page = await renderHook(() => ExpensesPage(), undefined)
  const settle = () => page.act(() => new Promise<void>((done) => setTimeout(done, 0)))
  await settle()
  const field = (id: string) => drawn(page.current).find((el) => el.props.id === id)!.props
  const pick = (id: string) => page.act(() => drawn(page.current).find((el) => el.type === InboxDocumentPicker)!.props.onSelect(named(id)))
  return { page, settle, field, pick }
}

afterEach(() => vi.unstubAllGlobals())

it('fills the form from the receipt picked last, also when the first one is read later', async () => {
  const [slow, quick] = [held(), held()]
  const { page, settle, field, pick } = await openPage({ Hotell: slow.answer, Taxi: quick.answer })
  await pick('Hotell')
  await pick('Taxi')
  quick.give(reading('Taxi', 250))
  await settle()
  slow.give(reading('Hotell', 1800))
  await settle()
  expect([field('ec_description').value, field('ec_amount').value, field('ec_vat').value]).toEqual(['Taxi', '250', '50'])
  await page.unmount()
})

it('keeps what was typed while the receipt was read', async () => {
  const read = held()
  const { page, settle, field, pick } = await openPage({ Taxi: read.answer })
  await pick('Taxi')
  await page.act(() => field('ec_description').onChange({ target: { value: 'Taxi till kund' } }))
  read.give(reading('Taxi', 250))
  await settle()
  expect([field('ec_description').value, field('ec_amount').value]).toEqual(['Taxi till kund', '250'])
  await page.unmount()
})
