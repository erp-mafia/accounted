/**
 * A receipt sent in WhatsApp is booked from the booking screen: what its
 * sender wrote there (who took part, the purpose) opens in the description,
 * where it is read and can be changed, instead of staying in the chat.
 */
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderInLocale } from '@/tests/i18n-render'
import { makeTransaction } from '@/tests/helpers'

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
})
