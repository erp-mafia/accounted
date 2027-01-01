/**
 * A receipt sent in WhatsApp is booked from the booking screen: what its
 * sender wrote there (who took part, the purpose) opens in the description,
 * where it is read and can be changed, instead of staying in the chat.
 */
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderInLocale } from '@/tests/i18n-render'
import { createQueuedMockSupabase, makeTransaction } from '@/tests/helpers'

const form = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }))
vi.mock('@/components/bookkeeping/JournalEntryForm', () => ({
  default: (props: Record<string, unknown>) => {
    form.props = props
    return null
  },
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {}, prefetch: () => {} }),
  usePathname: () => '/bokfor',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/contexts/CompanyContext', async (original) => ({
  ...(await original<typeof import('@/contexts/CompanyContext')>()),
  useCompany: () => ({ company: { id: 'company-1' }, role: 'owner' }),
}))
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))
vi.mock('@/components/ui/viewer-lock', () => ({ useViewerLock: () => ({ canWrite: true, lockedTitle: '' }) }))
vi.mock('@/components/dashboard/nav-row-claim', () => ({ useClaimNavRow: () => {} }))
vi.mock('@/components/transactions/proposal-why', () => ({ useProposalWhy: () => () => null }))
vi.mock('@/lib/reference-data/hooks', async (original) => ({
  ...(await original<typeof import('@/lib/reference-data/hooks')>()),
  useCashAccounts: () => ({
    cashAccounts: [{ id: 'cash-1', ledger_account: '1930', currency: 'SEK', is_primary: true, enabled: true, name: 'Företagskonto' }],
    isLoading: false,
  }),
}))
const db = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/app/(dashboard)/request-context', () => ({
  getDashboardAuthContext: async () => ({ supabase: db.client, user: { id: 'user-1' } }),
  getDashboardCompanyId: async () => 'company-1',
  redirectInvoicerOffPage: async () => {},
}))
vi.mock('@/lib/env/booking-screen-switch', () => ({ isBookingScreenEnabled: () => true }))

import BookingScreenRoute from '@/app/(dashboard)/bokfor/page'
import { BookingScreen } from '../BookingScreen'

const transaction = makeTransaction({
  description: 'Restaurang Exempel',
  amount: -318,
  currency: 'SEK',
  cash_account_id: 'cash-1',
  journal_entry_id: null,
  document_id: null,
})

function description(chatNotes: string | null) {
  renderInLocale(createElement(BookingScreen, { transaction, account: null, found: null, chatNotes, back: null }), 'sv')
  return form.props?.initialDescription
}

beforeEach(() => {
  form.props = null
})

describe('the booking screen of a receipt sent in WhatsApp', () => {
  it('opens with what the sender wrote after the bank row text', () => {
    expect(description('Representation: Erik Exempel (Exempel Media) · Syfte: uppföljning av avtal')).toBe(
      'Restaurang Exempel · Representation: Erik Exempel (Exempel Media) · Syfte: uppföljning av avtal',
    )
  })

  it('opens with the bank row text alone when nothing was written', () => {
    expect(description(null)).toBe('Restaurang Exempel')
  })

  it('is handed the chat answers of the receipt on the row by its page', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    db.client = supabase
    enqueue({ data: { ...transaction, document_id: 'doc-1' } })
    enqueue({ data: { channel_context: { channel: 'whatsapp', caption: 'Lunch med Erik Exempel' } } })

    const page = await BookingScreenRoute({
      searchParams: Promise.resolve({ transaktion: '11111111-1111-4111-8111-111111111111' }),
    })

    expect(findCalls('invoice_inbox_items', 'eq')).toContainEqual(['document_id', 'doc-1'])
    expect((page.props as { chatNotes: string | null }).chatNotes).toBe('Lunch med Erik Exempel')
  })
})
