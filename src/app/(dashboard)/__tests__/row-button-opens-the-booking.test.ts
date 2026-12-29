/**
 * A row button called Bokför reads as if the click books. On Kassarapporter,
 * Kortköp and Kapital och utdelning it opens the booking to look through, so
 * it is named as the bank rows name theirs.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { drawn, json, textOf, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'
import { BUTTON_LABEL_CLASS } from '@/components/transactions/list-widths'
import { Button } from '@/components/ui/button'

const spoken = vi.hoisted(() => ({ locale: 'sv' as 'sv' | 'en' }))
vi.mock('next-intl', async () => {
  const { default: sv } = await import('@/messages/sv.json')
  const { default: en } = await import('@/messages/en.json')
  // One function per page and language, as the page's effects need it.
  const said = new Map<string, (key: string) => string>()
  const useTranslations = (namespace: string) => {
    const words = { sv, en }[spoken.locale][namespace as keyof typeof sv] as Record<string, unknown>
    const id = `${spoken.locale}.${namespace}`
    if (!said.has(id)) said.set(id, (key) => (typeof words[key] === 'string' ? words[key] : key))
    return said.get(id)
  }
  return { useTranslations, useLocale: () => spoken.locale }
})
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }))
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/lib/reference-data/hooks', () => ({ usePaymentBankLedger: () => '1930' }))
const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast }) }))

import PosSalesPage from '../kassa/page'
import SpendPage from '../kortkop/page'
import { CapitalEvents } from '@/components/bolaget/CapitalEvents'

const day = {
  id: 'day-1', connection_id: 'venue-1', business_date: '2026-12-27', currency: 'SEK', status: 'ready', review_reasons: [], gross: 1120, net: 1000, vat: 120,
  tips: 0, receipt_count: 4, tenders: [], vat_groups: [], raw_sha256: 'a', fetched_at: '2026-12-28T06:00:00Z', changed_after_booking: false, journal_entry_id: null, booked_at: null,
}
const expense = {
  id: 'expense-1', connection_id: 'card-1', provider: 'pleo', external_id: 'e1', kind: 'card_purchase', expense_date: '2026-12-27', currency: 'SEK', amount: 499,
  merchant_name: 'Kontorsbutiken', person_name: null, status: 'ready', reasons: [], raw_sha256: 'a', document_ids: [], received_at: '2026-12-28T06:00:00Z',
  ack_outcome: 'received', changed_after_booking: false, journal_entry_id: null, booked_at: null,
}
const dividend = {
  dividend_id: 'dividend-1', decided_on: '2026-12-20', decided_by: 'extra_stamma', origin: 'register', status: 'decided', unposted_step: null, amount_per_share: 100,
  total_amount: 50000, record_date: '2026-12-20', payment_date: '2026-12-29', prudence_confirmed: false, holders: [],
}

/**
 * Each page with one thing ready to book on it, by the reads it makes. The whole label waits for a wide list where
 * the figures already fill a laptop's: there it pushed the table's last column out of sight.
 */
const PAGES = [
  { name: 'a day in Kassarapporter', label: BUTTON_LABEL_CLASS.long, render: PosSalesPage, reads: { '/api/pos-sales/days?': { days: [day], total: 1 }, '/api/pos-sales/connections': { connections: [{ id: 'venue-1', status: 'active' }] } } },
  { name: 'an expense in Kortköp', label: BUTTON_LABEL_CLASS.long, render: SpendPage, reads: { '/api/spend/items?': { items: [expense], total: 1 }, '/api/spend/connections': { connections: [{ id: 'card-1', status: 'active' }] } } },
  { name: 'a decided dividend', label: BUTTON_LABEL_CLASS.normal, render: CapitalEvents, reads: { '/api/bolaget/capital': { dividends: [dividend], contributions: [], capital_changes: [], dividend_years: [2026] } } },
]

afterEach(() => vi.unstubAllGlobals())

describe.each(PAGES)('the button on $name that is ready to book', ({ render, reads, label }) => {
  async function openPage() {
    const sent: string[] = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') sent.push(url)
      const read = Object.entries(reads).find(([path]) => (path.endsWith('?') ? url.startsWith(path) : url === path))
      return read ? json(200, { data: read[1] }) : json(404, {})
    })
    const page: Page = await renderHook(() => render(), undefined)
    const button = drawn(drawn(page.current).filter((el) => el.type === 'tbody')).find((el) => el.type === Button && textOf(el.props.children))!
    return { page, sent, button }
  }
  const isOpen = (page: Page) => drawn(page.current).some((el) => el.props.open === true)

  it.each([
    ['sv', 'Granska', 'Granska och bokför'],
    ['en', 'Review', 'Review and book'],
  ] as const)('says in %s that it opens the booking, in a word where the list is narrow', async (locale, short, whole) => {
    spoken.locale = locale
    const { page, button } = await openPage()
    expect(textOf(button.props.children)).toBe(short + whole)
    // Which of the two shows follows the list's own width.
    const labels = drawn(button.props.children).filter((el) => el.type === 'span')
    expect(labels.map((el) => el.props.className)).toEqual([label.short, label.whole])
    expect(drawn(page.current).some((el) => /(^| )@container( |$)/.test(el.props.className ?? '') && drawn(el).includes(button))).toBe(true)
    await page.unmount()
  })

  it('opens it, and books nothing', async () => {
    const { page, sent, button } = await openPage()
    expect(isOpen(page)).toBe(false)
    await page.act(() => button.props.onClick())
    expect(isOpen(page)).toBe(true)
    expect(sent).toEqual([])
    await page.unmount()
  })
})
