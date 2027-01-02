import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('../categories', () => ({
  countUnbookedTransactions: vi.fn().mockResolvedValue(4),
  countOpenBankRows: vi.fn().mockResolvedValue(9),
  countFoundPairs: vi.fn().mockResolvedValue(1),
  countFeedRowsFoldedAway: vi.fn().mockResolvedValue(5),
  countUnbookedSkattekontoRows: vi.fn().mockResolvedValue(7),
  countInboxDocuments: vi.fn().mockResolvedValue(6),
  countSuggestedMatches: vi.fn().mockResolvedValue(2),
  countSupplierInvoicesAwaitingApproval: vi.fn().mockResolvedValue(1),
  countVerifikatMissingDocument: vi.fn().mockResolvedValue(3),
  countHeldDocuments: vi.fn().mockResolvedValue(0),
  countUnclassifiedDocuments: vi.fn().mockResolvedValue(0),
  countDocumentFieldReviews: vi.fn().mockResolvedValue(0),
  countMissedAgreementPayments: vi.fn().mockResolvedValue(0),
  countArkivFindings: vi.fn().mockResolvedValue(0),
  getOverdueInvoicesDue: vi.fn().mockResolvedValue({
    count: 5,
    remaining_sek: 12500,
    unconverted_count: 0,
    oldest_due_date: '2026-09-01',
    oldest_days_overdue: 42,
  }),
  countDeadlinesNeedingAction: vi.fn().mockResolvedValue(1),
  countPendingOperations: vi.fn().mockResolvedValue(2),
  countReconciliationDue: vi.fn().mockResolvedValue(1),
  countExpensePayoutsDue: vi.fn().mockResolvedValue(2),
  countSkattekontoPaymentDue: vi.fn().mockResolvedValue(1),
  countFailedPeppolDeliveries: vi.fn().mockResolvedValue(2),
  countCollectionDecisionsAndBatch: vi.fn().mockResolvedValue({ decision: 0, batchReady: 0 }),
  countReminderBatchReady: vi.fn().mockResolvedValue(0),
  countCollectionAttention: vi.fn().mockResolvedValue(0),
  countCollectionSettlementsToBook: vi.fn().mockResolvedValue(0),
  countCollectedPaymentsToBook: vi.fn().mockResolvedValue(0),
  countBankSwitchDue: vi.fn().mockResolvedValue(0),
  countPaymentsVerificationDue: vi.fn().mockResolvedValue(0),
  countSupplierPayeeChangesDue: vi.fn().mockResolvedValue(0),
  countDocumentsToSign: vi.fn().mockResolvedValue(0),
  listReturnsToSign: vi.fn().mockResolvedValue([]),
  countPaymentsFailedDue: vi.fn().mockResolvedValue(0),
  countPaymentsPaidTwiceDue: vi.fn().mockResolvedValue(0),
  countAttestedToPayDue: vi.fn().mockResolvedValue(0),
  countPaymentsToSignDue: vi.fn().mockResolvedValue(0),
  // The real watcher's contract: run the reads, report the categories whose
  // read failed (lib/worklist/__tests__/categories.test.ts covers it).
  watchCountFailures: vi.fn(async (_companyId: string, run: () => Promise<unknown>) => ({ result: await run(), failed: [] })),
}))

vi.mock('@/lib/suggestions/list', () => ({
  listOpenSuggestions: vi.fn().mockResolvedValue([]),
}))

vi.mock('../previous-system', () => ({ readPreviousSystem: vi.fn().mockResolvedValue(undefined) }))

import { getWorklistCounts } from '../aggregate'
import { countFeedRowsFoldedAway, watchCountFailures } from '../categories'
import { readPreviousSystem } from '../previous-system'

const supabase = {} as SupabaseClient

const savedEnv = { section: process.env.ARKIV_COMPANY_IDS, brain: process.env.ARKIV_BRAIN_COMPANY_IDS }

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.ARKIV_COMPANY_IDS
  delete process.env.ARKIV_BRAIN_COMPANY_IDS
})

afterEach(() => {
  if (savedEnv.section === undefined) delete process.env.ARKIV_COMPANY_IDS
  else process.env.ARKIV_COMPANY_IDS = savedEnv.section
  if (savedEnv.brain === undefined) delete process.env.ARKIV_BRAIN_COMPANY_IDS
  else process.env.ARKIV_BRAIN_COMPANY_IDS = savedEnv.brain
})

describe('getWorklistCounts: Att bokföra\'s figures', () => {
  const before = process.env.BOOKING_SCREEN_COMPANY_IDS
  beforeEach(() => {
    delete process.env.BOOKING_SCREEN_COMPANY_IDS
  })
  afterEach(() => {
    if (before === undefined) delete process.env.BOOKING_SCREEN_COMPANY_IDS
    else process.env.BOOKING_SCREEN_COMPANY_IDS = before
  })

  it('answers the open bank rows and the found receipts where the booking screen is switched on', async () => {
    process.env.BOOKING_SCREEN_COMPANY_IDS = '*'
    const data = await getWorklistCounts(supabase, 'company-1')
    expect(data.toBook).toEqual({ bankRows: 9, foundPairs: 1 })
    // The triage count and the total are what they were.
    expect(data.counts.book_transaction).toBe(4)
  })

  it('answers the feed rows the decision inbox gathers where it is switched on, and reads them nowhere else', async () => {
    const list = process.env.ATT_GORA_LIST_COMPANY_IDS
    try {
      process.env.BOOKING_SCREEN_COMPANY_IDS = '*'
      process.env.ATT_GORA_LIST_COMPANY_IDS = 'company-1'
      expect((await getWorklistCounts(supabase, 'company-1')).toBook).toEqual({ bankRows: 9, foundPairs: 1, feedRowsFolded: 5 })
      expect(countFeedRowsFoldedAway).toHaveBeenCalledTimes(1)

      vi.mocked(countFeedRowsFoldedAway).mockClear()
      expect((await getWorklistCounts(supabase, 'company-2')).toBook).toEqual({ bankRows: 9, foundPairs: 1 })
      expect(countFeedRowsFoldedAway).not.toHaveBeenCalled()
    } finally {
      if (list === undefined) delete process.env.ATT_GORA_LIST_COMPANY_IDS
      else process.env.ATT_GORA_LIST_COMPANY_IDS = list
    }
  })

  it('answers none without the booking screen', async () => {
    const data = await getWorklistCounts(supabase, 'company-1')
    expect(data).not.toHaveProperty('toBook')
  })
})

describe('getWorklistCounts: the rows the previous system already booked', () => {
  it('says where the imported books end and how many open rows they hold, beside the counts', async () => {
    vi.mocked(readPreviousSystem).mockResolvedValueOnce({ booksEnd: '2026-09-30', rows: 3 })
    const data = await getWorklistCounts(supabase, 'company-1')
    expect(data.previousSystem).toEqual({ booksEnd: '2026-09-30', rows: 3 })
    expect(readPreviousSystem).toHaveBeenCalledWith(supabase, 'company-1')
    // Which rows are open is one rule: the count of them is what it was.
    expect(data.counts.book_transaction).toBe(4)
  })

  it('keeps the payload of a company without imported books as it was', async () => {
    expect(await getWorklistCounts(supabase, 'company-1')).not.toHaveProperty('previousSystem')
  })
})

describe('getWorklistCounts', () => {
  it('says the counts are incomplete when a read failed, so a zero total is not "Allt är klart"', async () => {
    vi.mocked(watchCountFailures).mockImplementationOnce(async (_companyId, run) => ({
      result: await run(),
      failed: ['book_transaction'],
    }))
    const failed = await getWorklistCounts(supabase, 'company-1')
    expect(failed.incomplete).toBe(true)
    expect(watchCountFailures).toHaveBeenCalledWith('company-1', expect.any(Function))

    // A complete read keeps the payload's shape: no flag at all.
    const complete = await getWorklistCounts(supabase, 'company-1')
    expect(complete).not.toHaveProperty('incomplete')
  })

  it('aggregates every category', async () => {
    const { counts } = await getWorklistCounts(supabase, 'company-1')
    expect(counts).toEqual({
      book_transaction: 4,
      book_skattekonto: 7,
      inbox_document: 6,
      suggested_match: 2,
      supplier_invoice_approval: 1,
      verifikat_missing_document: 3,
      overdue_invoice: 5,
      deadline_action: 1,
      pending_operations: 2,
      suggestion: 0,
      reconciliation_due: 1,
      expense_payout: 2,
      skattekonto_payment_due: 1,
      document_relevance: 0,
      document_unclassified: 0,
      document_field_review: 0,
      agreement_payment_missed: 0,
      arkiv_finding: 0,
      peppol_delivery_failed: 2,
      collection_decision: 0,
      collection_attention: 0,
      collection_settlements_to_book: 0,
      collected_payments_to_book: 0,
      collection_batch_ready: 0,
      reminder_batch_ready: 0,
      bank_switch: 0,
      payments_verification_renewal: 0,
      supplier_payee_change: 0,
      documents_to_sign: 0,
      return_to_sign: 0,
      payment_failed: 0,
      payment_paid_twice: 0,
      attested_to_pay: 0,
      payments_to_sign: 0,
    })
  })

  it('counts a return that waits for its signature, and leaves its own deadline out of the deadline count', async () => {
    const { countDeadlinesNeedingAction, listReturnsToSign } = await import('../categories')
    const vat = { kind: 'vat', deadline_ids: ['d-1'] }
    const correction = { kind: 'vat', deadline_ids: [] }
    vi.mocked(listReturnsToSign).mockResolvedValueOnce([vat, correction] as never[])
    const read = await getWorklistCounts(supabase, 'company-1')
    expect(read.counts.return_to_sign).toBe(2)
    expect(read.total).toBe(33)
    expect(listReturnsToSign).toHaveBeenCalledWith(supabase, 'company-1')
    expect(countDeadlinesNeedingAction).toHaveBeenLastCalledWith(supabase, 'company-1', ['d-1'])

    // The list the caller has is used instead of a second read.
    vi.mocked(listReturnsToSign).mockClear()
    const given = await getWorklistCounts(supabase, 'company-1', { returnsToSign: Promise.resolve([vat] as never[]) })
    expect(given.counts.return_to_sign).toBe(1)
    expect(listReturnsToSign).not.toHaveBeenCalled()
    expect(countDeadlinesNeedingAction).toHaveBeenLastCalledWith(supabase, 'company-1', ['d-1'])
  })

  it('counts the invoices whose bank payment did not go through into the total, and takes the count from a caller-supplied list', async () => {
    const { countPaymentsFailedDue } = await import('../categories')
    vi.mocked(countPaymentsFailedDue).mockResolvedValueOnce(2)
    const first = await getWorklistCounts(supabase, 'company-1')
    expect(first.counts.payment_failed).toBe(2)
    expect(first.total).toBe(33)
    expect(countPaymentsFailedDue).toHaveBeenCalledWith(supabase, 'company-1')
    vi.mocked(countPaymentsFailedDue).mockClear()
    const second = await getWorklistCounts(supabase, 'company-1', { paymentsFailedDue: Promise.resolve([{ payment_order_id: 'o1' }] as never[]) })
    expect(second.counts.payment_failed).toBe(1)
    expect(second.total).toBe(32)
    expect(countPaymentsFailedDue).not.toHaveBeenCalled()
  })

  it('counts the payments that seem to have left twice, from a caller-supplied list when given', async () => {
    const { countPaymentsPaidTwiceDue } = await import('../categories')
    const base = (await getWorklistCounts(supabase, 'company-1', { paymentsPaidTwiceDue: [] })).total
    expect(countPaymentsPaidTwiceDue).not.toHaveBeenCalled()
    vi.mocked(countPaymentsPaidTwiceDue).mockResolvedValueOnce(4)
    const counted = await getWorklistCounts(supabase, 'company-1')
    expect(counted.counts.payment_paid_twice).toBe(4)
    expect(counted.total).toBe(base + 4)
    expect(countPaymentsPaidTwiceDue).toHaveBeenCalledWith(supabase, 'company-1')
    const given = await getWorklistCounts(supabase, 'company-1', { paymentsPaidTwiceDue: Promise.resolve([{ transaction_id: 't1' }] as never[]) })
    expect(given.counts.payment_paid_twice).toBe(1)
    expect(given.total).toBe(base + 1)
  })

  it('counts the invoices to pay as one row in the total, from a caller-supplied value when given', async () => {
    const { countAttestedToPayDue } = await import('../categories')
    vi.mocked(countAttestedToPayDue).mockResolvedValueOnce(3)
    const base = (await getWorklistCounts(supabase, 'company-1', { attestedToPayDue: null })).total
    vi.mocked(countAttestedToPayDue).mockClear()
    const counted = await getWorklistCounts(supabase, 'company-1')
    expect(counted.counts.attested_to_pay).toBe(3)
    // One payment run, however many invoices: the total moves by one.
    expect(counted.total).toBe(base + 1)
    vi.mocked(countAttestedToPayDue).mockClear()
    const given = await getWorklistCounts(supabase, 'company-1', { attestedToPayDue: Promise.resolve({ count: 2, next_due: '2026-11-19', overdue: 0 }) })
    expect(given.counts.attested_to_pay).toBe(2)
    expect(countAttestedToPayDue).not.toHaveBeenCalled()
  })

  it('counts the bank payments nobody has signed as one row in the total, from a caller-supplied value when given (crm#1925)', async () => {
    const { countPaymentsToSignDue } = await import('../categories')
    const base = (await getWorklistCounts(supabase, 'company-1', { paymentsToSignDue: null })).total
    expect(countPaymentsToSignDue).not.toHaveBeenCalled()
    vi.mocked(countPaymentsToSignDue).mockResolvedValueOnce(3)
    const counted = await getWorklistCounts(supabase, 'company-1')
    expect(counted.counts.payments_to_sign).toBe(3)
    // One visit to Betalningar, however many payments wait: the total moves by one.
    expect(counted.total).toBe(base + 1)
    expect(countPaymentsToSignDue).toHaveBeenCalledWith(supabase, 'company-1')
    vi.mocked(countPaymentsToSignDue).mockClear()
    const given = await getWorklistCounts(supabase, 'company-1', {
      paymentsToSignDue: Promise.resolve({ count: 2, to_approve: 2, next_date: '2026-11-20', amount: 5000, currency: 'SEK' }),
    })
    expect(given.counts.payments_to_sign).toBe(2)
    expect(given.total).toBe(base + 1)
    expect(countPaymentsToSignDue).not.toHaveBeenCalled()
  })

  it('says where the company\'s inbox lives: the new Inkorg in the rollout, else the workspace', async () => {
    const saved = process.env.INKORG_V2_COMPANY_IDS
    try {
      process.env.INKORG_V2_COMPANY_IDS = 'company-1'
      expect((await getWorklistCounts(supabase, 'company-1')).inboxHref).toBe('/inkorg')
      delete process.env.INKORG_V2_COMPANY_IDS
      expect((await getWorklistCounts(supabase, 'company-1')).inboxHref).toBe('/e/general/invoice-inbox')
    } finally {
      if (saved === undefined) delete process.env.INKORG_V2_COMPANY_IDS
      else process.env.INKORG_V2_COMPANY_IDS = saved
    }
  })

  it('counts the open suggestions into the total, and takes the count from a caller-supplied list', async () => {
    const { listOpenSuggestions } = await import('@/lib/suggestions/list')
    vi.mocked(listOpenSuggestions).mockResolvedValueOnce([{ suggestion_id: 's1' }, { suggestion_id: 's2' }] as never[])
    const first = await getWorklistCounts(supabase, 'company-1')
    expect(first.counts.suggestion).toBe(2)
    expect(first.total).toBe(33)
    expect(listOpenSuggestions).toHaveBeenCalledWith(supabase, 'company-1')
    vi.mocked(listOpenSuggestions).mockClear()
    const second = await getWorklistCounts(supabase, 'company-1', { openSuggestions: Promise.resolve([{ suggestion_id: 's1' }] as never[]) })
    expect(second.counts.suggestion).toBe(1)
    expect(listOpenSuggestions).not.toHaveBeenCalled()
  })

  it('counts the bank connections still to switch into the total, and takes the count from a caller-supplied list', async () => {
    const { countBankSwitchDue } = await import('../categories')
    vi.mocked(countBankSwitchDue).mockResolvedValueOnce(2)
    const first = await getWorklistCounts(supabase, 'company-1')
    expect(first.counts.bank_switch).toBe(2)
    expect(first.total).toBe(33)
    expect(countBankSwitchDue).toHaveBeenCalledWith(supabase, 'company-1')
    vi.mocked(countBankSwitchDue).mockClear()
    const due = [{ connection_id: 'c1' }] as never[]
    const second = await getWorklistCounts(supabase, 'company-1', { bankSwitchDue: Promise.resolve(due) })
    expect(second.counts.bank_switch).toBe(1)
    expect(countBankSwitchDue).not.toHaveBeenCalled()
  })

  it('counts payouts and collected payments waiting in Avräkningar into the total', async () => {
    const { countCollectionSettlementsToBook, countCollectedPaymentsToBook } = await import('../categories')
    vi.mocked(countCollectionSettlementsToBook).mockResolvedValueOnce(2)
    vi.mocked(countCollectedPaymentsToBook).mockResolvedValueOnce(3)
    const { counts, total } = await getWorklistCounts(supabase, 'company-1')
    expect(counts.collection_settlements_to_book).toBe(2)
    expect(counts.collected_payments_to_book).toBe(3)
    expect(total).toBe(36)
    expect(countCollectionSettlementsToBook).toHaveBeenCalledWith(supabase, 'company-1')
    expect(countCollectedPaymentsToBook).toHaveBeenCalledWith(supabase, 'company-1')
  })

  it('counts collection decisions and collections attention into the total', async () => {
    const { countCollectionDecisionsAndBatch, countCollectionAttention } = await import('../categories')
    vi.mocked(countCollectionDecisionsAndBatch).mockResolvedValueOnce({ decision: 2, batchReady: 0 })
    vi.mocked(countCollectionAttention).mockResolvedValueOnce(1)
    const { counts, total } = await getWorklistCounts(supabase, 'company-1')
    expect(counts.collection_decision).toBe(2)
    expect(counts.collection_attention).toBe(1)
    expect(total).toBe(34)
    expect(countCollectionDecisionsAndBatch).toHaveBeenCalledWith(supabase, 'company-1')
  })

  it('counts the pending collections batch items into the total, on the session client', async () => {
    const { countCollectionDecisionsAndBatch } = await import('../categories')
    vi.mocked(countCollectionDecisionsAndBatch).mockResolvedValueOnce({ decision: 1, batchReady: 4 })
    const { counts, total } = await getWorklistCounts(supabase, 'company-1')
    expect(counts.collection_batch_ready).toBe(4)
    expect(counts.collection_decision).toBe(1)
    expect(total).toBe(36)
    expect(countCollectionDecisionsAndBatch).toHaveBeenCalledTimes(1)
    expect(countCollectionDecisionsAndBatch).toHaveBeenCalledWith(supabase, 'company-1')
  })

  it('counts the pending reminder batch items into the total, on the session client', async () => {
    const { countReminderBatchReady } = await import('../categories')
    vi.mocked(countReminderBatchReady).mockResolvedValueOnce(3)
    const { counts, total } = await getWorklistCounts(supabase, 'company-1')
    expect(counts.reminder_batch_ready).toBe(3)
    expect(total).toBe(34)
    expect(countReminderBatchReady).toHaveBeenCalledWith(supabase, 'company-1')
  })

  it('counts failed Peppol deliveries on the caller session client, like every other category', async () => {
    const { countFailedPeppolDeliveries } = await import('../categories')
    await getWorklistCounts(supabase, 'company-1')
    expect(countFailedPeppolDeliveries).toHaveBeenCalledWith(supabase, 'company-1')
  })

  it('takes the suggested-match count from a caller-supplied list instead of rescanning', async () => {
    const { countSuggestedMatches } = await import('../categories')
    const matches = [{ transactionId: 't1' }, { transactionId: 't2' }, { transactionId: 't3' }] as never[]
    const { counts } = await getWorklistCounts(supabase, 'company-1', {
      suggestedMatches: Promise.resolve(matches),
    })
    expect(counts.suggested_match).toBe(3)
    expect(countSuggestedMatches).not.toHaveBeenCalled()
  })

  it('takes the expense-payout count from a caller-supplied list instead of rescanning', async () => {
    const { countExpensePayoutsDue } = await import('../categories')
    const people = [{ key: 'owner:Anna' }, { key: 'emp-1' }, { key: 'emp-2' }] as never[]
    const { counts } = await getWorklistCounts(supabase, 'company-1', {
      expensePayoutsDue: Promise.resolve(people),
    })
    expect(counts.expense_payout).toBe(3)
    expect(countExpensePayoutsDue).not.toHaveBeenCalled()
  })

  it('takes the skattekonto payment count from a caller-supplied value instead of rescanning', async () => {
    const { countSkattekontoPaymentDue } = await import('../categories')
    const due = { due: '2026-09-12', amount: 1000 } as never
    const withDue = await getWorklistCounts(supabase, 'company-1', {
      skattekontoPaymentDue: Promise.resolve(due),
    })
    expect(withDue.counts.skattekonto_payment_due).toBe(1)
    // null is a value ("nothing to pay in"), not an absent option.
    const without = await getWorklistCounts(supabase, 'company-1', { skattekontoPaymentDue: null })
    expect(without.counts.skattekonto_payment_due).toBe(0)
    expect(countSkattekontoPaymentDue).not.toHaveBeenCalled()
  })

  it('does not count the Dokument rows for a company outside the section, nor the brain rows outside the brain', async () => {
    const c = await import('../categories')
    vi.mocked(c.countHeldDocuments).mockResolvedValue(2)
    vi.mocked(c.countUnclassifiedDocuments).mockResolvedValue(3)
    vi.mocked(c.countDocumentFieldReviews).mockResolvedValue(4)
    vi.mocked(c.countMissedAgreementPayments).mockResolvedValue(5)
    vi.mocked(c.countArkivFindings).mockResolvedValue(6)

    // Neither flag: every arkiv row is 0 and no query runs, the pages they lead to are 404 here.
    const off = await getWorklistCounts(supabase, 'company-1')
    expect(off.counts).toMatchObject({ document_relevance: 0, document_unclassified: 0, document_field_review: 0, agreement_payment_missed: 0, arkiv_finding: 0 })
    expect(off.total).toBe(31)
    expect(c.countHeldDocuments).not.toHaveBeenCalled()
    expect(c.countArkivFindings).not.toHaveBeenCalled()

    // The section open: held and untyped documents count, the brain rows still do not.
    process.env.ARKIV_COMPANY_IDS = 'company-1'
    const section = await getWorklistCounts(supabase, 'company-1')
    expect(section.counts).toMatchObject({ document_relevance: 2, document_unclassified: 3, document_field_review: 0, agreement_payment_missed: 0, arkiv_finding: 0 })
    expect(section.total).toBe(36)
    expect(c.countDocumentFieldReviews).not.toHaveBeenCalled()

    // The brain too: everything counts.
    process.env.ARKIV_BRAIN_COMPANY_IDS = 'company-1'
    const brain = await getWorklistCounts(supabase, 'company-1')
    expect(brain.counts).toMatchObject({ document_relevance: 2, document_unclassified: 3, document_field_review: 4, agreement_payment_missed: 5, arkiv_finding: 6 })
    expect(brain.total).toBe(51)
  })

  it('excludes suggested_match from the total (subset of book_transaction)', async () => {
    const { total } = await getWorklistCounts(supabase, 'company-1')
    // 4 + 7 + 6 + 1 + 3 + 1 (the overdue group) + 1 + 2 + 1 + 2 (people
    // owed for utlägg) + 1 (skattekonto payment) + 2 (failed Peppol
    // deliveries), without the 2 suggested matches.
    expect(total).toBe(31)
  })

  it('takes the overdue customer invoices as ONE item: the count says how many, the total adds 1 (crm#1084)', async () => {
    const { getOverdueInvoicesDue } = await import('../categories')
    const group = { count: 896, remaining_sek: 1_000_000, unconverted_count: 2, oldest_due_date: '2025-01-31', oldest_days_overdue: 620 }
    vi.mocked(getOverdueInvoicesDue).mockResolvedValueOnce(group)
    const many = await getWorklistCounts(supabase, 'company-1')
    expect(many.counts.overdue_invoice).toBe(896)
    expect(many.total).toBe(31)
    // The row's facts travel with the counts, so a refetch updates both.
    expect(many.overdueInvoices).toEqual(group)
    expect(getOverdueInvoicesDue).toHaveBeenCalledWith(supabase, 'company-1')

    vi.mocked(getOverdueInvoicesDue).mockResolvedValueOnce(null)
    const none = await getWorklistCounts(supabase, 'company-1')
    expect(none.counts.overdue_invoice).toBe(0)
    expect(none.total).toBe(30)
    expect(none.overdueInvoices).toBeNull()
  })
})
