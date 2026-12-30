import { vi } from 'vitest'
import { addMonthsIso, todayIsoStockholm } from '@/lib/dates/iso'
import { nextBankDayIso } from '@/lib/payments/bank-days'
import type { PaymentInitiationProvider } from '@/lib/payments/initiation/provider'
import { PAGE_SIZE } from '@/lib/supabase/fetch-all'
import { makeTransaction, type createTableMockSupabase, type TableMockResolver, type TableMockResult } from '@/tests/helpers'
import type { Transaction } from '@/types'
import type { PaymentOrderBatchRow, PaymentOrderRow } from '../types'

export const COMPANY = 'company-1'
export const USER = 'user-1'
/** A banking day half a year ahead: never passed, and never further ahead than the bank takes (bank-days.ts). */
export const EXECUTION_DAY = nextBankDayIso(addMonthsIso(todayIsoStockholm(), 6))
export const SIGNER = { personalNumber: '19900101-1239', ipAddress: '203.0.113.10', userAgent: 'UA' }

export function order(id: string, overrides: Partial<PaymentOrderRow> = {}): PaymentOrderRow {
  return {
    id,
    company_id: COMPANY,
    user_id: USER,
    purpose: 'supplier_invoice',
    supplier_invoice_id: `inv-${id}`,
    salary_run_id: null,
    employee_id: null,
    batch_id: null,
    status: 'approved',
    amount: 737.5,
    currency: 'SEK',
    requested_execution_date: EXECUTION_DAY,
    cash_account_id: 'acct-1',
    debtor_snapshot: { iban: 'SE3550000000054910000003', bban: null, bic: 'ESSESESS', name: 'Konto', currency: 'SEK', bank_name: null },
    payee_type: 'bankgiro',
    payee_bankgiro: '50501055',
    payee_plusgiro: null,
    payee_clearing: null,
    payee_account: null,
    payee_iban: null,
    payee_bic: null,
    payee_name: 'Derome Bygg AB',
    payee_source: 'supplier',
    payee_check: 'known',
    reference_type: 'ocr',
    reference: '4400112233',
    end_to_end_id: `ACC${id.padEnd(32, '0')}`,
    idempotency_key: `k-${id}`,
    provider: null,
    provider_payment_id: null,
    provider_payment_product: null,
    provider_status: null,
    provider_status_at: null,
    provider_error_code: null,
    provider_error_message: null,
    create_started_at: null,
    outcome_unknown_at: null,
    approved_by: USER,
    approved_at: '2026-09-30T08:00:00Z',
    submitted_by: null,
    submitted_at: null,
    signed_at: null,
    executed_at: null,
    cancelled_by: null,
    cancelled_at: null,
    matched_transaction_id: null,
    supplier_invoice_payment_id: null,
    matched_at: null,
    created_at: '2026-09-30T07:00:00Z',
    updated_at: '2026-09-30T07:00:00Z',
    ...overrides,
  }
}

/** An order as the claim returns it: submitted in batch-1. */
export const claimedOrder = (id: string, overrides: Partial<PaymentOrderRow> = {}) =>
  order(id, { status: 'submitted', batch_id: 'batch-1', provider: 'open_payments', submitted_at: '2026-09-30T08:00:00Z', ...overrides })

/** An order whose payment the bank holds, waiting in batch-1. */
export const waitingOrder = (id: string, n: number, overrides: Partial<PaymentOrderRow> = {}) =>
  claimedOrder(id, { provider_payment_id: `pay-${n}`, provider_payment_product: 'swedish-giro', provider_status: 'RCVD', ...overrides })

export function batch(overrides: Partial<PaymentOrderBatchRow> = {}): PaymentOrderBatchRow {
  return {
    id: 'batch-1',
    company_id: COMPANY,
    user_id: USER,
    provider: 'open_payments',
    signing_target: 'basket',
    provider_batch_id: null,
    status: 'created',
    provider_status: null,
    provider_status_at: null,
    provider_authorisation_id: null,
    signing_method: null,
    signer_user_id: null,
    signing_started_at: null,
    signed_at: null,
    order_count: 2,
    total_amount: 1475,
    currency: 'SEK',
    created_at: '2026-09-30T08:00:00Z',
    updated_at: '2026-09-30T08:00:00Z',
    ...overrides,
  }
}

/** The invoice row unpayableOrders reads for an order. */
export function invoiceFor(orderId: string, overrides: Record<string, unknown> = {}) {
  return { id: `inv-${orderId}`, company_id: COMPANY, status: 'approved', is_credit_note: false, remaining_amount: 737.5, ...overrides }
}

export const CAPABLE = { decoupled: true, redirect: true, basket: { supported: true, maxPayments: 100 }, crossBorder: true }

export function fakeProvider(overrides: Partial<PaymentInitiationProvider> = {}): PaymentInitiationProvider {
  let n = 0
  return {
    id: 'open_payments',
    isAvailableFor: () => true,
    getBankCapabilities: vi.fn().mockResolvedValue(CAPABLE),
    getCompanyVerification: vi.fn().mockResolvedValue({ status: 'valid', validUntil: '2027-03-29' }),
    startCompanyVerification: vi.fn(),
    createPayment: vi.fn().mockImplementation(async () => {
      n += 1
      return { providerPaymentId: `pay-${n}`, product: 'swedish-giro', providerStatus: 'RCVD', status: 'submitted', messages: [] }
    }),
    createSigningBasket: vi.fn().mockResolvedValue({ providerBasketId: 'basket-at-bank' }),
    startSigning: vi.fn().mockResolvedValue({
      providerAuthorisationId: 'auth-1',
      method: 'qr',
      state: 'pending',
      challenge: { approach: 'decoupled', autostartToken: null, qrData: 'bankid.qr.1', qrImage: null, redirectUrl: null },
      failureCode: null,
    }),
    pollSigning: vi.fn(),
    getPaymentState: vi.fn().mockResolvedValue({ providerStatus: 'RCVD', status: 'submitted', messages: [] }),
    cancelPayment: vi.fn().mockResolvedValue({ outcome: 'cancelled', providerStatus: 'CANC' }),
    createFxQuote: vi.fn().mockResolvedValue({
      fxQuoteId: 'Q-1',
      fxRate: 11.0748,
      fee: 1.5,
      totalAmount: 1441.23,
      sourceCurrency: 'SEK',
      targetCurrency: 'EUR',
    }),
    ...overrides,
  }
}

/**
 * A createTableMockSupabase answer backed by rows the test holds: every chain
 * reads (or, with update, writes) the rows its eq/is/in/gt/lt/not-is filters match,
 * so a test asserts where the rows end rather than the order of the calls. One
 * answer holds the rows of its range, and never more than PostgREST's 1000.
 * Updates compare and set: the filters run on the rows as they were, and an
 * undefined key is left out, as the client leaves it out of the request.
 */
export function rowsTable<T extends object>(rows: T[]): TableMockResolver {
  // 'detail->>reason' reads inside a json column, as PostgREST does.
  const field = (row: T, key: unknown) => {
    const [column, inside] = String(key).split('->>') as [string, string?]
    const value = (row as Record<string, unknown>)[column]
    return inside === undefined ? value : (value as Record<string, unknown> | null | undefined)?.[inside]
  }
  return (chain) => {
    const matches = rows.filter((row) =>
      chain.every(({ method, args: [key, value, more] }) => {
        if (method === 'eq' || method === 'is') return field(row, key) === value
        if (method === 'in') return (value as unknown[]).includes(field(row, key))
        if (method === 'gt') return String(field(row, key)) > String(value)
        if (method === 'lt') return String(field(row, key)) < String(value)
        if (method === 'not' && value === 'is') return field(row, key) !== more
        return true
      }),
    )
    const update = chain.find((c) => c.method === 'update')
    const patch = update && Object.fromEntries(Object.entries(update.args[0] as object).filter(([, v]) => v !== undefined))
    if (patch) for (const row of matches) Object.assign(row, patch)
    // Copies, as a database answers: what the code holds goes stale, the held rows do not. A plain list of columns answers with those alone.
    const list = String(chain.findLast((c) => c.method === 'select')?.args[0] ?? '*')
    const columns = /^[a-z_, ]+$/.test(list) ? list.split(',').map((column) => column.trim()) : null
    const [first, last] = (chain.find((c) => c.method === 'range')?.args ?? [0, PAGE_SIZE - 1]) as [number, number]
    const answer = matches.slice(first, last + 1).map((row) => (columns ? Object.fromEntries(columns.map((column) => [column, field(row, column)])) : { ...row }))
    return { data: chain.some((c) => c.method === 'maybeSingle') ? (answer[0] ?? null) : answer }
  }
}

type MockDb = ReturnType<typeof createTableMockSupabase>

/** The payment-order tables only the service role writes (the payment_orders migration): a person's session reads them. */
const SERVICE_WRITTEN = ['payment_orders', 'payment_order_batches', 'payment_order_events'] as const
const WRITE_METHODS = new Set(['insert', 'update', 'upsert', 'delete'])

/**
 * A person's session as production grants it, for a createTableMockSupabase
 * map: each service-written table answers its reads in order (the last one
 * repeats), and any write there is refused with 42501 wherever it falls, as
 * PostgREST refuses it.
 */
export function asSession(
  answers: Record<string, TableMockResult | TableMockResult[] | TableMockResolver>,
): Record<string, TableMockResult | TableMockResult[] | TableMockResolver> {
  const session = { ...answers }
  for (const table of SERVICE_WRITTEN) {
    const given = answers[table]
    if (typeof given === 'function') throw new Error(`asSession answers ${table} itself: pass rows, not a resolver`)
    const reads: TableMockResult[] = given === undefined ? [] : Array.isArray(given) ? [...given] : [given]
    session[table] = (chain) => {
      if (chain.some((c) => WRITE_METHODS.has(c.method))) {
        return { data: null, error: { code: '42501', message: `permission denied for table ${table}` } }
      }
      return (reads.length > 1 ? reads.shift() : reads[0]) ?? { data: null }
    }
  }
  return session
}

/** An event of a signing or of an order in it; of o1 in batch-1 unless it says otherwise. */
export interface HistoryEvent {
  event_type: string
  company_id?: string
  payment_order_id?: string | null
  batch_id?: string | null
  provider_status?: string | null
  detail?: Record<string, unknown>
  occurred_at?: string
}

/**
 * payment_order_events as the database keeps it: the given events in the order
 * they happened (an hour apart, the last one an hour ago, unless they say
 * when), then what the code writes, each at its own time. Read in the order
 * the query asks for. `rows` is the history itself, to read or to add to.
 */
export function eventsTable(before: readonly HistoryEvent[] = []): { rows: object[]; answer: TableMockResolver } {
  const at = (event: HistoryEvent, ms: number) => ({ company_id: COMPANY, payment_order_id: 'o1', batch_id: 'batch-1', detail: {}, occurred_at: new Date(ms).toISOString(), ...event })
  const rows: object[] = before.map((event, i) => at(event, Date.now() - (before.length - i) * 60 * 60_000))
  return {
    rows,
    answer: (chain) => {
      const written = chain.find(({ method }) => method === 'insert')
      if (written) {
        rows.push(...(written.args[0] as HistoryEvent[]).map((event) => at({ payment_order_id: null, batch_id: null, ...event }, Date.now())))
        return { data: null }
      }
      const newestFirst = chain.some(({ method, args }) => method === 'order' && args[0] === 'occurred_at' && (args[1] as { ascending?: boolean } | undefined)?.ascending === false)
      return rowsTable(newestFirst ? [...rows].reverse() : rows)(chain)
    },
  }
}

/**
 * A signing and its orders held as rows: the batch and order tables answer
 * from them (rowsTable), and release_payment_order moves an order by its
 * rules: one still in that signing with that payment goes back to approved,
 * out of the signing and without a payment id, and `history` gets the events
 * the database writes; anything else has moved. So has one the bank holds
 * unsigned, unless it is submitted in a signing that stopped and nobody signed.
 */
export function holdSigning(db: MockDb, signing: PaymentOrderBatchRow, orders: PaymentOrderRow[], history: object[] = []): void {
  db.setTable('payment_order_batches', rowsTable([signing]))
  db.setTable('payment_orders', rowsTable(orders))
  db.setTable('rpc:release_payment_order', () => {
    const [args] = db.findCalls('rpc:release_payment_order', 'rpc').at(-1) as [{ p_order_id: string; p_batch_id: string | null; p_provider_payment_id: string | null; p_provider_status: string | null; p_reason: string }]
    const row = orders.find((o) => o.id === args.p_order_id)
    const unsigned = args.p_provider_payment_id !== null && ['RCVD', 'PDNG'].includes(args.p_provider_status ?? '')
    if (
      !row || row.batch_id !== args.p_batch_id || !['submitted', 'awaiting_signature'].includes(row.status) || row.provider_payment_id !== args.p_provider_payment_id ||
      (unsigned && (row.status !== 'submitted' || row.signed_at || signing.status !== 'failed' || signing.signed_at))
    ) {
      return { data: { ok: false, code: 'moved' } }
    }
    Object.assign(row, { status: 'approved', batch_id: null, provider_payment_id: null, provider_payment_product: null })
    const event = { company_id: row.company_id, payment_order_id: row.id, batch_id: args.p_batch_id, detail: { reason: args.p_reason }, occurred_at: new Date().toISOString() }
    if (args.p_provider_payment_id) history.push({ ...event, event_type: unsigned ? 'left_unsigned' : 'provider_cancelled' })
    history.push({ ...event, event_type: 'released' })
    return { data: { ok: true, status: 'approved' } }
  })
}

/**
 * An executed bank payment as one bank reports it.
 * Swedbank reports the debit WITHOUT the order's end-to-end id and writes the
 * payee's bankgiro zero-padded into the description, with the channel phrase
 * as the reference. All ids are placeholders.
 */
export const ARCIM = {
  companyId: 'a7c1a000-0000-4000-8000-000000000a7c',
  userId: 'a7c1a000-0000-4000-8000-00000000a5e7',
  cashAccountId: 'e0d50000-0000-4000-8000-000000000001',
  orderId: '40e40000-0000-4000-8000-000000000002',
  transactionId: '0d1d0000-0000-4000-8000-000000000005',
  invoiceId: '80970000-0000-4000-8000-000000000003',
  endToEndId: 'ACC00000000000000000000000000000001',
} as const

/** Payment order 40e40000 as the status sync left it: executed (ACSC), not yet matched. */
export function arcimOrder(overrides: Partial<PaymentOrderRow> = {}): PaymentOrderRow {
  return order(ARCIM.orderId, {
    company_id: ARCIM.companyId,
    user_id: ARCIM.userId,
    supplier_invoice_id: ARCIM.invoiceId,
    status: 'executed',
    provider: 'open_payments',
    provider_payment_id: 'pay-arcim-1',
    provider_payment_product: 'swedish-giro',
    provider_status: 'ACSC',
    provider_status_at: '2026-10-13T00:45:00Z',
    amount: 10,
    currency: 'SEK',
    requested_execution_date: '2026-10-13',
    cash_account_id: ARCIM.cashAccountId,
    end_to_end_id: ARCIM.endToEndId,
    payee_type: 'bankgiro',
    payee_bankgiro: '55778815',
    payee_plusgiro: null,
    payee_iban: null,
    payee_name: 'Exempel Systems AB',
    reference_type: 'message',
    reference: '001',
    approved_by: ARCIM.userId,
    approved_at: '2026-10-12T14:58:00Z',
    submitted_by: ARCIM.userId,
    submitted_at: '2026-10-12T15:00:00Z',
    signed_at: '2026-10-12T15:05:00Z',
    executed_at: '2026-10-13T00:45:00Z',
    matched_transaction_id: null,
    supplier_invoice_payment_id: null,
    matched_at: null,
    created_at: '2026-10-12T14:55:00Z',
    updated_at: '2026-10-13T00:45:00Z',
    ...overrides,
  })
}

/** Transaction row 0d1d0000: the Swedbank debit of that order, as ingest stored it (suggestion only). */
export function arcimDebit(overrides: Partial<Transaction> = {}): Transaction {
  return makeTransaction({
    id: ARCIM.transactionId,
    company_id: ARCIM.companyId,
    user_id: ARCIM.userId,
    date: '2026-10-13',
    value_date: '2026-10-13',
    amount: -10,
    currency: 'SEK',
    description: 'EXEMPEL SYSTEMS BG 0000055778815',
    original_description: 'EXEMPEL SYSTEMS BG 0000055778815',
    reference: 'Bg-bet. via internet',
    counterparty_iban: null,
    counterparty_account: null,
    end_to_end_id: null,
    cash_account_id: ARCIM.cashAccountId,
    import_source: 'open_payments',
    potential_supplier_invoice_id: ARCIM.invoiceId,
    supplier_invoice_id: null,
    journal_entry_id: null,
    merchant_name: null,
    ...overrides,
  })
}

/** Supplier invoice 80970000 as the booking reads it: open, booked to 2440 at receipt, 10,00 SEK remaining. */
export function arcimInvoice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ARCIM.invoiceId,
    company_id: ARCIM.companyId,
    user_id: ARCIM.userId,
    supplier_id: 'sup-exempel',
    supplier_invoice_number: 'MS-001',
    arrival_number: 1,
    status: 'approved',
    currency: 'SEK',
    exchange_rate: null,
    subtotal: 8,
    vat_amount: 2,
    total: 10,
    paid_amount: 0,
    remaining_amount: 10,
    registration_journal_entry_id: 'je-registration',
    reverse_charge: false,
    vat_treatment: 'standard_25',
    default_dimensions: {},
    is_credit_note: false,
    document_id: null,
    supplier: { id: 'sup-exempel', name: 'Exempel Systems AB', supplier_type: 'swedish_business', bankgiro: '5577-8815' },
    items: [
      {
        id: 'item-1', description: 'Konsulttjänst', quantity: 1, unit: 'st', unit_price: 8,
        line_total: 8, account_number: '6540', vat_code: null, vat_rate: 0.25, vat_amount: 2,
        reverse_charge_rate: null,
      },
    ],
    ...overrides,
  }
}

/**
 * The shape of the case that made orders without an invoice settle by their
 * debit (2026-10): a skattekonto payment BankID-signed in a signing the bank
 * finalised, while its status API keeps answering RCVD, so the order stays
 * awaiting_signature next to a 'signed' batch. The debit arrives through
 * Enable Banking, already booked to the skattekonto, with Skatteverket's
 * bankgiro hyphenated in the text and no end-to-end id. Ids and the amount
 * are placeholders.
 */
export const RCVD_TAX = {
  companyId: 'c0ffee00-0000-4000-8000-0000000000c1',
  userId: 'c0ffee00-0000-4000-8000-0000000000a1',
  cashAccountId: 'c0ffee00-0000-4000-8000-0000000000ca',
  orderId: 'c0ffee00-0000-4000-8000-000000000001',
  batchId: 'c0ffee00-0000-4000-8000-0000000000b1',
  transactionId: 'c0ffee00-0000-4000-8000-0000000000d1',
} as const

/** The skattekonto order: signed in RCVD_TAX.batchId, the bank still at RCVD. */
export function rcvdTaxOrder(overrides: Partial<PaymentOrderRow> = {}): PaymentOrderRow {
  return order(RCVD_TAX.orderId, {
    company_id: RCVD_TAX.companyId,
    user_id: RCVD_TAX.userId,
    purpose: 'skattekonto',
    supplier_invoice_id: null,
    batch_id: RCVD_TAX.batchId,
    status: 'awaiting_signature',
    amount: 12345,
    requested_execution_date: '2026-10-27',
    cash_account_id: RCVD_TAX.cashAccountId,
    payee_type: 'bankgiro',
    payee_bankgiro: '50501055',
    payee_name: 'Skatteverket',
    payee_source: 'skatteverket',
    reference_type: 'ocr',
    reference: '1655446688087',
    provider: 'open_payments',
    provider_payment_id: 'pay-tax-1',
    provider_payment_product: 'swedish-giro',
    provider_status: 'RCVD',
    submitted_by: RCVD_TAX.userId,
    submitted_at: '2026-10-26T17:05:00Z',
    signed_at: null,
    executed_at: null,
    ...overrides,
  })
}

/** The signing the order is in: BankID finalised. */
export function rcvdTaxBatch(overrides: Partial<PaymentOrderBatchRow> = {}): PaymentOrderBatchRow {
  return batch({
    id: RCVD_TAX.batchId,
    company_id: RCVD_TAX.companyId,
    user_id: RCVD_TAX.userId,
    status: 'signed',
    provider_authorisation_id: 'auth-tax-1',
    signing_started_at: '2026-10-26T17:06:00Z',
    signed_at: '2026-10-26T17:09:00Z',
    order_count: 1,
    total_amount: 12345,
    ...overrides,
  })
}

/** Its debit, as Enable Banking delivered it and the bank rule booked it. */
export function rcvdTaxDebit(overrides: Partial<Transaction> = {}): Transaction {
  return makeTransaction({
    id: RCVD_TAX.transactionId,
    company_id: RCVD_TAX.companyId,
    user_id: RCVD_TAX.userId,
    date: '2026-10-27',
    value_date: null,
    amount: -12345,
    currency: 'SEK',
    description: '5050-1055 Betalning',
    original_description: '5050-1055 Betalning',
    reference: null,
    counterparty_iban: null,
    counterparty_account: null,
    end_to_end_id: null,
    cash_account_id: RCVD_TAX.cashAccountId,
    import_source: 'enable_banking',
    potential_supplier_invoice_id: null,
    supplier_invoice_id: null,
    journal_entry_id: 'je-skattekonto',
    is_ignored: false,
    merchant_name: null,
    ...overrides,
  })
}

/** One employee's net pay on a salary run, paid to the account on the employee card. */
export function salaryOrder(id: string, overrides: Partial<PaymentOrderRow> = {}): PaymentOrderRow {
  return order(id, {
    company_id: RCVD_TAX.companyId,
    user_id: RCVD_TAX.userId,
    purpose: 'salary',
    supplier_invoice_id: null,
    salary_run_id: 'run-1',
    employee_id: `emp-${id}`,
    batch_id: 'batch-salary',
    status: 'accepted',
    amount: 23456.5,
    requested_execution_date: '2026-10-28',
    cash_account_id: RCVD_TAX.cashAccountId,
    payee_type: 'bank_account',
    payee_bankgiro: null,
    payee_clearing: '8327',
    payee_account: '9012345',
    payee_name: 'Anna Exempel',
    payee_source: 'employee',
    reference_type: 'message',
    reference: 'Lön 2026-10',
    provider: 'open_payments',
    provider_payment_id: `pay-${id}`,
    provider_status: 'ACSP',
    signed_at: '2026-10-27T09:00:00Z',
    ...overrides,
  })
}

/** A salary payment's debit: the run's message in the text, nothing about the employee. */
export function salaryDebit(id: string, overrides: Partial<Transaction> = {}): Transaction {
  return makeTransaction({
    id,
    company_id: RCVD_TAX.companyId,
    user_id: RCVD_TAX.userId,
    date: '2026-10-28',
    value_date: '2026-10-28',
    amount: -23456.5,
    currency: 'SEK',
    description: 'LÖN 2026-10',
    original_description: 'LÖN 2026-10',
    reference: null,
    counterparty_iban: null,
    counterparty_account: null,
    end_to_end_id: null,
    cash_account_id: RCVD_TAX.cashAccountId,
    import_source: 'open_payments',
    supplier_invoice_id: null,
    journal_entry_id: null,
    is_ignored: false,
    ...overrides,
  })
}
