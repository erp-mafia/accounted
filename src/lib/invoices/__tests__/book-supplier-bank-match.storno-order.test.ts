/**
 * A supplier match that replaces the bank row's own categorization reverses
 * it (storno) and then posts the payment. A storno cannot be taken back, so:
 *
 *   - whatever the engine or the database would refuse the payment for, and
 *     that can be read beforehand, is refused before the storno: an archived
 *     dimension value, a 'required' dimension rule, a booking review rule, a
 *     locked payment day, a malformed line, own lines without the bank leg;
 *   - what is left (a change between the two) answers that the categorization
 *     is reversed and the payment is not booked, with the cause;
 *   - the same match again then books the payment, without a second storno.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import type { CommitActor } from '@/lib/bookkeeping/actor-context'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import type { CreateJournalEntryLineInput, SupplierInvoice, SupplierInvoiceItem } from '@/types'

// Nothing stands unlinked in these tests: unlinked-verifikat.test.ts covers the check itself.
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({
  unlinkedVerifikatRefusal: vi.fn(async () => null),
  unlinkedVerifikat: vi.fn(async () => new Map()),
}))
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  findFiscalPeriod: vi.fn(),
  createJournalEntry: vi.fn(),
  cancelOrphanedEntry: vi.fn(),
  reverseEntry: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/settlement-account', () => ({
  resolveSettlementAccount: vi.fn(async () => '1930'),
}))
vi.mock('@/lib/bookkeeping/account-validation', () => ({
  findUnresolvableAccounts: vi.fn(async () => []),
}))
vi.mock('@/lib/core/documents/supplier-invoice-underlag', () => ({
  anchorSupplierInvoiceDocument: vi.fn(async () => null),
}))
vi.mock('@/lib/invoices/match-log', () => ({
  logMatchEvent: vi.fn(async () => undefined),
}))
vi.mock('@/lib/invoices/clear-settled-invoice-suggestions', () => ({
  clearSettledInvoiceSuggestions: vi.fn(async () => undefined),
}))
vi.mock('@/lib/invoices/paid-events', () => ({
  emitSupplierInvoicePaidIfSettled: vi.fn(async () => undefined),
}))

const { createJournalEntry, findFiscalPeriod, cancelOrphanedEntry, reverseEntry } = await import('@/lib/bookkeeping/engine')
const { resolveSettlementAccount } = await import('@/lib/bookkeeping/settlement-account')
const { bookSupplierBankMatch } = await import('../book-supplier-bank-match')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const TX = '00000000-0000-4000-8000-0000000a0001'
const SI = '00000000-0000-4000-8000-000000000001'
const OWN_JE = '00000000-0000-4000-8000-00000000e0c1'
const OWN_ENTRY = { id: OWN_JE, status: 'posted', source_type: 'bank_transaction', source_id: TX, voucher_series: 'A', voucher_number: 12 }
const CARRY_JE = '00000000-0000-4000-8000-00000000e0c2'
const PERSON: CommitActor = { type: 'user', userId: USER }
const KEY: CommitActor = { type: 'api_key', label: 'key', userId: USER }
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

/** Never booked: under kontantmetoden the payment books the cost, with the item's dimension. */
const INVOICE = {
  id: SI,
  company_id: COMPANY,
  supplier_id: 'sup-1',
  arrival_number: 81,
  supplier_invoice_number: 'F-4001',
  invoice_date: '2026-09-01',
  due_date: '2026-09-30',
  status: 'registered',
  currency: 'SEK',
  exchange_rate: null,
  subtotal: 1200,
  vat_amount: 300,
  total: 1500,
  total_sek: 1500,
  vat_treatment: 'standard_25',
  reverse_charge: false,
  paid_amount: 0,
  remaining_amount: 1500,
  paid_at: null,
  payment_journal_entry_id: null,
  transaction_id: null,
  registration_journal_entry_id: null,
  supplier: { id: 'sup-1', name: 'Kontorsbolaget', supplier_type: 'swedish_business' },
  items: [
    { id: 'item-0', description: 'Skärmar', quantity: 1, unit_price: 1200, line_total: 1200, account_number: '5410', vat_rate: 0.25, vat_amount: 300, dimensions: { '6': 'P1' } },
  ] as unknown as SupplierInvoiceItem[],
} as unknown as SupplierInvoice

const REVIEW_RULE = {
  id: 'rule-1', rule_id: 'rule-1', version: 1, accounts: ['5410'], counterparty_key: null, counterparty_label: null,
  amount_from_sek: null, vat_treatment: null, note: null, revoked_at: null,
}

interface World {
  archivedValue?: boolean
  requiredRule?: boolean
  reviewRule?: boolean
  reviewLimits?: Array<{ user_id: string; max_amount_sek: number | null }>
  lockedThrough?: string
  /** After the storno: the row's categorization is reversed. */
  reversed?: boolean
  /** The invoice's registration is a kontantmetod year-end carry on this date. */
  carriedOn?: string
  /** The invoice status CAS's answer. */
  invoiceCas?: { data: unknown }
}

function world(w: World = {}) {
  // Every read of the settings row asks for its own columns of it.
  const settings: TableMockResolver = () => ({
    data: {
      accounting_method: 'cash',
      defer_invoice_booking: false,
      dimensions_enabled: true,
      bookkeeping_locked_through: w.lockedThrough ?? null,
    },
  })
  return createTableMockSupabase({
    company_settings: settings,
    transaction_voucher_links: { data: [] },
    kontantmetod_cutoff_entries: { data: w.carriedOn ? [{ kind: 'payable_invoice', invoice_id: null, supplier_invoice_id: SI }] : [] },
    journal_entries: (calls) =>
      calls.some((c) => c.method === 'eq' && c.args[1] === CARRY_JE)
        ? { data: { entry_date: w.carriedOn, status: 'posted' } }
        : { data: [w.reversed ? { ...OWN_ENTRY, status: 'reversed' } : OWN_ENTRY] },
    fiscal_periods: { data: [{ id: 'fp-1', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }] },
    dimensions: { data: [{ id: 'dim-6', sie_dim_no: 6, name: 'Projekt', is_active: true }] },
    dimension_values: { data: [{ dimension_id: 'dim-6', code: 'P1', is_active: !w.archivedValue }] },
    account_dimension_rules: {
      data: w.requiredRule
        ? [{ account_number: '5410', rule_type: 'required', dimensions: { sie_dim_no: 1, name: 'Kostnadsställe' }, dimension_values: null }]
        : [],
    },
    booking_review_rules: { data: w.reviewRule ? [REVIEW_RULE] : [] },
    company_attest_limits: { data: w.reviewLimits ?? [] },
    transactions: { data: [{ id: TX }] },
    supplier_invoices: [w.invoiceCas ?? { data: [{ id: SI }] }, { data: { supplier_id: 'sup-1' } }],
    supplier_invoice_payments: { data: { id: 'pay-1' } },
    document_attachments: { data: null },
    business_events: { data: null },
  })
}

function match(
  supabase: unknown,
  opts: { actor?: CommitActor; customLines?: CreateJournalEntryLineInput[]; booked?: boolean; invoice?: Partial<SupplierInvoice> } = {},
) {
  const booked = opts.booked ?? true
  return runWithActor(opts.actor ?? PERSON, () =>
    bookSupplierBankMatch(supabase as never, {
      transaction: {
        id: TX,
        date: '2026-09-28',
        amount: -1500,
        currency: 'SEK',
        amount_sek: null,
        cash_account_id: null,
        document_id: null,
        description: 'Bank', original_description: null, reference: null, end_to_end_id: null,
        potential_supplier_invoice_id: SI,
        is_business: booked ? true : null,
        journal_entry_id: booked ? OWN_JE : null,
        reconciliation_method: null,
      },
      invoice: { ...INVOICE, ...opts.invoice },
      userId: USER,
      companyId: COMPANY,
      log,
      customLines: opts.customLines ?? null,
      match: { action: 'matched', method: 'manual_confirm', confidence: 1 },
      linkBasis: { basis: 'user_confirmed' },
      stornoExisting: true,
    }),
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  vi.stubEnv('POSTING_EVENTS', '')
  eventBus.clear()
  vi.mocked(findFiscalPeriod).mockResolvedValue('fp-1')
  vi.mocked(createJournalEntry).mockResolvedValue({ id: 'je-payment' } as never)
  vi.mocked(cancelOrphanedEntry).mockResolvedValue({ error: null })
  vi.mocked(reverseEntry).mockResolvedValue({ id: 'je-storno' } as never)
})

describe('a payment that cannot post is refused before the categorization is reversed', () => {
  const OWN_LINES: CreateJournalEntryLineInput[] = [
    { account_number: '5410', debit_amount: 1500, credit_amount: 0 },
    { account_number: '1930', debit_amount: 0, credit_amount: 1500 },
  ]

  it.each<[string, World, Parameters<typeof match>[1], string]>([
    ["an archived dimension value on the invoice's row", { archivedValue: true }, {}, 'DIMENSION_VALIDATION_FAILED'],
    ["a 'required' dimension the invoice does not carry", { requiredRule: true }, {}, 'MANDATORY_DIMENSION_MISSING'],
    ['a booking review rule, and the caller is a key', { reviewRule: true }, { actor: KEY }, 'BOOKING_REVIEW_REQUIRED'],
    ["a booking review rule above the person's limit", { reviewRule: true, reviewLimits: [{ user_id: USER, max_amount_sek: 1000 }] }, {}, 'BOOKING_REVIEW_LIMIT'],
    ['a payment day behind the company lock date', { lockedThrough: '2026-09-30' }, {}, 'PERIOD_LOCKED'],
    ['an invoice that takes no payment', {}, { invoice: { status: 'disputed' } }, 'MATCH_SI_NOT_OPEN'],
    [
      'an invoice carried as unpaid over a year end after the payment',
      { carriedOn: '2026-12-31' },
      { invoice: { registration_journal_entry_id: CARRY_JE } },
      'KONTANTMETOD_CARRIED_PAYMENT_BEFORE_CUTOFF',
    ],
    [
      'own lines that do not credit the bank account',
      {},
      { customLines: [OWN_LINES[0]!, { account_number: '2893', debit_amount: 0, credit_amount: 1500 }] },
      'BANK_BOOKING_SETTLEMENT_CHANGED',
    ],
    [
      'an own line with both sides',
      {},
      { customLines: [...OWN_LINES, { account_number: '6570', debit_amount: 10, credit_amount: 10 }] },
      'JOURNAL_LINE_BOTH_SIDES_NONZERO',
    ],
  ])('%s', async (_name, state, opts, code) => {
    const { supabase, payloads } = world(state)
    const result = await match(supabase, opts)

    expect(result).toMatchObject({ ok: false, code })
    expect(reverseEntry).not.toHaveBeenCalled()
    expect(createJournalEntry).not.toHaveBeenCalled()
    expect(payloads('transactions', 'update')).toEqual([])
  })

  it.each<[string, World, Parameters<typeof match>[1]]>([
    ['an active dimension value', {}, {}],
    ['a booking review rule the person may approve', { reviewRule: true, reviewLimits: [{ user_id: USER, max_amount_sek: 1500 }] }, {}],
    ['own lines on the bank account', {}, { customLines: OWN_LINES }],
    ['a payment after the year-end carry', { carriedOn: '2025-12-31' }, { invoice: { registration_journal_entry_id: CARRY_JE } }],
  ])('books with %s: the storno, then the payment', async (_name, state, opts) => {
    const result = await match(world(state).supabase, opts)

    expect(result).toMatchObject({ ok: true, journalEntryId: 'je-payment' })
    expect(reverseEntry).toHaveBeenCalledTimes(1)
    expect(createJournalEntry).toHaveBeenCalledTimes(1)
    // The bank account in the row's own currency, as the commit looks it up.
    expect(resolveSettlementAccount).toHaveBeenCalledWith(expect.anything(), COMPANY, null, expect.anything(), 'SEK')
    expect(vi.mocked(reverseEntry).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(createJournalEntry).mock.invocationCallOrder[0]!)
  })
})

it.each(['booking_review_rules', 'account_dimension_rules'])('reverses nothing when %s cannot be read', async (table) => {
  const mock = world()
  mock.setTable(table, { error: { message: 'timeout', code: '57014' } })
  expect(await match(mock.supabase)).toMatchObject({ ok: false, code: 'MATCH_SI_JE_FAILED' })
  expect(reverseEntry).not.toHaveBeenCalled()
})

it('refuses a bank account in another currency by its own code, with nothing reversed', async () => {
  vi.mocked(resolveSettlementAccount).mockRejectedValueOnce(Object.assign(new Error('another currency'), { code: 'BANK_BOOKING_CURRENCY_MISMATCH' }))
  expect(await match(world().supabase)).toMatchObject({ ok: false, code: 'BANK_BOOKING_CURRENCY_MISMATCH' })
  expect(reverseEntry).not.toHaveBeenCalled()
})

describe('a payment refused after the storno', () => {
  const LOCKED = new BookkeepingDatabaseError('commit_entry', 'Cannot write to locked/closed fiscal period', 'P0001')

  it('says the categorization is reversed and the payment is not booked, and why', async () => {
    vi.mocked(createJournalEntry).mockRejectedValueOnce(LOCKED)
    const result = await match(world().supabase)

    expect(reverseEntry).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      ok: false,
      code: 'MATCH_SI_PAYMENT_FAILED_AFTER_STORNO',
      details: { reversed_journal_entry_id: OWN_JE, reversed_voucher: 'A12', cause: { code: 'PERIOD_LOCKED' } },
    })
    // The routes answer a refusal without `error` from its code.
    expect(result).not.toHaveProperty('error')
  })

  it('reaches the person in both languages, never as "nothing was saved"', async () => {
    vi.mocked(createJournalEntry).mockRejectedValueOnce(new Error('socket hang up'))
    const result = await match(world().supabase)
    if (result.ok) throw new Error('expected a refusal')
    const response = errorResponseFromCode(result.code, log, { details: result.details })
    const body = (await response.json()) as { error: { message: string; message_en: string } }

    // 5xx: the v1 wrapper keeps no answer for the key, so the same request runs again.
    expect(response.status).toBe(500)
    expect(body.error.message).toContain('Verifikat A12 är återfört (storno), men betalningen bokfördes inte.')
    expect(body.error.message).not.toContain('inga ändringar har sparats')
    expect(body.error.message_en).toContain('Verifikat A12 is reversed (storno), but the payment was not booked.')
    expect(getErrorMessage(body, { locale: 'sv' })).toBe(body.error.message)
    expect(getErrorMessage(body, { locale: 'en' })).toBe(body.error.message_en)
  })

  it('says the same when the payment posted and was cancelled: the invoice was paid by another request', async () => {
    const result = await match(world({ invoiceCas: { data: [] } }).supabase)

    expect(cancelOrphanedEntry).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      ok: false,
      code: 'MATCH_SI_PAYMENT_FAILED_AFTER_STORNO',
      details: { reversed_voucher: 'A12', cause: { code: 'MATCH_SI_NOT_OPEN' } },
    })
  })

  it('answers a conflict that is never resent as it is when another booking took the row', async () => {
    vi.mocked(createJournalEntry).mockRejectedValueOnce(new BookkeepingDatabaseError('commit_entry', 'BANK_ROW_ALREADY_BOOKED', 'PT409'))
    const result = await match(world().supabase)
    if (result.ok) throw new Error('expected a refusal')
    expect(result).toMatchObject({ code: 'MATCH_SI_ROW_TAKEN_AFTER_STORNO', details: { cause: { code: 'BANK_ROW_ALREADY_BOOKED' } } })
    const response = errorResponseFromCode(result.code, log, { details: result.details })
    expect(response.status).toBe(409)
    expect(((await response.json()) as { error: { message: string } }).error.message).toBe(
      'Verifikat A12 är återfört (storno), men betalningen bokfördes inte. Transaktionen bokfördes samtidigt på annat håll. Ladda om sidan och se vad den är bokförd på.',
    )
  })

  it('names a payment verifikat that could not be cancelled', async () => {
    vi.mocked(cancelOrphanedEntry).mockResolvedValue({ error: { message: 'busy' } })
    const result = await match(world({ invoiceCas: { data: [] } }).supabase)
    if (result.ok) throw new Error('expected a refusal')
    expect(result.details).toMatchObject({ standing_payment_journal_entry_id: 'je-payment', cause: { code: 'MATCH_SI_NOT_OPEN' } })
    const body = (await errorResponseFromCode(result.code, log, { details: result.details }).json()) as { error: { message: string } }
    expect(body.error.message).toContain('återför det (storno) innan du matchar igen')
    expect(body.error.message).not.toContain('nu obokförd')
  })

  it('does not call the row unbooked when it could not be released from the invoice', async () => {
    const mock = world({ invoiceCas: { data: [] } })
    // The claim lands, the release after the lost invoice does not.
    mock.setTable('transactions', [{ data: [{ id: TX }] }, { error: { message: 'timeout' } }])
    const result = await match(mock.supabase)
    if (result.ok) throw new Error('expected a refusal')
    expect(result.details).toMatchObject({ row_released: false })
    const body = (await errorResponseFromCode(result.code, log, { details: result.details }).json()) as { error: { message: string } }
    expect(body.error.message).toContain('Transaktionen är fortfarande kopplad till fakturan.')
    expect(body.error.message).not.toContain('nu obokförd')
  })

  it('names a registration booked first, which stands', async () => {
    const body = (await errorResponseFromCode('MATCH_SI_PAYMENT_FAILED_AFTER_STORNO', log, {
      details: { reversed_voucher: 'A12', registration_journal_entry_id: 'je-registration', cause: { code: 'MATCH_SI_JE_FAILED' } },
    }).json()) as { error: { message: string } }
    expect(body.error.message).toContain('Fakturan bokfördes innan dess och den verifikationen står kvar.')
  })

  it('the same match again books the payment without a second storno', async () => {
    vi.mocked(createJournalEntry).mockRejectedValueOnce(LOCKED)
    await match(world().supabase)

    // The storno released the row: its pointer is empty, its verifikat reversed.
    const again = await match(world({ reversed: true }).supabase, { booked: false })
    expect(again).toMatchObject({ ok: true, journalEntryId: 'je-payment' })
    expect(reverseEntry).toHaveBeenCalledTimes(1)
    expect(createJournalEntry).toHaveBeenCalledTimes(2)
  })
})
