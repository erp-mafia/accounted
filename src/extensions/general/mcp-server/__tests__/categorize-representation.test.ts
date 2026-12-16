/**
 * gnubok_categorize_transaction with representation_participants: the agent
 * states the head count of a representation meal (and, for a receipt with
 * several rates or a tip, its VAT per rate), and the server books the
 * deductible VAT by the one rule (lib/vat/representation-cap.ts) instead of
 * the agent computing it. The staging preview and the approval post the same
 * lines, and a call without the new input stages and books exactly as before.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/transactions/filed-vat-categorize', () => ({
  filedPeriodCategorizeWarning: async () => null,
  transactionsInFiledVatPeriods: async () => new Set(),
}))
import { createTableMockSupabase } from '@/tests/helpers'
import type { MappingResult, Transaction } from '@/types'

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

const { createTxJE } = vi.hoisted(() => ({ createTxJE: vi.fn() }))

vi.mock('@/lib/bookkeeping/transaction-entries', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/transaction-entries')>()),
  createTransactionJournalEntry: createTxJE,
}))
vi.mock('@/lib/transactions/booking-duplicate-detection', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/booking-duplicate-detection')>()),
  detectBookingDuplicate: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/suggestion-log/record', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/suggestion-log/record')>()),
  snapshotSuggestions: vi.fn(async (_s: unknown, companyId: string) => ({ companyId, byTransaction: new Map() })),
  recordDecisions: vi.fn(async () => undefined),
}))
vi.mock('@/lib/bookkeeping/account-validation', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/account-validation')>()),
  findUnresolvableAccounts: vi.fn().mockResolvedValue([]),
  findAccountsAddedOnApproval: vi.fn().mockResolvedValue([]),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: vi.fn().mockResolvedValue({ locked: false }),
}))
vi.mock('@/lib/transactions/inbox-underlag', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/inbox-underlag')>()),
  propagateUnderlagForBookedTransaction: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  upsertCounterpartyTemplate: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/bookkeeping/mapping-engine', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/mapping-engine')>()),
  saveUserMappingRule: vi.fn().mockResolvedValue(undefined),
}))

import { buildTransactionEntryLines } from '@/lib/bookkeeping/transaction-entries'
import { categorizeMatchedTransaction, type CategorizeMatchedTransactionOpts } from '@/lib/transactions/categorize-core'
import { tools } from '../server'
import { toToolError } from '../tool-result'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TX_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_ID = 'user-1'

/** A 1 120 kr dinner at a restaurant: 1 000 kr food and 120 kr moms at 12 %. */
const txRow = {
  id: TX_ID,
  company_id: COMPANY_ID,
  date: '2026-05-12',
  amount: -1120,
  currency: 'SEK',
  amount_sek: -1120,
  exchange_rate: 1,
  description: 'RESTAURANG GRODAN',
  merchant_name: 'Restaurang Grodan',
  cash_account_id: null,
  document_id: 'doc-1',
  journal_entry_id: null,
  is_business: null,
  is_ignored: false,
}

const NOTES = '2 deltagare: Anna Andersson (Acme AB), Erik Ek (eget bolag). Syfte: kundmöte om ramavtal'

/** The receipt on the row, read as a Swedish bill: 1 000 kr food at 12 %, 120 kr moms. */
const RECEIPT = {
  supplier: { name: 'Restaurang Grodan AB', vatNumber: 'SE556677889901' },
  invoice: { currency: 'SEK' },
  totals: { subtotal: 1000, vatAmount: 120, total: 1120 },
  vatBreakdown: [{ rate: 12, base: 1000, amount: 120 }],
}

/** The row's document read as `extracted`. */
function receipt(extracted: unknown) {
  return { document_attachments: { data: { id: 'doc-1', extracted_data: extracted }, error: null } }
}

function ledger(row: Record<string, unknown> = {}, tables: Parameters<typeof createTableMockSupabase>[0] = {}) {
  return createTableMockSupabase({
    company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
    transactions: [
      { data: { ...txRow, ...row }, error: null },
      { data: [{ ...txRow, ...row, journal_entry_id: 'je-1', is_business: true }], error: null },
    ],
    company_settings: { data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1, vat_registered: true }, error: null },
    cash_accounts: { data: [], error: null },
    chart_of_accounts: { data: { account_number: '7631', account_class: 7, is_active: true }, error: null },
    fiscal_periods: { data: [{ id: 'fp-1' }], error: null },
    pending_operations: (chainCalls) =>
      chainCalls.some((c) => c.method === 'insert') ? { data: { id: 'op-1' }, error: null } : { data: [], error: null },
    ...receipt(RECEIPT),
    ...tables,
  })
}

const categorize = tools.find((t) => t.name === 'gnubok_categorize_transaction')!

interface Staged {
  staged: boolean
  preview: { lines: Array<Record<string, unknown>>; representation?: Record<string, unknown> }
}

async function stage(args: Record<string, unknown>, books: Parameters<typeof ledger> = []) {
  const { supabase, payloads } = ledger(...books)
  const staged = (await categorize.execute(
    { transaction_id: TX_ID, ...args },
    COMPANY_ID,
    USER_ID,
    supabase as never,
    { type: 'api_key' } as never,
  )) as Staged
  const [insert] = payloads('pending_operations', 'insert') as Array<{ params: Record<string, unknown> }>
  return { staged, params: insert?.params }
}

/** The lines the approval posts for the staged booking. */
async function approve(opts: CategorizeMatchedTransactionOpts, books: Parameters<typeof ledger> = []) {
  const result = await categorizeMatchedTransaction(ledger(...books).supabase as never, USER_ID, COMPANY_ID, TX_ID, opts)
  expect(result.error).toBeUndefined()
  expect(createTxJE).toHaveBeenCalledTimes(1)
  const posted = createTxJE.mock.calls[0][4] as MappingResult
  return buildTransactionEntryLines(txRow as unknown as Transaction, posted).map((l) => ({
    account_number: l.account_number,
    debit_amount: l.debit_amount,
    credit_amount: l.credit_amount,
    description: l.line_description ?? '',
  }))
}

async function refusal(args: Record<string, unknown>, books: Parameters<typeof ledger> = []) {
  const thrown = await stage(args, books).then(() => null, (err: unknown) => err)
  expect(thrown).not.toBeNull()
  return toToolError(thrown, { toolName: 'gnubok_categorize_transaction' }).error
}

beforeEach(() => {
  vi.clearAllMocks()
  createTxJE.mockResolvedValue({ id: 'je-1', lines: [] })
})

describe('gnubok_categorize_transaction: representation_participants', () => {
  it('stages the deductible moms for the head count, and the approval posts those lines', async () => {
    const { staged, params } = await stage({ category: 'expense_representation', representation_participants: 2, notes: NOTES })

    expect(staged.staged).toBe(true)
    // 2 people at 12 %: 36 kr each, 72 kr of the 120 kr; the other 48 kr is cost on 6072.
    expect(staged.preview.lines).toEqual([
      { account_number: '2641', debit_amount: 72, credit_amount: 0, description: 'Ingående moms, representation 2 deltagare, högst 36 kr/person' },
      expect.objectContaining({ account_number: '6072', debit_amount: 1048, credit_amount: 0 }),
      expect.objectContaining({ account_number: '1930', debit_amount: 0, credit_amount: 1120 }),
    ])
    expect(staged.preview.representation).toMatchObject({
      participants: 2,
      rule: 'cap_single_rate',
      deductible_vat: 72,
      non_deductible_vat: 48,
      per_person_cap: 36,
    })
    expect(params).toMatchObject({ category: 'expense_representation', representation_participants: 2, vat_amount: null, notes: NOTES })

    const posted = await approve({ category: 'expense_representation', representationParticipants: 2, notes: NOTES })
    expect(posted).toEqual(staged.preview.lines)
  })

  // 1 120 kr paid: food 600 + 72, wine 100 + 25, tip 323 kr. 700 kr net is above 300 kr per person for 2.
  const MIXED = { ...RECEIPT, totals: { subtotal: 700, vatAmount: 97, total: 1120 }, vatBreakdown: [{ rate: 12, base: 600, amount: 72 }, { rate: 25, base: 100, amount: 25 }] }
  const MIXED_BREAKDOWN = [{ vat_rate: 12, vat_amount: 72 }, { vat_rate: 25, vat_amount: 25 }]

  it('reads the receipt\'s food and drink per rate: the 46 kr schablon, staged for the approval', async () => {
    const { staged, params } = await stage(
      { category: 'expense_representation', representation_participants: 2, notes: NOTES },
      [{}, receipt(MIXED)],
    )

    expect(staged.preview.representation).toMatchObject({ rule: 'schablon_mixed', deductible_vat: 92, basis: 'receipt' })
    expect(staged.preview.lines[0]).toMatchObject({ account_number: '2641', debit_amount: 92 })
    expect(params).toMatchObject({ representation_participants: 2 })

    const posted = await approve({ category: 'expense_representation', representationParticipants: 2, notes: NOTES }, [{}, receipt(MIXED)])
    expect(posted).toEqual(staged.preview.lines)
  })

  it('takes a breakdown that says what the receipt reads, and stages it for the approval', async () => {
    const { staged, params } = await stage(
      { category: 'expense_representation', representation_participants: 2, representation_vat_breakdown: MIXED_BREAKDOWN, notes: NOTES },
      [{}, receipt(MIXED)],
    )

    expect(staged.preview.lines[0]).toMatchObject({ account_number: '2641', debit_amount: 92 })
    expect(params).toMatchObject({ representation_participants: 2, representation_vat_breakdown: MIXED_BREAKDOWN })
  })

  it('leaves a mixed bill read only as a VAT total to a person: a breakdown cannot supply its rates', async () => {
    const error = await refusal(
      { category: 'expense_representation', representation_participants: 2, representation_vat_breakdown: MIXED_BREAKDOWN, notes: NOTES },
      [{}, receipt({ ...MIXED, vatBreakdown: [] })],
    )

    expect(error.code).toBe('TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE')
    expect(error.details).toMatchObject({ reason: 'rates_unread' })
    expect(JSON.stringify(error)).not.toContain('exempt')
  })

  // The review's case: the dinner read only as totals (1 000 + 120 kr), which put its VAT at 12 %.
  const TOTALS_ONLY = { ...RECEIPT, vatBreakdown: [] }

  it('pins the rate a receipt read only as totals shows: a booking at 25 % still deducts as 12 %', async () => {
    const { staged } = await stage(
      { category: 'expense_representation', vat_treatment: 'standard_25', representation_participants: 2, notes: NOTES },
      [{}, receipt(TOTALS_ONLY)],
    )

    expect(staged.preview.lines[0]).toMatchObject({ account_number: '2641', debit_amount: 72 })
    expect(staged.preview.representation).toMatchObject({ rule: 'cap_single_rate', per_person_cap: 36, basis: 'inferred' })
  })

  it('refuses a breakdown naming another rate than the one a receipt read only as totals shows', async () => {
    const error = await refusal(
      { category: 'expense_representation', representation_participants: 2, representation_vat_breakdown: [{ vat_rate: 25, vat_amount: 120 }], notes: NOTES },
      [{}, receipt(TOTALS_ONLY)],
    )

    expect(error.code).toBe('VALIDATION_ERROR')
    expect(JSON.stringify(error)).toContain('representation_vat_breakdown')
  })

  // The review's cases: a receipt read as 12 % 1 000 + 120 kr, and a breakdown claiming more.
  it.each([
    ['25 % 224 kr for 4', 4, [{ vat_rate: 25, vat_amount: 224 }]],
    ['12 % 200 kr for 10', 10, [{ vat_rate: 12, vat_amount: 200 }]],
    ['6 % 150 kr for 10', 10, [{ vat_rate: 6, vat_amount: 150 }]],
  ])('never deducts more than the receipt shows: a breakdown of %s is refused', async (_case, participants, breakdown) => {
    for (const read of [RECEIPT, { ...RECEIPT, vatBreakdown: [] }]) {
      const error = await refusal(
        { category: 'expense_representation', representation_participants: participants, representation_vat_breakdown: breakdown, notes: NOTES },
        [{}, receipt(read)],
      )
      expect(error.code).toBe('VALIDATION_ERROR')
      expect(JSON.stringify(error)).toContain('representation_vat_breakdown')
    }
  })

  it('deducts the receipt\'s VAT, not 12 % of what was paid: a tip carries none', async () => {
    // 1 220 kr paid for a 1 120 kr bill and a 100 kr tip, read as line items and a VAT total.
    const withTip = {
      ...RECEIPT,
      totals: { vatAmount: 120, total: 1220 },
      vatBreakdown: [],
      lineItems: [{ description: 'Middag', quantity: 1, lineTotal: 1120, vatRate: 12 }, { description: 'Dricks', quantity: 1, lineTotal: 100, vatRate: 0 }],
    }
    const { staged } = await stage(
      { category: 'expense_representation', representation_participants: 10, notes: NOTES },
      [{ amount: -1220, amount_sek: -1220 }, receipt(withTip)],
    )

    expect(staged.preview.lines[0]).toMatchObject({ account_number: '2641', debit_amount: 120 })
    expect(staged.preview.representation).toMatchObject({ rule: 'actual', deductible_vat: 120, basis: 'line_items' })
  })

  it('books on a personalrepresentation account named with account_override and vat_treatment', async () => {
    const { staged } = await stage({
      category: 'expense_representation',
      account_override: '7631',
      vat_treatment: 'reduced_12',
      representation_participants: 3,
      notes: '3 deltagare: personalen. Syfte: julbord',
    })

    expect(staged.preview.lines).toEqual([
      expect.objectContaining({ account_number: '2641', debit_amount: 108 }),
      expect.objectContaining({ account_number: '7631', debit_amount: 1012 }),
      expect.objectContaining({ account_number: '1930', credit_amount: 1120 }),
    ])
  })

  it('books nothing on 2641 when nobody is documented as taking part', async () => {
    const { staged } = await stage({ category: 'expense_representation', representation_participants: 0 })

    expect(staged.preview.lines).toEqual([
      expect.objectContaining({ account_number: '6072', debit_amount: 1120 }),
      expect.objectContaining({ account_number: '1930', credit_amount: 1120 }),
    ])
  })

  it('refuses a vat_amount above the rule\'s figure and names it', async () => {
    const error = await refusal({ category: 'expense_representation', representation_participants: 2, vat_amount: 120, notes: NOTES })

    expect(error.code).toBe('TX_CATEGORIZE_REPRESENTATION_VAT_ABOVE_CAP')
    expect(JSON.stringify(error)).toContain('72,00 kr')
  })

  it.each([
    ['a category whose account is not representation', { category: 'expense_office' }, 'TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE'],
    ['an override account without a vat_treatment (books gross)', { category: 'expense_representation', account_override: '7631' }, 'TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE'],
    ['a private marking', { category: 'private' }, 'TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE'],
  ])('refuses %s', async (_case, args, code) => {
    const error = await refusal({ ...args, representation_participants: 2, notes: NOTES })
    expect(error.code).toBe(code)
  })

  it('holds food at 6 % to 18 kr per person', async () => {
    const shopFood = { ...RECEIPT, totals: { vatAmount: 63.4, total: 1120 }, vatBreakdown: [{ rate: 6, base: 1056.6, amount: 63.4 }] }
    const { staged } = await stage(
      { category: 'expense_representation', vat_treatment: 'reduced_6', representation_participants: 2, notes: NOTES },
      [{}, receipt(shopFood)],
    )

    // 6 % of 1 120 kr is 63,40 kr; 2 people deduct 36 kr.
    expect(staged.preview.lines[0]).toMatchObject({ account_number: '2641', debit_amount: 36 })
    expect(staged.preview.representation).toMatchObject({ rule: 'cap_single_rate', per_person_cap: 18 })
  })

  it.each([
    ['in another currency', { invoice: { currency: 'EUR' }, totals: { total: 98.5 } }],
    ['from a seller abroad', { supplier: { name: 'Restaurant Berlin GmbH', vatNumber: 'DE123456789' }, totals: { total: 1120 } }],
  ])('never computes on a bill from abroad: one %s is refused (ML 13 kap 4 §)', async (_case, extracted) => {
    const error = await refusal(
      { category: 'expense_representation', representation_participants: 2, notes: NOTES },
      [{ document_id: 'doc-1' }, { document_attachments: { data: { id: 'doc-1', extracted_data: extracted }, error: null } }],
    )

    expect(error.code).toBe('TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE')
    expect(JSON.stringify(error)).toContain('foreign_vat')
  })

  it('never computes when a bill from abroad waits in the inbox matched to the row', async () => {
    const error = await refusal(
      { category: 'expense_representation', representation_participants: 2, notes: NOTES },
      [{}, { invoice_inbox_items: { data: [{ document_id: 'doc-2', extracted_data: { invoice: { currency: 'EUR' } } }], error: null } }],
    )

    expect(error.code).toBe('TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE')
    expect(JSON.stringify(error)).toContain('foreign_vat')
  })

  it('waits when the underlag cannot be read, instead of computing on a bill it has not seen', async () => {
    const error = await refusal(
      { category: 'expense_representation', representation_participants: 2, notes: NOTES },
      [{ document_id: 'doc-1' }, { document_attachments: { data: null, error: { message: 'timeout' } } }],
    )

    expect(error.code).toBe('INTERNAL_ERROR')
  })

  it('refuses the approval too when a bill from abroad reached the row after staging', async () => {
    const books = ledger(
      { document_id: 'doc-1' },
      { document_attachments: { data: { id: 'doc-1', extracted_data: { invoice: { currency: 'EUR' } } }, error: null } },
    )

    const result = await categorizeMatchedTransaction(books.supabase as never, USER_ID, COMPANY_ID, TX_ID, {
      category: 'expense_representation',
      representationParticipants: 2,
      notes: NOTES,
    })

    expect(result.errorCode ?? result.error).toBeTruthy()
    expect(JSON.stringify(result)).toContain('TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE')
    expect(createTxJE).not.toHaveBeenCalled()
  })

  it('computes on a Swedish bill read only as a VAT total', async () => {
    const { staged } = await stage(
      { category: 'expense_representation', representation_participants: 2, notes: NOTES },
      [{}, receipt({ ...RECEIPT, totals: { vatAmount: 120, total: 1120 }, vatBreakdown: [] })],
    )

    expect(staged.preview.lines[0]).toMatchObject({ account_number: '2641', debit_amount: 72 })
  })

  it.each([
    ['no underlag at all (a card row from a restaurant abroad looks the same)', [{ document_id: null }], 'none'],
    ['a document not read yet', [{}, receipt(null)], 'unread'],
    ['a Swedish receipt whose VAT was not read', [{}, receipt({ ...RECEIPT, totals: { total: 1120 }, vatBreakdown: [] })], 'vat_unread'],
    ['a receipt whose currency reads "kr" (DKK, NOK and ISK print it too)', [{}, receipt({ ...RECEIPT, invoice: { currency: 'kr' } })], 'unread'],
  ] as Array<[string, Parameters<typeof ledger>, string]>)('deducts nothing without a receipt read as Swedish: %s is refused', async (_case, books, underlag) => {
    const error = await refusal({ category: 'expense_representation', representation_participants: 2, notes: NOTES }, books)

    expect(error.code).toBe('TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE')
    expect(error.details).toMatchObject({ reason: 'no_underlag', underlag })
    const text = JSON.stringify(error)
    if (underlag === 'none') {
      expect(text).toContain('Utan kvitto medges inget momsavdrag')
    } else {
      // A receipt read too little is corrected or booked by a person, never booked without its lawful deduction.
      expect(text).toContain('gnubok_set_inbox_extracted_data')
      expect(text).not.toContain('exempt')
    }
  })

  it.each(['sek', ' SEK ', 'Sek'])('reads the currency %j as kronor', async (currency) => {
    const { staged } = await stage(
      { category: 'expense_representation', representation_participants: 2, notes: NOTES },
      [{}, receipt({ ...RECEIPT, invoice: { currency } })],
    )

    expect(staged.preview.lines[0]).toMatchObject({ account_number: '2641', debit_amount: 72 })
  })

  it('takes a currency code other than kronor (DKK) as a bill from abroad', async () => {
    const error = await refusal(
      { category: 'expense_representation', representation_participants: 2, notes: NOTES },
      [{}, receipt({ ...RECEIPT, invoice: { currency: 'dkk' } })],
    )

    expect(error.details).toMatchObject({ reason: 'foreign_vat' })
  })

  describe('a receipt whose reading was edited: by an agent (gnubok_set_inbox_extracted_data), a person or an API key', () => {
    /** The review's case: the agent set a 12 % dinner's reading to 25 %. */
    const AGENT_25 = { ...RECEIPT, confidence: 0.95, vatBreakdown: [{ rate: 25, base: 480, amount: 120 }] }
    const AGENT_12 = { ...RECEIPT, confidence: 0.95 }
    /** The bank row has no document of its own; the receipt is the inbox item matched to it. */
    const matched = (reading: unknown, document: Record<string, unknown> | ((calls: Array<{ method: string; args: unknown[] }>) => unknown)) =>
      [
        { document_id: null },
        {
          invoice_inbox_items: { data: [{ document_id: 'doc-2', extracted_data: reading, matched_supplier_id: null }], error: null },
          document_attachments: typeof document === 'function' ? document : { data: { id: 'doc-2', ...document }, error: null },
        },
      ] as Parameters<typeof ledger>
    /** The document as a correction leaves it: the agent's reading, the model's kept beside it. */
    const kept = (agent: unknown, model: unknown) => ({
      extracted_data: agent,
      extracted_at: '2026-05-12T10:00:00Z',
      extraction_model: 'claude-sonnet',
      model_reading: { extracted_data: model, extraction_model: 'claude-sonnet', extracted_at: '2026-05-12T10:00:00Z' },
    })

    it('leaves it to a person where the model read other VAT: the review\'s 25 % on a 12 % dinner', async () => {
      const error = await refusal(
        { category: 'expense_representation', representation_participants: 2, notes: NOTES },
        matched(AGENT_25, kept(AGENT_25, RECEIPT)),
      )

      expect(error.code).toBe('TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE')
      expect(error.details).toMatchObject({ reason: 'reading_disagrees' })
      expect(JSON.stringify(error)).not.toContain('exempt')
    })

    it('leaves it to a person where the model read a bill from abroad', async () => {
      const error = await refusal(
        { category: 'expense_representation', representation_participants: 2, notes: NOTES },
        matched(AGENT_12, kept(AGENT_12, { ...RECEIPT, invoice: { currency: 'EUR' } })),
      )

      expect(error.details).toMatchObject({ reason: 'reading_disagrees' })
    })

    it('computes on what the model read where the agent\'s reading shows the same VAT', async () => {
      const { staged } = await stage(
        { category: 'expense_representation', representation_participants: 2, notes: NOTES },
        matched(AGENT_12, kept(AGENT_12, RECEIPT)),
      )

      expect(staged.preview.lines[0]).toMatchObject({ account_number: '2641', debit_amount: 72 })
      expect(staged.preview.representation).toMatchObject({ basis: 'receipt' })
    })

    it.each([
      ['the model never read the document', { extracted_data: AGENT_25, extracted_at: null, extraction_model: 'skipped:no_text', model_reading: null }],
      ['the kept copy belongs to an older reading', { ...kept(AGENT_25, RECEIPT), extracted_at: '2026-05-13T08:00:00Z' }],
    ])('computes on the agent\'s reading alone where %s, and says so in the preview and on the VAT line', async (_case, document) => {
      const { staged } = await stage(
        { category: 'expense_representation', representation_participants: 2, notes: NOTES },
        matched(AGENT_25, document),
      )

      expect(staged.preview.representation).toMatchObject({ basis: 'agent_reading', lines: [{ rate: 25, vat: 120 }] })
      expect(staged.preview.lines[0]).toMatchObject({ account_number: '2641', description: expect.stringContaining('enligt agentens läsning') })
    })

    /** The model read the dinner as totals only, which put its VAT at 12 %. */
    const MODEL_TOTALS = { ...RECEIPT, confidence: 0.9, vatBreakdown: [], totals: { vatAmount: 120, total: 1120 } }

    it('leaves it to a person where an API key\'s field edit changed the VAT (the model\'s confidence kept): the review\'s subtotal 480', async () => {
      // PATCH /api/v1/.../inbox-items/:id (updateInboxItemFields) mirrors the edit and keeps the model's copy and confidence.
      const edited = { ...MODEL_TOTALS, totals: { ...MODEL_TOTALS.totals, subtotal: 480 } }
      const error = await refusal(
        { category: 'expense_representation', representation_participants: 2, notes: NOTES },
        matched(edited, kept(edited, MODEL_TOTALS)),
      )

      expect(error.code).toBe('TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE')
      expect(error.details).toMatchObject({ reason: 'reading_disagrees', edited_reading: { by: 'other' } })
    })

    it('computes as read where an edit left the VAT as the model read it', async () => {
      const edited = { ...MODEL_TOTALS, supplier: { ...MODEL_TOTALS.supplier, name: 'Grodan i Stockholm AB' } }
      const { staged } = await stage(
        { category: 'expense_representation', representation_participants: 2, notes: NOTES },
        matched(edited, kept(edited, MODEL_TOTALS)),
      )

      expect(staged.preview.lines[0]).toMatchObject({ account_number: '2641', debit_amount: 72 })
      expect(staged.preview.representation).toMatchObject({ basis: 'inferred' })
    })

    it('computes on an edit that adds the rates a total did not show, and says the reading was edited', async () => {
      // The model read 97 kr VAT on a mixed bill without its rates; a person added them.
      const model = { ...MIXED, confidence: 0.9, vatBreakdown: [] }
      const { staged } = await stage(
        { category: 'expense_representation', representation_participants: 2, notes: NOTES },
        matched(MIXED, kept(MIXED, model)),
      )

      expect(staged.preview.representation).toMatchObject({ basis: 'edited_reading', rule: 'schablon_mixed', deductible_vat: 92 })
      expect(staged.preview.lines[0]).toMatchObject({ account_number: '2641', description: expect.stringContaining('enligt ändrad läsning') })
    })

    it('refuses when the model\'s reading cannot be read, never taking the agent\'s alone', async () => {
      const error = await refusal(
        { category: 'expense_representation', representation_participants: 2, notes: NOTES },
        matched(AGENT_25, () => ({ data: null, error: { message: 'boom' } })),
      )

      expect(error.code).toBe('INTERNAL_ERROR')
    })
  })

  it('reads an inbox item\'s supplier card: a seller on a card marked EU is abroad', async () => {
    const error = await refusal(
      { category: 'expense_representation', representation_participants: 2, notes: NOTES },
      [
        { document_id: null },
        {
          invoice_inbox_items: {
            data: [{ document_id: 'doc-2', extracted_data: { invoice: { currency: 'SEK' }, supplier: { name: 'Gasthaus' } }, matched_supplier_id: 'sup-1' }],
            error: null,
          },
          suppliers: { data: { supplier_type: 'eu_business' }, error: null },
        },
      ],
    )

    expect(error.code).toBe('TX_CATEGORIZE_REPRESENTATION_NOT_APPLICABLE')
    expect(error.details).toMatchObject({ reason: 'foreign_vat' })
  })

  it('tells the agent on a row in another currency that foreign VAT is never deducted', async () => {
    const error = await refusal(
      { category: 'expense_representation', representation_participants: 2, notes: NOTES },
      [{ currency: 'EUR', amount: -100, amount_sek: -1120, exchange_rate: 11.2 }],
    )

    expect(error.details).toMatchObject({ reason: 'currency' })
    const text = JSON.stringify(error)
    expect(text).toContain('exempt')
    expect(text).not.toContain('vat_amount')
  })

  it('needs deltagare and syfte in notes for a head count above 0', async () => {
    const error = await refusal({ category: 'expense_representation', representation_participants: 2 })
    expect(error.code).toBe('VALIDATION_ERROR')
    expect(JSON.stringify(error)).toContain('notes')
  })

  it('refuses a breakdown without a head count', async () => {
    const error = await refusal({
      category: 'expense_representation',
      representation_vat_breakdown: [{ vat_rate: 12, vat_amount: 120 }],
    })
    expect(JSON.stringify(error)).toContain('representation_vat_breakdown')
  })
})

describe('gnubok_categorize_transaction: without representation_participants nothing changes', () => {
  it('stages the representation category at 12 % on the whole amount, with no new params', async () => {
    const { staged, params } = await stage({ category: 'expense_representation', notes: NOTES })

    expect(staged.preview.lines).toEqual([
      { account_number: '2641', debit_amount: 120, credit_amount: 0, description: 'Ingående moms 12%' },
      expect.objectContaining({ account_number: '6072', debit_amount: 1000 }),
      expect.objectContaining({ account_number: '1930', credit_amount: 1120 }),
    ])
    expect(staged.preview).not.toHaveProperty('representation')
    expect(params).not.toHaveProperty('representation_participants')
    expect(params).not.toHaveProperty('representation_vat_breakdown')

    const posted = await approve({ category: 'expense_representation', notes: NOTES })
    expect(posted).toEqual(staged.preview.lines)
  })

  it('books a vat_amount as the underlag\'s moms, uncapped, as before', async () => {
    const { staged } = await stage({ category: 'expense_representation', vat_amount: 100, notes: NOTES })

    expect(staged.preview.lines[0]).toMatchObject({ account_number: '2641', debit_amount: 100, description: 'Ingående moms (enligt underlag)' })
  })
})
