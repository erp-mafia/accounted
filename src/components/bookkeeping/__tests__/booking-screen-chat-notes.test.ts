/**
 * A receipt sent in WhatsApp is booked from the booking screen: what its
 * sender wrote there (who took part, the purpose) opens in the description,
 * where it is read and can be changed, instead of staying in the chat.
 */
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SWRConfig } from 'swr'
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
// What the person took off the booking, as the underlag controller knows it.
const letGo = vi.hoisted(() => ({ ids: new Set<string>() }))
vi.mock('@/components/transactions/underlag-controller', async (original) => {
  const actual = await original<typeof import('@/components/transactions/underlag-controller')>()
  return {
    ...actual,
    createUnderlagController: (deps: Parameters<typeof actual.createUnderlagController>[0]) => ({
      ...actual.createUnderlagController(deps),
      isLetGo: (id: string) => letGo.ids.has(id),
    }),
  }
})
const db = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/app/(dashboard)/request-context', () => ({
  getDashboardAuthContext: async () => ({ supabase: db.client, user: { id: 'user-1' } }),
  getDashboardCompanyId: async () => 'company-1',
  redirectInvoicerOffPage: async () => {},
}))
vi.mock('@/lib/env/booking-screen-switch', () => ({ isBookingScreenEnabled: () => true }))

import BookingScreenRoute from '@/app/(dashboard)/bokfor/page'
import { TooltipProvider } from '@/components/ui/tooltip-provider'
import { underlagKey } from '@/components/transactions/use-transaction-underlag'
import { BookingScreen } from '../BookingScreen'

const transaction = makeTransaction({
  description: 'Restaurang Exempel',
  amount: -318,
  currency: 'SEK',
  cash_account_id: 'cash-1',
  journal_entry_id: null,
  document_id: null,
})

const notes = {
  documentId: 'doc-1',
  text: 'Representation: Erik Exempel (Exempel Media) · Syfte: uppföljning av avtal',
}

/** The form's two texts on a row whose receipt carries `chatNotes`; `onRow` is the document the underlag route answered with. */
function texts(chatNotes: typeof notes | null, onRow?: string | null) {
  const read = { source: onRow ? 'pinned' : null, document: onRow ? { id: onRow, file_name: 'kvitto.jpg', mime_type: null } : null, inbox_item_id: null, facts: null }
  renderInLocale(
    createElement(
      SWRConfig,
      { value: { fallback: onRow === undefined ? {} : { [underlagKey(transaction.id)]: read } } },
      createElement(TooltipProvider, null, createElement(BookingScreen, { transaction, account: null, found: null, chatNotes, back: null })),
    ),
    'sv',
  )
  return [form.props?.initialDescription, form.props?.descriptionNote]
}

async function notesFromPage(row: Partial<typeof transaction>, item: { document_id: string }) {
  const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
  db.client = supabase
  enqueue({ data: { ...transaction, ...row } })
  enqueue({ data: { ...item, channel_context: { channel: 'whatsapp', caption: 'Lunch med Erik Exempel' } } })
  const page = await BookingScreenRoute({
    searchParams: Promise.resolve({ transaktion: '11111111-1111-4111-8111-111111111111' }),
  })
  return {
    chatNotes: (page.props as { chatNotes: unknown }).chatNotes,
    filters: findCalls('invoice_inbox_items', 'eq'),
  }
}

beforeEach(() => {
  form.props = null
  letGo.ids.clear()
})

describe('the booking screen of a receipt sent in WhatsApp', () => {
  it('opens with what the sender wrote after the bank row text', () => {
    expect(texts(notes)).toEqual(['Restaurang Exempel', notes.text])
  })

  it('opens with the bank row text alone when nothing was written', () => {
    expect(texts(null)).toEqual(['Restaurang Exempel', null])
  })

  it('takes the text back once its receipt is taken off the booking, never for another one', () => {
    letGo.ids.add('doc-2')
    expect(texts(notes)).toEqual(['Restaurang Exempel', notes.text])
    letGo.ids.add('doc-1')
    expect(texts(notes)).toEqual(['Restaurang Exempel', null])
  })

  it('shows the text only while the row still has that receipt, also on a page kept from before', () => {
    expect(texts(notes, 'doc-1')).toEqual(['Restaurang Exempel', notes.text])
    expect(texts(notes, null)).toEqual(['Restaurang Exempel', null])
    expect(texts(notes, 'doc-2')).toEqual(['Restaurang Exempel', null])
  })

  it('is handed the chat answers of the receipt on the row by its page', async () => {
    const { chatNotes, filters } = await notesFromPage({ document_id: 'doc-1' }, { document_id: 'doc-1' })
    expect(filters).toContainEqual(['document_id', 'doc-1'])
    expect(chatNotes).toEqual({ documentId: 'doc-1', text: 'Lunch med Erik Exempel' })
  })

  it('is handed them for a receipt only matched to the row in the inkorg, which the screen shows too', async () => {
    const { chatNotes, filters } = await notesFromPage({}, { document_id: 'doc-3' })
    expect(filters).toContainEqual(['matched_transaction_id', transaction.id])
    expect(chatNotes).toEqual({ documentId: 'doc-3', text: 'Lunch med Erik Exempel' })
  })
})
