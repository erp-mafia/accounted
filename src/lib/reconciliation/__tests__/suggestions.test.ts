/**
 * Tests for confirm/reject of persisted journal-entry match suggestions.
 *
 * The contract under test: every pair is revalidated server-side at confirm
 * time (row state, voucher consumption, and the voucher's bank-leg amount and
 * direction), stale pairs are skipped (never failing the batch), and a
 * verifikat cannot be consumed twice within one bulk confirm.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { manualLinkMock } = vi.hoisted(() => ({ manualLinkMock: vi.fn() }))

vi.mock('../bank-reconciliation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../bank-reconciliation')>()
  return { ...actual, manualLink: manualLinkMock }
})

const { logMatchEventMock } = vi.hoisted(() => ({ logMatchEventMock: vi.fn() }))
vi.mock('@/lib/invoices/match-log', () => ({
  logMatchEvent: (...args: unknown[]) => logMatchEventMock(...args),
}))

const { getActiveCompanyIdMock } = vi.hoisted(() => ({ getActiveCompanyIdMock: vi.fn() }))
vi.mock('@/lib/company/context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/company/context')>()
  return { ...actual, getActiveCompanyId: (...args: unknown[]) => getActiveCompanyIdMock(...args) }
})

import {
  confirmJournalEntrySuggestions,
  rejectJournalEntrySuggestions,
} from '../suggestions'

/** Queue-based chainable supabase stub, same pattern as the reconciliation
 *  suite: each awaited chain consumes the next queued result. */
function createQueueMockSupabase() {
  const resultQueue: { data: unknown; error: unknown }[] = []
  const enqueue = (...results: { data?: unknown; error?: unknown }[]) => {
    for (const r of results) {
      resultQueue.push({ data: r.data ?? null, error: r.error ?? null })
    }
  }
  const buildChain = (): unknown => {
    const handler: ProxyHandler<object> = {
      get(_target, prop) {
        if (prop === 'then') {
          const next = resultQueue.shift() ?? { data: null, error: null }
          return (resolve: (v: unknown) => void) => resolve(next)
        }
        return (..._args: unknown[]) => buildChain()
      },
    }
    return new Proxy({}, handler)
  }
  const supabase = {
    from: vi.fn().mockImplementation(() => buildChain()),
    rpc: vi.fn().mockImplementation(() => buildChain()),
  }
  return { supabase, enqueue }
}

const TX_1 = 'tx-1'
const TX_2 = 'tx-2'
const JE_1 = 'je-1'
const CA_ID = 'ca-1'

function suggestionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: TX_1,
    amount: -1000,
    currency: 'SEK',
    journal_entry_id: null,
    potential_journal_entry_id: JE_1,
    potential_match_method: 'auto_date_range',
    potential_match_confidence: '0.85',
    cash_account_id: CA_ID,
    ...overrides,
  }
}

/** A voucher bank leg agreeing with suggestionRow's -1000 (credit = money out). */
function matchingLegs() {
  return [{ debit_amount: 0, credit_amount: 1000, currency: null, amount_in_currency: null }]
}


/** A person confirmed the matcher's suggestion: its method and score are the evidence. */
const CONFIRMED = {
  linkBasis: { basis: 'user_confirmed', evidence: { rule_id: 'auto_date_range', score: 0.85 } },
}

describe('confirmJournalEntrySuggestions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    manualLinkMock.mockResolvedValue({ success: true })
    getActiveCompanyIdMock.mockResolvedValue('company-1')
  })

  it('confirms a valid suggestion via manualLink against the row\'s own settlement account', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: suggestionRow() }) // fetch tx
    enqueue({ data: [] }, { data: [] }) // holders of JE_1 (bank_line slices, pointers): none
    enqueue({ data: { ledger_account: '1932' } }) // cash account resolve
    enqueue({ data: matchingLegs() }) // amount revalidation legs

    const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [
      TX_1,
    ])

    expect(result.confirmed).toEqual([TX_1])
    expect(result.skipped).toEqual([])
    expect(manualLinkMock).toHaveBeenCalledWith(supabase, 'company-1', TX_1, JE_1, 'user-1', '1932', CONFIRMED)
    expect(logMatchEventMock).toHaveBeenCalledWith(
      supabase,
      'user-1',
      TX_1,
      'linked_to_existing_voucher',
      expect.objectContaining({ matchMethod: 'auto_date_range', matchConfidence: 0.85 }),
    )
  })

  describe('a read that fails is no answer: the row is skipped, nothing is linked', () => {
    const timeout = { error: { code: '57014', message: 'canceling statement due to statement timeout' } }
    const failed = [{ transactionId: TX_1, reason: 'link_failed', message: 'Kunde inte läsa förslaget. Försök igen.' }]

    it('the bank row', async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      enqueue(timeout)

      const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [TX_1])

      expect(result.skipped).toEqual(failed)
      expect(manualLinkMock).not.toHaveBeenCalled()
    })

    it("the row's cash account: never checked and linked against 1930", async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      enqueue({ data: suggestionRow() })
      enqueue({ data: [] }, { data: [] })
      enqueue(timeout) // cash account resolve
      enqueue({ data: matchingLegs() })

      const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [TX_1])

      expect(result.confirmed).toEqual([])
      expect(result.skipped).toEqual(failed)
      expect(manualLinkMock).not.toHaveBeenCalled()
    })

    it("the verifikat's bank leg", async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      enqueue({ data: suggestionRow() })
      enqueue({ data: [] }, { data: [] })
      enqueue({ data: { ledger_account: '1932' } })
      enqueue(timeout) // amount revalidation legs

      const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [TX_1])

      expect(result.skipped).toEqual(failed)
      expect(manualLinkMock).not.toHaveBeenCalled()
    })

    it('a rejection clears nothing on an unread row', async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      enqueue(timeout)

      const result = await rejectJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [TX_1])

      expect(result.rejected).toEqual([])
      expect(result.skipped).toEqual(failed)
    })
  })

  it('skips a transaction whose suggested verifikat is already consumed', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: suggestionRow() })
    enqueue({ data: [] }) // no bank_line slice
    enqueue({ data: [{ id: 'other-tx', journal_entry_id: JE_1, amount: -1000, currency: 'SEK', cash_account_id: CA_ID }] }) // someone already settles JE_1

    const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [
      TX_1,
    ])

    expect(result.confirmed).toEqual([])
    expect(result.skipped).toEqual([{ transactionId: TX_1, reason: 'voucher_consumed' }])
    expect(manualLinkMock).not.toHaveBeenCalled()
  })

  it('skips a verifikat a bulk-booked row holds through a bank_line slice, which the pointer alone missed (GitHub #3507)', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: suggestionRow() })
    enqueue({
      data: [{
        transaction_id: 'tx-bulk', journal_entry_id: JE_1, allocated_amount: -1000,
        transactions: { amount: -1000, currency: 'SEK', cash_account_id: CA_ID },
      }],
    })
    enqueue({ data: [] }) // no pointer

    const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [TX_1])

    expect(result.skipped).toEqual([{ transactionId: TX_1, reason: 'voucher_consumed' }])
    expect(manualLinkMock).not.toHaveBeenCalled()
  })

  it('does not count the other leg of a transfer: a row on another cash account', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: suggestionRow() })
    enqueue({ data: [] })
    enqueue({ data: [{ id: 'tx-other-leg', journal_entry_id: JE_1, amount: 1000, currency: 'SEK', cash_account_id: 'ca-2' }] })
    enqueue({ data: { ledger_account: '1930' } })
    enqueue({ data: matchingLegs() })

    const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [TX_1])

    expect(result.confirmed).toEqual([TX_1])
  })

  it('reports a room refusal of manualLink (another row won the verifikat meanwhile) as voucher_consumed', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: suggestionRow() })
    enqueue({ data: [] }, { data: [] })
    enqueue({ data: { ledger_account: '1930' } })
    enqueue({ data: matchingLegs() })
    manualLinkMock.mockResolvedValue({ success: false, error: 'Verifikat A-1 bokför -1000 på 1930 ...', code: 'VOUCHER_BANK_LEG_CONSUMED' })

    const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [TX_1])

    expect(result.skipped).toEqual([
      { transactionId: TX_1, reason: 'voucher_consumed', message: 'Verifikat A-1 bokför -1000 på 1930 ...' },
    ])
  })

  it('never fails the batch: second row suggesting the same verifikat is skipped after the first consumes it', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    // Row 1: full happy path.
    enqueue({ data: suggestionRow() })
    enqueue({ data: [] }, { data: [] }) // holders of JE_1: none
    enqueue({ data: { ledger_account: '1930' } })
    enqueue({ data: matchingLegs() })
    // Row 2 (fetched AFTER row 1 linked): the sibling-clear trigger has wiped
    // its suggestion, so it reads as no_suggestion.
    enqueue({ data: suggestionRow({ id: TX_2, potential_journal_entry_id: null, potential_match_method: null, potential_match_confidence: null }) })

    const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [
      TX_1,
      TX_2,
    ])

    expect(result.confirmed).toEqual([TX_1])
    expect(result.skipped).toEqual([{ transactionId: TX_2, reason: 'no_suggestion' }])
    expect(manualLinkMock).toHaveBeenCalledTimes(1)
  })

  it('reports manualLink refusals as link_failed with the service message', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: suggestionRow() })
    enqueue({ data: [] }, { data: [] }) // holders of JE_1: none
    enqueue({ data: { ledger_account: '1930' } })
    enqueue({ data: matchingLegs() })
    manualLinkMock.mockResolvedValue({ success: false, error: 'Verifikationen är inte bokförd ännu.' })

    const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [
      TX_1,
    ])

    expect(result.confirmed).toEqual([])
    expect(result.skipped).toEqual([
      { transactionId: TX_1, reason: 'link_failed', message: 'Verifikationen är inte bokförd ännu.' },
    ])
  })

  describe('stopAtCompanySwitch (the dashboard door)', () => {
    /** The five reads one row makes before its link: the row, the voucher's holders, the cash account, its legs. */
    const rowReads = (enqueue: (...r: { data?: unknown }[]) => void, id: string, je: string) =>
      enqueue(
        { data: suggestionRow({ id, potential_journal_entry_id: je }) },
        { data: [] },
        { data: [] },
        { data: { ledger_account: '1930' } },
        { data: matchingLegs() },
      )

    it('stops at a company switch in another tab instead of failing every row left', async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      rowReads(enqueue, TX_1, JE_1)
      rowReads(enqueue, TX_2, 'je-2')
      manualLinkMock
        .mockResolvedValueOnce({ success: true })
        // The person switched company in another tab: transactions_update
        // hides the row from the session, so the link matches no row and
        // manualLink reads it as a race.
        .mockResolvedValueOnce({
          success: false,
          code: 'LINK_RACE',
          error: 'Transaktionen är redan kopplad till en verifikation.',
        })
      getActiveCompanyIdMock.mockResolvedValue('company-2')

      const result = await confirmJournalEntrySuggestions(
        supabase as never,
        'company-1',
        'user-1',
        [TX_1, TX_2, 'tx-3'],
        { stopAtCompanySwitch: true },
      )

      expect(result.confirmed).toEqual([TX_1])
      expect(result.skipped).toEqual([])
      expect(result.stopped).toBe('ACTIVE_COMPANY_CHANGED')
      // tx-3 is never tried: it would be refused the same way.
      expect(manualLinkMock).toHaveBeenCalledTimes(2)
    })

    it('goes on past a refused link while the company is still the active one', async () => {
      const { supabase, enqueue } = createQueueMockSupabase()
      rowReads(enqueue, TX_1, JE_1)
      rowReads(enqueue, TX_2, 'je-2')
      manualLinkMock
        .mockResolvedValueOnce({ success: false, error: 'Verifikationen är inte bokförd ännu.' })
        .mockResolvedValueOnce({ success: true })

      const result = await confirmJournalEntrySuggestions(
        supabase as never,
        'company-1',
        'user-1',
        [TX_1, TX_2],
        { stopAtCompanySwitch: true },
      )

      expect(result.stopped).toBeUndefined()
      expect(result.confirmed).toEqual([TX_2])
      expect(result.skipped).toEqual([
        { transactionId: TX_1, reason: 'link_failed', message: 'Verifikationen är inte bokförd ännu.' },
      ])
    })
  })

  it('skips a row whose suggestion now names another verifikat than the one reviewed, and confirms the one that does not', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    // TX_1: the matcher ran again after the review and now suggests another verifikat.
    enqueue({ data: suggestionRow({ potential_journal_entry_id: 'je-rewritten' }) })
    // TX_2: as reviewed.
    enqueue({ data: suggestionRow({ id: TX_2 }) })
    enqueue({ data: [] }, { data: [] })
    enqueue({ data: { ledger_account: '1930' } })
    enqueue({ data: matchingLegs() })

    const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [TX_1, TX_2], {
      expectedJournalEntryIds: { [TX_1]: JE_1, [TX_2]: JE_1 },
    })

    expect(result.skipped).toEqual([{ transactionId: TX_1, reason: 'suggestion_changed' }])
    expect(result.confirmed).toEqual([TX_2])
    expect(manualLinkMock).toHaveBeenCalledTimes(1)
    expect(manualLinkMock).toHaveBeenCalledWith(supabase, 'company-1', TX_2, JE_1, 'user-1', '1930', CONFIRMED)
  })

  it('skips not-found and already-linked rows', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: null }) // TX_1 not found
    enqueue({ data: suggestionRow({ id: TX_2, journal_entry_id: 'je-existing' }) })

    const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [
      TX_1,
      TX_2,
    ])

    expect(result.confirmed).toEqual([])
    expect(result.skipped).toEqual([
      { transactionId: TX_1, reason: 'not_found' },
      { transactionId: TX_2, reason: 'already_linked' },
    ])
  })

  it('resolves NULL-cash_account_id rows via the PRIMARY cash account, falling back to 1930', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: suggestionRow({ cash_account_id: null }) })
    enqueue({ data: [] }, { data: [] }) // holders of JE_1: none
    // Primary lookup: the company's primary account is 1920, so the unassigned
    // row must validate against 1920 (the sweep created the suggestion under
    // the primary's scope), never a hard-coded 1930.
    enqueue({ data: { ledger_account: '1920' } })
    enqueue({ data: matchingLegs() })

    await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [TX_1])

    expect(manualLinkMock).toHaveBeenCalledWith(supabase, 'company-1', TX_1, JE_1, 'user-1', '1920', CONFIRMED)
  })

  it('falls back to 1930 when no primary cash account exists', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: suggestionRow({ cash_account_id: null }) })
    enqueue({ data: [] }, { data: [] }) // holders of JE_1: none
    enqueue({ data: null }) // no primary row
    enqueue({ data: matchingLegs() })

    await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [TX_1])

    expect(manualLinkMock).toHaveBeenCalledWith(supabase, 'company-1', TX_1, JE_1, 'user-1', '1930', CONFIRMED)
  })

  it('skips with amount_mismatch when the voucher bank leg no longer agrees with the transaction', async () => {
    // Inline rattelse re-priced the voucher's bank leg from 1000 to 500 after
    // the suggestion was computed: status stays posted, so no invalidation
    // trigger fired. Confirm must refuse instead of asserting a false
    // correspondence (BFL 5 kap 7 §).
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: suggestionRow() })
    enqueue({ data: [] }, { data: [] }) // holders of JE_1: none
    enqueue({ data: { ledger_account: '1930' } })
    enqueue({ data: [{ debit_amount: 0, credit_amount: 500, currency: null, amount_in_currency: null }] })

    const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [
      TX_1,
    ])

    expect(result.confirmed).toEqual([])
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]).toMatchObject({ transactionId: TX_1, reason: 'amount_mismatch' })
    expect(manualLinkMock).not.toHaveBeenCalled()
  })

  it('skips with amount_mismatch when the direction flipped', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: suggestionRow({ amount: 1000 }) }) // money IN
    enqueue({ data: [] }, { data: [] }) // holders of JE_1: none
    enqueue({ data: { ledger_account: '1930' } })
    enqueue({ data: matchingLegs() }) // credit leg = money OUT

    const result = await confirmJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [
      TX_1,
    ])

    expect(result.skipped[0]).toMatchObject({ transactionId: TX_1, reason: 'amount_mismatch' })
    expect(manualLinkMock).not.toHaveBeenCalled()
  })
})

describe('rejectJournalEntrySuggestions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('clears the suggestion and logs suggestion_cleared with the previous state', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: suggestionRow() })
    enqueue({ data: null }) // clear update

    const result = await rejectJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [
      TX_1,
    ])

    expect(result.rejected).toEqual([TX_1])
    expect(logMatchEventMock).toHaveBeenCalledWith(
      supabase,
      'user-1',
      TX_1,
      'suggestion_cleared',
      expect.objectContaining({
        // What counts as turned down is read by company (rejected-pairs.ts).
        companyId: 'company-1',
        previousState: expect.objectContaining({ potential_journal_entry_id: JE_1 }),
      }),
    )
  })

  it('skips rows without a suggestion', async () => {
    const { supabase, enqueue } = createQueueMockSupabase()
    enqueue({ data: suggestionRow({ potential_journal_entry_id: null }) })

    const result = await rejectJournalEntrySuggestions(supabase as never, 'company-1', 'user-1', [
      TX_1,
    ])

    expect(result.rejected).toEqual([])
    expect(result.skipped).toEqual([{ transactionId: TX_1, reason: 'no_suggestion' }])
  })
})
