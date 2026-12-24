import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const listMock = vi.fn()
vi.mock('@/lib/reconciliation/service', () => ({
  readReconciliationAccounts: (...args: unknown[]) => listMock(...args),
  getAccountStatus: vi.fn(),
}))

import { reconciliationSummaryResource } from '../resources/reconciliation-summary'

const CASH = '11111111-1111-4111-8111-111111111111'

function account(overrides: Record<string, unknown> = {}) {
  return {
    account_key: `bank:${CASH}`,
    kind: 'bank',
    account_number: '1930',
    name: 'Företagskonto',
    currency: 'SEK',
    logo_url: null,
    source: { type: 'psd2', synced_at: '2026-08-22T06:00:00Z', stale: false },
    status: {
      state: 'open',
      as_of: '2026-08-23T00:00:00Z',
      unexplained_difference: 250,
      open_counts: { proposed: 2, unmatched_external: 1, unmatched_ledger: 0 },
    },
    superseded_by: null,
    signed_off_through: '2026-06-30',
    ...overrides,
  }
}

const NOTHING_OPEN = { proposed: 0, unmatched_external: 0, unmatched_ledger: 0 }
const reconciled = { state: 'reconciled', as_of: '2026-08-23T00:00:00Z', unexplained_difference: 0, open_counts: NOTHING_OPEN }

describe('Accounted://reconciliation/summary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listMock.mockReset()
  })

  it('lists accounts with state, counts and sign-off, totals them, and points at the account with proposals', async () => {
    const { supabase } = createQueuedMockSupabase()
    listMock.mockResolvedValue({ failed_reads: [], accounts: [
      account(),
      account({
        account_key: 'skattekonto',
        kind: 'skattekonto',
        account_number: '1630',
        name: 'Skattekonto',
        status: { state: 'reconciled', as_of: '2026-08-23T04:00:00Z', unexplained_difference: 0, open_counts: { proposed: 0, unmatched_external: 0, unmatched_ledger: 0 } },
        signed_off_through: '2026-07-31',
      }),
      // A reconnect duplicate is listed but not counted.
      account({ account_key: 'bank:22222222-2222-4222-8222-222222222222', superseded_by: `bank:${CASH}` }),
    ] })
    const out = (await reconciliationSummaryResource.read({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      scopes: [],
      query: new URLSearchParams('date_from=2026-07-01&date_to=2026-07-31'),
    })) as Record<string, unknown>
    expect(listMock).toHaveBeenCalledWith(supabase, 'company-1', { withStatus: true, windowFrom: '2026-07-01', windowTo: '2026-07-31' })
    expect(out.totals).toMatchObject({ accounts: 2, reconciled: 1, open: 1, unavailable: 0, proposed: 2, unmatched_external: 1 })
    expect(out.failed_reads).toEqual([])
    const accounts = out.accounts as Array<Record<string, unknown>>
    expect(accounts).toHaveLength(3)
    expect(accounts[0]).toMatchObject({ account_key: `bank:${CASH}`, state: 'open', signed_off_through: '2026-06-30' })
    expect(out.next).toMatchObject({ tool: 'gnubok_reconcile_match', args: { account_key: `bank:${CASH}`, use_proposals: true, dry_run: true } })
  })

  it('suggests signing off when everything is reconciled, and rejects a malformed window', async () => {
    const { supabase } = createQueuedMockSupabase()
    listMock.mockResolvedValue({ failed_reads: [], accounts: [account({ status: reconciled })] })
    const out = (await reconciliationSummaryResource.read({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      scopes: [],
    })) as Record<string, unknown>
    expect(out.next).toMatchObject({ tool: 'gnubok_reconcile_signoff' })

    await expect(
      reconciliationSummaryResource.read({
        supabase: supabase as never,
        companyId: 'company-1',
        userId: 'user-1',
        scopes: [],
        query: new URLSearchParams('date_from=20260701'),
      }),
    ).rejects.toThrow(/YYYY-MM-DD/)
  })

  // What could not be read was answered as an account that is not set up, with
  // zero open rows, and as "alla konton är förklarade, signera månaden".
  describe('when something could not be read', () => {
    async function read(accounts: unknown[], failedReads: string[]) {
      listMock.mockResolvedValue({ accounts, failed_reads: failedReads })
      const { supabase } = createQueuedMockSupabase()
      return (await reconciliationSummaryResource.read({
        supabase: supabase as never,
        companyId: 'company-1',
        userId: 'user-1',
        scopes: [],
      })) as { totals: Record<string, number | null>; failed_reads: string[]; accounts: Array<Record<string, unknown>>; next: { description: string; tool?: string } }
    }

    it('an account without its status is unavailable, with no counts, and nothing is suggested for signing', async () => {
      const out = await read([account({ status: null }), account({ account_key: 'skattekonto', kind: 'skattekonto', status: reconciled })], ['account_status'])
      expect(out.accounts[0]).toMatchObject({ state: 'unavailable', unexplained_difference: null, open_counts: null })
      expect(out.totals).toMatchObject({ accounts: 2, reconciled: 1, open: 0, not_configured: 0, unavailable: 1 })
      // The open rows of the accounts that were read are not the company's.
      expect(out.totals).toMatchObject({ proposed: null, unmatched_external: null, unmatched_ledger: null })
      expect(out.failed_reads).toEqual(['account_status'])
      expect(out.next.tool).toBeUndefined()
      expect(out.next.description).toMatch(/kunde inte läsas/)
    })

    it('an account that is known to be open is still the next step', async () => {
      const out = await read([account({ status: null }), account({ account_key: 'bank:33333333-3333-4333-8333-333333333333' })], ['account_status'])
      expect(out.next).toMatchObject({ tool: 'gnubok_reconcile_match', args: { account_key: 'bank:33333333-3333-4333-8333-333333333333' } })
    })

    it('missing accounts are neither all explained nor none at all', async () => {
      for (const accounts of [[account({ status: reconciled })], []]) {
        const out = await read(accounts, ['manual'])
        expect(out.next.tool).toBeUndefined()
        expect(out.next.description).toMatch(/kunde inte läsas/)
      }
    })

    it('a sync time that could not be read is said, so null is not never', async () => {
      const source = { type: 'psd2', synced_at: null, stale: false }
      const out = await read([account({ source: { ...source, synced_at_unread: true } }), account({ source })], [])
      expect(out.accounts[0]).toMatchObject({ synced_at: null, synced_at_unread: true })
      expect(out.accounts[1]).not.toHaveProperty('synced_at_unread')
    })

    it('sign-offs that could not be read leave the date out, and an account only a sign-off lists may be missing', async () => {
      const { signed_off_through: _, ...withoutDate } = account({ status: reconciled })
      const out = await read([withoutDate], ['signoffs'])
      expect(JSON.parse(JSON.stringify(out.accounts[0]))).not.toHaveProperty('signed_off_through')
      expect(out.next.tool).toBeUndefined()
      expect(out.next.description).toMatch(/kunde inte läsas/)
    })
  })
})
