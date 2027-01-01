import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  INVOICE_SOURCED_ENTRY_TYPES,
  getInvoiceReferencesForJournalEntries,
  getInvoicesExplainingJournalEntries,
  getJournalEntryUnderlagReferences,
  getSupplierInvoicesExplainingJournalEntries,
  type ExplainableJournalEntry,
} from '../journal-entry-references'
import { MAX_CHAIN_WALK } from '../correction-chain'

/**
 * The resolver issues its queries in a fixed `.from()` order, and the queued
 * mock consumes one enqueued result per `.from()` call:
 *   1. invoices                  (direct journal_entry_id link)
 *   2. invoice_payments          (payment rows → invoice_id)
 *   3. invoices                  (by id: only when step 2 found new ids)
 *   4. supplier_invoices         (registration_journal_entry_id)
 *   5. supplier_invoices         (payment_journal_entry_id)
 *   6. supplier_invoice_payments (payment rows → supplier_invoice_id)
 *   7. supplier_invoices         (by id: only when step 6 found new ids)
 *   7b. document_attachments     (only when a paid invoice has no anchored
 *                                 file and a registration verifikat)
 *   8. journal_entries           (the entry's own source_type / source_id)
 *   9. salary_runs               (by id: only when step 8 says salary_payment)
 *  10. journal_entries           (the corrected original: only for a correction)
 *  11. mileage_trips             (the booked trips behind it)
 *
 * Steps 8 to 11 run LAST on purpose: every case below that enqueues only the
 * invoice arms leaves the queue empty there, which the mock resolves as
 * `{ data: null }`, i.e. no salary and no körjournal reference.
 */
describe('getJournalEntryUnderlagReferences', () => {
  const run = (results: { data: unknown }[], options?: { salaryRunBestEffort?: boolean }) => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany(results)
    return getJournalEntryUnderlagReferences(
      supabase as unknown as SupabaseClient,
      'company-1',
      'je-1',
      options,
    )
  }

  it('surfaces a customer invoice linked only via a cash-method payment row', async () => {
    // The reported gap: debit 1930 / credit 3001, invoice linked through
    // invoice_payments, no document attached and no direct invoice link.
    const refs = await run([
      { data: [] }, // 1. invoices direct: none
      { data: [{ invoice_id: 'inv-x' }] }, // 2. invoice_payments
      { data: [{ id: 'inv-x', invoice_number: '003' }] }, // 3. invoices by id
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
    ])

    expect(refs).toEqual([{ type: 'invoice', id: 'inv-x', number: '003' }])
  })

  it("names a self-billed invoice by the customer's number, booked or paid by the verifikat", async () => {
    // The customer issued it: our invoice_number is null by design.
    const refs = await run([
      { data: [{ id: 'inv-booked', invoice_number: null, external_invoice_number: 'S2263' }] }, // 1. invoices direct
      { data: [{ invoice_id: 'inv-paid' }] }, // 2. invoice_payments
      { data: [{ id: 'inv-paid', invoice_number: null, external_invoice_number: 'S2264' }] }, // 3. invoices by id
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
    ])

    expect(refs).toEqual([
      { type: 'invoice', id: 'inv-booked', number: 'S2263' },
      { type: 'invoice', id: 'inv-paid', number: 'S2264' },
    ])
  })

  it('surfaces a supplier invoice linked via its registration booking', async () => {
    const refs = await run([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments (empty → step 3 skipped)
      { data: [{ id: 'si-1', supplier_invoice_number: 'LF-001' }] }, // 4. registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
    ])

    expect(refs).toEqual([{ type: 'supplier_invoice', id: 'si-1', number: 'LF-001' }])
  })

  it('surfaces the retained PDF through a supplier payment reference', async () => {
    const refs = await run([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [{
        id: 'si-1',
        supplier_invoice_number: 'LF-001',
        document_id: 'doc-1',
        document: { journal_entry_id: 'je-9' },
      }] }, // 5. supplier payment
      { data: [{ supplier_invoice_id: 'si-1' }] }, // 6. supplier_invoice_payments
    ])

    expect(refs).toEqual([{
      type: 'supplier_invoice',
      id: 'si-1',
      number: 'LF-001',
      document_id: 'doc-1',
    }])
  })

  it("hands a payment the first document on its invoice's registration verifikat when the invoice has no file", async () => {
    // The invoice was registered without its file and its contract linked
    // to the registration verifikat from the invoice page.
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [{
        id: 'si-1',
        supplier_invoice_number: '2611',
        document_id: null,
        document: null,
        registration_journal_entry_id: 'je-reg',
      }] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      { data: [{ id: 'contract', journal_entry_id: 'je-reg', is_current_version: true }] }, // 7b. the registration's documents
    ])

    const refs = await getJournalEntryUnderlagReferences(supabase as unknown as SupabaseClient, 'company-1', 'je-1')

    expect(refs).toEqual([{ type: 'supplier_invoice', id: 'si-1', number: '2611', document_id: 'contract' }])
    // Unstruck documents of the company on the registration verifikat.
    expect(findCalls('document_attachments', 'in')).toEqual([['journal_entry_id', ['je-reg']]])
    expect(findCalls('document_attachments', 'is')).toEqual([['link_struck_at', null]])
  })

  it('never hands the registration verifikat a document from the payment side', async () => {
    // Asked about the registration: no fallback read, the reference carries no file.
    const refs = await run([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [{
        id: 'si-1',
        supplier_invoice_number: '2611',
        document_id: null,
        document: null,
        registration_journal_entry_id: 'je-1',
      }] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
    ])

    expect(refs).toEqual([{ type: 'supplier_invoice', id: 'si-1', number: '2611' }])
  })

  it('withholds a FLOATING supplier-invoice document but keeps the reference', async () => {
    // An unanchored document (journal_entry_id IS NULL) sits outside the WORM
    // deletion guards, so every missing-underlag surface refuses to count it.
    // Handing it out here is what made the verifikat view show an underlag
    // while the list warned "Underlag saknas" on the same row.
    const refs = await run([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [{
        id: 'si-1',
        supplier_invoice_number: 'LF-001',
        document_id: 'doc-1',
        document: { journal_entry_id: null },
      }] }, // 5. supplier payment
      { data: [{ supplier_invoice_id: 'si-1' }] }, // 6. supplier_invoice_payments
    ])

    expect(refs).toEqual([{ type: 'supplier_invoice', id: 'si-1', number: 'LF-001' }])
  })

  it('accepts the embedded document row in PostgREST array form', async () => {
    const refs = await run([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [{
        id: 'si-1',
        supplier_invoice_number: 'LF-001',
        document_id: 'doc-1',
        document: [{ journal_entry_id: 'je-9' }],
      }] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
    ])

    expect(refs).toEqual([{
      type: 'supplier_invoice',
      id: 'si-1',
      number: 'LF-001',
      document_id: 'doc-1',
    }])
  })

  it('returns nothing when no invoice is linked (warning legitimately stays)', async () => {
    const refs = await run([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
    ])

    expect(refs).toEqual([])
  })

  it('deduplicates an invoice reachable via both the direct link and a payment row', async () => {
    const refs = await run([
      { data: [{ id: 'inv-x', invoice_number: '003' }] }, // 1. invoices direct
      { data: [{ invoice_id: 'inv-x' }] }, // 2. invoice_payments (already known → step 3 skipped)
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
    ])

    expect(refs).toEqual([{ type: 'invoice', id: 'inv-x', number: '003' }])
  })

  it('returns both a customer and a supplier invoice, customer first', async () => {
    const refs = await run([
      { data: [{ id: 'inv-a', invoice_number: 'A1' }] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments (empty → step 3 skipped)
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [{ supplier_invoice_id: 'si-2' }] }, // 6. supplier_invoice_payments
      { data: [{ id: 'si-2', supplier_invoice_number: 'LF-2' }] }, // 7. supplier by id
    ])

    expect(refs).toEqual([
      { type: 'invoice', id: 'inv-a', number: 'A1' },
      { type: 'supplier_invoice', id: 'si-2', number: 'LF-2' },
    ])
  })

  it('asks only for ISSUED customer invoices: a draft or cancelled one is no underlag (#2298)', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueueMany([
      { data: [] }, // 1. invoices direct
      { data: [{ invoice_id: 'inv-x' }] }, // 2. invoice_payments
      { data: [] }, // 3. invoices by id: the cancelled invoice is filtered out server-side
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
    ])
    const refs = await getJournalEntryUnderlagReferences(
      mock.supabase as unknown as SupabaseClient,
      'company-1',
      'je-1',
    )
    expect(refs).toEqual([])
    const notCalls = mock.findCalls('invoices', 'not')
    expect(notCalls).toHaveLength(2)
    for (const call of notCalls) expect(call).toEqual(['status', 'in', '("draft","cancelled")'])
  })

  it('surfaces the lönekörning that posted the entry, off the entry own source columns', async () => {
    // The whole relation: createSalaryRunEntries() writes source_type
    // 'salary_payment' with source_id = salary_runs.id, so no join is needed.
    const refs = await run([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      { data: { source_type: 'salary_payment', source_id: 'run-1' } }, // 8. journal_entries
      { data: { id: 'run-1', period_year: 2026, period_month: 7 } }, // 9. salary_runs
    ])

    expect(refs).toEqual([{ type: 'salary_run', id: 'run-1', number: '2026-07' }])
  })

  it.each([
    ['the entry source read', [{ data: null, error: { message: 'outage' } }]],
    ['the salary run read', [{ data: { source_type: 'salary_payment', source_id: 'run-1' } }, { data: null, error: { message: 'outage' } }]],
  ])('rejects when %s fails, so the caller retries instead of showing no underlag', async (_read, tail) => {
    await expect(run([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      ...tail,
    ] as never)).rejects.toThrow('outage')
  })

  it.each([
    ['the entry source read', [{ data: null, error: { message: 'outage' } }]],
    ['the salary run read', [{ data: { source_type: 'salary_payment', source_id: 'run-1' } }, { data: null, error: { message: 'outage' } }]],
  ])('best effort (the PDF export): %s failing keeps the other references', async (_read, tail) => {
    await expect(run([
      { data: [{ id: 'inv-1', invoice_number: '1001' }] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      ...tail,
    ] as never, { salaryRunBestEffort: true })).resolves.toEqual([{ type: 'invoice', id: 'inv-1', number: '1001' }])
  })

  it('pads the salary period to YYYY-MM', async () => {
    const refs = await run([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      { data: { source_type: 'salary_payment', source_id: 'run-2' } }, // 8. journal_entries
      { data: { id: 'run-2', period_year: 2026, period_month: 3 } }, // 9. salary_runs
    ])

    expect(refs).toEqual([{ type: 'salary_run', id: 'run-2', number: '2026-03' }])
  })

  it('never returns a dead link: a source_id with no readable run yields nothing', async () => {
    const refs = await run([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      { data: { source_type: 'salary_payment', source_id: 'run-gone' } }, // 8. journal_entries
      { data: null }, // 9. salary_runs: deleted, or another company's
    ])

    expect(refs).toEqual([])
  })

  it('surfaces the körjournal a milersättning verifikat was booked from, with its booked trip count', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      { data: { source_type: 'manual', source_id: null } }, // 8. journal_entries
      { data: [{ journal_entry_id: 'je-1' }, { journal_entry_id: 'je-1' }] }, // 11. mileage_trips
    ])
    const refs = await getJournalEntryUnderlagReferences(supabase as unknown as SupabaseClient, 'company-1', 'je-1')

    expect(refs).toEqual([{ type: 'mileage', id: 'je-1', number: '2' }])
    // The company's booked trips on this verifikat only: a draft trip backs nothing.
    expect(findCalls('mileage_trips', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['status', 'booked'],
    ])
    expect(findCalls('mileage_trips', 'in')).toEqual([['journal_entry_id', ['je-1']]])
  })

  it('names the körjournal on a correction, whose trips stay on the verifikat it corrects', async () => {
    const { supabase, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueueMany([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      { data: { source_type: 'correction', source_id: null, correction_of_id: 'je-booked' } }, // 8. journal_entries
      { data: { id: 'je-booked', correction_of_id: null, source_type: 'manual', source_id: null } }, // 10. the original
      { data: [{ journal_entry_id: 'je-booked' }, { journal_entry_id: 'je-booked' }] }, // 11. mileage_trips
    ])
    const refs = await getJournalEntryUnderlagReferences(supabase as unknown as SupabaseClient, 'company-1', 'je-1')

    expect(refs).toEqual([{ type: 'mileage', id: 'je-1', number: '2' }])
    expect(findCalls('mileage_trips', 'in')).toEqual([['journal_entry_id', ['je-booked']]])
  })

  it('names no körjournal when no booked trip is behind the verifikat', async () => {
    const refs = await run([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      { data: { source_type: 'manual', source_id: null } }, // 8. journal_entries
      { data: [] }, // 11. mileage_trips
    ])

    expect(refs).toEqual([])
  })

  it('throws when the körjournal cannot be read, instead of answering a verifikat without underlag', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      { data: { source_type: 'manual', source_id: null } }, // 8. journal_entries
      { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }, // 11. mileage_trips
    ])
    await expect(
      getJournalEntryUnderlagReferences(supabase as unknown as SupabaseClient, 'company-1', 'je-1'),
    ).rejects.toMatchObject({ code: '57014' })
  })

  it('throws when the salary run cannot be read, instead of answering a verifikat without underlag', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      { data: { source_type: 'salary_payment', source_id: 'run-1' } }, // 8. journal_entries
      { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }, // 9. salary_runs
    ])
    await expect(
      getJournalEntryUnderlagReferences(supabase as unknown as SupabaseClient, 'company-1', 'je-1'),
    ).rejects.toMatchObject({ code: '57014' })
  })

  it('leaves a non-salary source_type alone and never reads salary_runs', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueueMany([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      { data: { source_type: 'bank_transaction', source_id: 'txn-1' } }, // 8. journal_entries
    ])
    const refs = await getJournalEntryUnderlagReferences(
      mock.supabase as unknown as SupabaseClient,
      'company-1',
      'je-1',
    )

    expect(refs).toEqual([])
    expect(mock.calls.some((c) => c.table === 'salary_runs')).toBe(false)
  })

  it('scopes both salary reads to the company (defense in depth alongside RLS)', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueueMany([
      { data: [] }, // 1. invoices direct
      { data: [] }, // 2. invoice_payments
      { data: [] }, // 4. supplier registration
      { data: [] }, // 5. supplier payment
      { data: [] }, // 6. supplier_invoice_payments
      { data: { source_type: 'salary_payment', source_id: 'run-1' } }, // 8. journal_entries
      { data: { id: 'run-1', period_year: 2026, period_month: 7 } }, // 9. salary_runs
    ])
    await getJournalEntryUnderlagReferences(
      mock.supabase as unknown as SupabaseClient,
      'company-1',
      'je-1',
    )

    expect(mock.findCalls('journal_entries', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['id', 'je-1'],
    ])
    expect(mock.findCalls('salary_runs', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['id', 'run-1'],
    ])
  })
})

/**
 * Batch resolver behind every TS mirror of the RPC's customer-invoice arm
 * (#2298). Fixed `.from()` order: invoices (by journal_entry_id), then
 * invoice_payments (by journal_entry_id).
 */
describe('getInvoiceReferencesForJournalEntries', () => {
  const setup = (results: { data: unknown }[]) => {
    const mock = createQueuedMockSupabase()
    mock.enqueueMany(results)
    return mock
  }

  it('returns nothing, without a round trip, for an empty id list', async () => {
    const mock = setup([])
    const refs = await getInvoiceReferencesForJournalEntries(
      mock.supabase as unknown as SupabaseClient,
      'company-1',
      [],
    )
    expect(refs.size).toBe(0)
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('maps the registration link and payment rows onto their entries, deduplicated', async () => {
    const mock = setup([
      { data: [{ id: 'inv-reg', journal_entry_id: 'je-1' }] },
      {
        data: [
          // The reported case: a SIE-imported voucher matched to an invoice.
          { id: 'pay-a', invoice_id: 'inv-imp', journal_entry_id: 'je-2' },
          // Same invoice already reached through the direct link: once.
          { id: 'pay-b', invoice_id: 'inv-reg', journal_entry_id: 'je-1' },
          // One deposit settling two invoices: both are references.
          { id: 'pay-c', invoice_id: 'inv-other', journal_entry_id: 'je-2' },
          // Defensive: a row without an invoice id is not a reference.
          { id: 'pay-d', invoice_id: null, journal_entry_id: 'je-3' },
        ],
      },
    ])
    const refs = await getInvoiceReferencesForJournalEntries(
      mock.supabase as unknown as SupabaseClient,
      'company-1',
      ['je-1', 'je-2', 'je-3'],
    )
    expect(Array.from(refs.entries())).toEqual([
      ['je-1', ['inv-reg']],
      ['je-2', ['inv-imp', 'inv-other']],
    ])
  })

  it('scopes both lookups to the company and the given ids', async () => {
    const mock = setup([{ data: [] }, { data: [] }])
    await getInvoiceReferencesForJournalEntries(
      mock.supabase as unknown as SupabaseClient,
      'company-1',
      ['je-1', 'je-2'],
    )
    expect(mock.findCalls('invoices', 'eq')).toContainEqual(['company_id', 'company-1'])
    expect(mock.findCalls('invoices', 'in')).toContainEqual(['journal_entry_id', ['je-1', 'je-2']])
    expect(mock.findCalls('invoice_payments', 'eq')).toContainEqual(['company_id', 'company-1'])
    expect(mock.findCalls('invoice_payments', 'in')).toContainEqual([
      'journal_entry_id',
      ['je-1', 'je-2'],
    ])
  })

  it('asks only for ISSUED invoices on both links, mirroring the RPC status guard', async () => {
    const mock = setup([{ data: [] }, { data: [] }])
    await getInvoiceReferencesForJournalEntries(
      mock.supabase as unknown as SupabaseClient,
      'company-1',
      ['je-1'],
    )
    expect(mock.findCalls('invoices', 'not')).toContainEqual(['status', 'in', '("draft","cancelled")'])
    // The payment query carries the invoice status as an inner embed and
    // filters on it, so a non-issued invoice's payment row never comes back.
    expect(mock.findCall('invoice_payments', 'select')).toEqual([
      'id, invoice_id, journal_entry_id, invoices!inner(status)',
    ])
    expect(mock.findCalls('invoice_payments', 'not')).toContainEqual([
      'invoices.status',
      'in',
      '("draft","cancelled")',
    ])
  })
})

/**
 * Every link through which a register invoice explains an entry (#2351).
 * Fixed `.from()` order per hop: invoices (by journal_entry_id) and
 * invoice_payments for the entries the engine's own source_id did not settle,
 * then journal_entries (by id) for the parents of unresolved stornos and
 * corrections that are not in the batch.
 */
describe('getInvoicesExplainingJournalEntries', () => {
  const setup = (results: { data: unknown }[]) => {
    const mock = createQueuedMockSupabase()
    mock.enqueueMany(results)
    return mock
  }
  const run = (mock: ReturnType<typeof setup>, entries: ExplainableJournalEntry[]) =>
    getInvoicesExplainingJournalEntries(
      mock.supabase as unknown as SupabaseClient,
      'company-1',
      entries,
    )
  const engine = (id: string, sourceId: string): ExplainableJournalEntry =>
    ({ id, source_type: 'invoice_created', source_id: sourceId })
  const storno = (id: string, reversesId: string, sourceId: string | null = null): ExplainableJournalEntry =>
    ({ id, source_type: 'storno', source_id: sourceId, reverses_id: reversesId })
  const correction = (id: string, correctionOfId: string): ExplainableJournalEntry =>
    ({ id, source_type: 'correction', source_id: null, correction_of_id: correctionOfId })
  const other = (id: string, sourceType = 'import', sourceId: string | null = null): ExplainableJournalEntry =>
    ({ id, source_type: sourceType, source_id: sourceId })
  const parentFetches = (mock: ReturnType<typeof setup>) => mock.findCalls('journal_entries', 'in')

  it('pins the engine source types whose source_id is a register invoice', () => {
    // rot_rut_payout carries the ROT/RUT request id, never an invoice.
    expect([...INVOICE_SOURCED_ENTRY_TYPES].sort()).toEqual([
      'credit_note',
      'invoice_cash_payment',
      'invoice_created',
      'invoice_paid',
      'reminder_fee',
    ])
  })

  it('returns nothing, without a round trip, for an empty list', async () => {
    const mock = setup([])
    expect((await run(mock, [])).size).toBe(0)
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('attributes an engine entry by its source_id with no round trip, even when that invoice is gone', async () => {
    // A missing invoice is a data defect for the caller to report
    // (CUSTOMER_NOT_FOUND in the PS), never a reason to fall silent.
    const mock = setup([])
    const refs = await run(mock, [engine('je-1', 'inv-gone')])
    expect(Array.from(refs.entries())).toEqual([['je-1', ['inv-gone']]])
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('resolves a non-engine entry through the invoice-side links', async () => {
    const mock = setup([
      { data: [] },
      { data: [{ id: 'pay-1', invoice_id: 'inv-x', journal_entry_id: 'je-imp' }] },
    ])
    const refs = await run(mock, [other('je-imp')])
    expect(Array.from(refs.entries())).toEqual([['je-imp', ['inv-x']]])
    expect(mock.supabase.from).toHaveBeenCalledTimes(2)
  })

  it('a storno in the same batch as its engine original inherits the invoice without a fetch (#2351)', async () => {
    const mock = setup([{ data: [] }, { data: [] }])
    const refs = await run(mock, [engine('je-o', 'inv-1'), storno('je-s', 'je-o')])
    expect(refs.get('je-o')).toEqual(['inv-1'])
    expect(refs.get('je-s')).toEqual(['inv-1'])
    expect(parentFetches(mock)).toEqual([])
    expect(mock.supabase.from).toHaveBeenCalledTimes(2)
  })

  it('follows reverses_id, never the copied source_id: a storno of a bank booking resolves to nothing', async () => {
    // reverseEntry() copies the original's source_id verbatim; on a bank
    // booking that is a transaction id, which no reader may take for an
    // invoice. The link column says what the storno cancels.
    const mock = setup([{ data: [] }, { data: [] }])
    const refs = await run(mock, [
      other('je-b', 'bank_transaction', 'tx-1'),
      storno('je-s', 'je-b', 'tx-1'),
    ])
    expect(refs.size).toBe(0)
    expect(parentFetches(mock)).toEqual([])
  })

  it('fetches an original outside the batch by id, company scoped, and both its storno and its correction inherit', async () => {
    // The storno of a May invoice booked in June: the PS for June only holds
    // the storno and the correction, so the original is loaded by id, once.
    const mock = setup([
      { data: [] },
      { data: [] },
      { data: [engine('je-o', 'inv-1')] },
    ])
    const refs = await run(mock, [storno('je-s', 'je-o'), correction('je-c', 'je-o')])
    expect(refs.get('je-s')).toEqual(['inv-1'])
    expect(refs.get('je-c')).toEqual(['inv-1'])
    expect(parentFetches(mock)).toEqual([['id', ['je-o']]])
    expect(mock.findCalls('journal_entries', 'eq')).toContainEqual(['company_id', 'company-1'])
    expect(mock.findCall('journal_entries', 'select')).toEqual([
      'id, source_type, source_id, reverses_id, correction_of_id',
    ])
  })

  it('a storno of a linked import inherits every invoice the payment rows name', async () => {
    // The link lives on the original (invoice_payments.journal_entry_id);
    // the storno gets the whole list, so a mixed-customer settlement stays
    // mixed when it is reversed.
    const mock = setup([
      { data: [] },
      { data: [
        { id: 'pay-1', invoice_id: 'inv-a', journal_entry_id: 'je-imp' },
        { id: 'pay-2', invoice_id: 'inv-b', journal_entry_id: 'je-imp' },
      ] },
    ])
    const refs = await run(mock, [other('je-imp'), storno('je-s', 'je-imp')])
    expect(refs.get('je-s')).toEqual(['inv-a', 'inv-b'])
    expect(parentFetches(mock)).toEqual([])
  })

  it('an explicit link on the correction itself wins over the inherited one', async () => {
    const mock = setup([
      { data: [{ id: 'inv-new', journal_entry_id: 'je-c' }] },
      { data: [] },
    ])
    const refs = await run(mock, [correction('je-c', 'je-o')])
    expect(Array.from(refs.entries())).toEqual([['je-c', ['inv-new']]])
    expect(parentFetches(mock)).toEqual([])
  })

  it('walks a chain of corrections up to its root, one fetch per generation', async () => {
    const mock = setup([
      { data: [] },
      { data: [] },
      { data: [correction('je-c1', 'je-o')] },
      { data: [] },
      { data: [] },
      { data: [engine('je-o', 'inv-1')] },
    ])
    const refs = await run(mock, [correction('je-c2', 'je-c1')])
    expect(refs.get('je-c2')).toEqual(['inv-1'])
    expect(parentFetches(mock)).toEqual([
      ['id', ['je-c1']],
      ['id', ['je-o']],
    ])
  })

  it('mirror: a storno whose original no invoice explains resolves to nothing, without a fetch', async () => {
    const mock = setup([{ data: [] }, { data: [] }])
    const refs = await run(mock, [other('je-m', 'manual'), storno('je-s', 'je-m')])
    expect(refs.size).toBe(0)
    expect(parentFetches(mock)).toEqual([])
    expect(mock.supabase.from).toHaveBeenCalledTimes(2)
  })

  it('a cycle terminates without a fetch', async () => {
    const mock = setup([{ data: [] }, { data: [] }])
    const refs = await run(mock, [storno('a', 'b'), storno('b', 'a')])
    expect(refs.size).toBe(0)
    expect(parentFetches(mock)).toEqual([])
  })

  it('bounds an in-batch chain at MAX_CHAIN_WALK links, in either batch order (PR #2354 review)', async () => {
    // je-0 is the engine root and je-k the storno of je-(k-1): eleven links
    // in one batch. The ten within the cap inherit, the eleventh does not,
    // the same answer the fetched walk gives a chain of that length. Both
    // orders: ascending resolves each child off an already attributed
    // parent, descending queues them all and propagates from the root.
    const chain = [engine('je-0', 'inv-1')]
    for (let k = 1; k <= MAX_CHAIN_WALK + 1; k++) chain.push(storno(`je-${k}`, `je-${k - 1}`))
    for (const batch of [chain, [...chain].reverse()]) {
      const mock = setup([{ data: [] }, { data: [] }])
      const refs = await run(mock, batch)
      for (let k = 0; k <= MAX_CHAIN_WALK; k++) expect(refs.get(`je-${k}`), `je-${k}`).toEqual(['inv-1'])
      expect(refs.has(`je-${MAX_CHAIN_WALK + 1}`)).toBe(false)
      expect(parentFetches(mock)).toEqual([])
    }
  })

  it('stops a chain that never reaches a root at MAX_CHAIN_WALK generations', async () => {
    const mock = createQueuedMockSupabase()
    for (let k = 0; k <= MAX_CHAIN_WALK; k++) {
      mock.enqueueMany([
        { data: [] },
        { data: [] },
        { data: [storno(`p${k + 1}`, `p${k + 2}`)] },
      ])
    }
    const refs = await run(mock, [storno('je-s', 'p1')])
    expect(refs.size).toBe(0)
    expect(parentFetches(mock)).toHaveLength(MAX_CHAIN_WALK)
  })
})

describe('getSupplierInvoicesExplainingJournalEntries', () => {
  const run = (results: { data: unknown }[], entries: ExplainableJournalEntry[]) => {
    const mock = createQueuedMockSupabase()
    mock.enqueueMany(results)
    return {
      mock,
      refs: getSupplierInvoicesExplainingJournalEntries(mock.supabase as unknown as SupabaseClient, 'company-1', entries),
    }
  }

  it('attributes a registration, a cash purchase and a credit note by their own source', async () => {
    const { mock, refs } = run([], [
      { id: 'je-1', source_type: 'supplier_invoice_registered', source_id: 'si-1' },
      { id: 'je-2', source_type: 'supplier_invoice_cash_payment', source_id: 'si-2' },
      { id: 'je-3', source_type: 'supplier_credit_note', source_id: 'si-3' },
      { id: 'je-4', source_type: 'supplier_invoice_privately_paid', source_id: 'si-4' },
    ])
    expect(Object.fromEntries(await refs)).toEqual({ 'je-1': ['si-1'], 'je-2': ['si-2'], 'je-3': ['si-3'], 'je-4': ['si-4'] })
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('is no purchase when the verifikat pays the invoice, whichever way it is linked', async () => {
    // A payment has the invoice as its source and in payment_journal_entry_id.
    // Taken for the purchase, it would count the invoice twice.
    const { mock, refs } = run([{ data: [] }, { data: [] }], [
      { id: 'je-p', source_type: 'supplier_invoice_paid', source_id: 'si-1' },
    ])
    expect((await refs).size).toBe(0)
    expect(mock.findCalls('supplier_invoices', 'is')).toEqual([['registration_journal_entry_id', null]])
  })

  it('finds a verifikat the invoice was matched to, registered or booked whole when paid', async () => {
    const { mock, refs } = run([
      { data: [{ id: 'si-1', registration_journal_entry_id: 'je-1' }] },
      { data: [{ id: 'si-2', payment_journal_entry_id: 'je-2' }] },
    ], [
      { id: 'je-1', source_type: 'manual', source_id: null },
      { id: 'je-2', source_type: 'bank_transaction', source_id: 'tx-1' },
    ])
    expect(Object.fromEntries(await refs)).toEqual({ 'je-1': ['si-1'], 'je-2': ['si-2'] })
    expect(mock.findCalls('supplier_invoices', 'eq')).toEqual([['company_id', 'company-1'], ['company_id', 'company-1']])
  })

  it('explains a storno in another month by the purchase it cancels', async () => {
    const { refs } = run([
      { data: [] },
      { data: [] },
      { data: [{ id: 'je-0', source_type: 'supplier_invoice_registered', source_id: 'si-1' }] },
    ], [{ id: 'je-s', source_type: 'storno', source_id: 'si-1', reverses_id: 'je-0' }])
    expect((await refs).get('je-s')).toEqual(['si-1'])
  })
})
