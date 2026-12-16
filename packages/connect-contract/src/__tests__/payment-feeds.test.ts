import { describe, expect, it } from 'vitest'
import {
  CONNECTOR_ERROR_CODES,
  CONNECTOR_HEADERS,
  PAYMENT_FEEDS_BASE_PATH,
  PAYMENT_FEEDS_CONNECTION_HEADER,
  PAYMENT_FEEDS_ERROR_CODES,
  PAYMENT_FEEDS_OPERATIONS,
  PAYMENT_FEEDS_PAYOUTS_PAGE_MAX,
  PAYMENT_FEEDS_SCOPE,
  PAYMENT_FEED_KINDS,
  PAYMENT_FEED_PAYOUT_LINE_KINDS,
  PAYMENT_FEED_TRANSACTION_KINDS,
  paymentFeedConnectRequestSchema,
  paymentFeedConnectionSchema,
  paymentFeedPayoutSchema,
  paymentFeedPayoutsRequestSchema,
  paymentFeedPayoutsResponseSchema,
  paymentFeedEndInvoicesRequestSchema,
  paymentFeedInvoicePayeeSchema,
  paymentFeedProviderSchema,
  paymentFeedStatusResponseSchema,
  paymentFeedSupplierInvoiceSchema,
  paymentFeedTransactionSchema,
  paymentFeedTransactionsRequestSchema,
  paymentFeedTransactionsResponseSchema,
  type PaymentFeedPayout,
  type PaymentFeedProvider,
  type PaymentFeedTransaction,
} from '../index'

const provider: PaymentFeedProvider = {
  ref: 'acme-pay',
  displayName: 'Acme Pay',
  legalName: 'Acme Pay AB',
  portalUrl: 'https://portal.acme-pay.example.com',
  supportUrl: null,
  feeds: ['transactions', 'payouts'],
  credentials: [
    { key: 'client_id', labelSv: 'Klient-id', secret: false, multiline: false, required: true },
    { key: 'client_secret', labelSv: 'Hemlighet', secret: true, multiline: false, required: true },
  ],
  setupNoteSv: 'Skapa nyckeln under Inställningar i Acme Pay.',
}

const payment: PaymentFeedTransaction = {
  id: 'txn_1',
  bookingDate: '2026-11-03',
  bookedAt: '2026-11-03T09:14:02+01:00',
  amount: 500,
  currency: 'SEK',
  kind: 'payment',
  description: 'Betalning order 1042',
  counterpartyName: 'Exempelkund AB',
  reference: '1042',
  relatedId: null,
  instructedAmount: null,
  instructedCurrency: null,
  exchangeRate: null,
  balanceAfter: 500,
  rawPageIndex: 0,
}

const fee: PaymentFeedTransaction = {
  ...payment,
  id: 'txn_1:fee',
  amount: -17.25,
  kind: 'fee',
  description: 'Avgift',
  counterpartyName: null,
  relatedId: 'txn_1',
  balanceAfter: 482.75,
}

const payout: PaymentFeedPayout = {
  reference: 'PO-2026-11-05-1',
  payoutDate: '2026-11-05',
  currency: 'SEK',
  amount: 4875,
  lines: [
    { kind: 'sale', amount: 5000 },
    { kind: 'fee', amount: -100 },
    { kind: 'fee_vat', amount: -25 },
  ],
  report: {
    filename: 'PO-2026-11-05-1.csv',
    contentType: 'text/csv',
    body: 'type,amount\nSALE,5000\n',
    sha256: 'a'.repeat(64),
  },
  issues: [],
}

describe('payment feeds', () => {
  it('lives under its own base path, scope and the shared connection header', () => {
    expect(PAYMENT_FEEDS_BASE_PATH).toBe('/api/connect/payment-feeds')
    expect(PAYMENT_FEEDS_SCOPE).toBe('payment_feeds')
    expect(PAYMENT_FEEDS_CONNECTION_HEADER).toBe(CONNECTOR_HEADERS.connection)
  })

  it('marks which operations carry the connection handle', () => {
    const withHandle = Object.entries(PAYMENT_FEEDS_OPERATIONS)
      .filter(([, op]) => op.connection)
      .map(([name]) => name)
      .sort()
    expect(withHandle).toEqual(['booked', 'disconnect', 'endSupplierInvoices', 'payouts', 'status', 'supplierInvoices', 'transactions'])
    for (const op of Object.values(PAYMENT_FEEDS_OPERATIONS)) {
      expect(op.method).toBe('POST')
      expect(op.company).toBe(true)
      expect(op.path.startsWith('/')).toBe(true)
    }
    expect(new Set(Object.values(PAYMENT_FEEDS_OPERATIONS).map((op) => op.path)).size).toBe(
      Object.keys(PAYMENT_FEEDS_OPERATIONS).length,
    )
  })

  it('keeps its error codes unique and apart from the shared list', () => {
    expect(new Set(PAYMENT_FEEDS_ERROR_CODES).size).toBe(PAYMENT_FEEDS_ERROR_CODES.length)
    const shared = new Set<string>(CONNECTOR_ERROR_CODES)
    for (const code of PAYMENT_FEEDS_ERROR_CODES) {
      if (code === 'CONNECTOR_CONNECTION_NOT_OWNED') continue
      expect(shared.has(code), code).toBe(false)
    }
  })

  it('accepts a provider that names its feeds and credential fields', () => {
    expect(paymentFeedProviderSchema.safeParse(provider).success).toBe(true)
    expect(PAYMENT_FEED_KINDS).toEqual(['transactions', 'payouts'])
    expect(paymentFeedProviderSchema.safeParse({ ...provider, feeds: [] }).success).toBe(false)
    expect(paymentFeedProviderSchema.safeParse({ ...provider, credentials: [] }).success).toBe(false)
    expect(paymentFeedProviderSchema.safeParse({ ...provider, ref: 'Acme Pay' }).success).toBe(false)
    expect(
      paymentFeedProviderSchema.safeParse({
        ...provider,
        credentials: [{ key: 'Client-Id', labelSv: 'Klient-id', secret: false, multiline: false, required: true }],
      }).success,
    ).toBe(false)
  })

  it('takes the credentials by field key and an organisation number of ten digits', () => {
    const request = { provider: 'acme-pay', orgNumber: '5560000000', credentials: { client_id: 'abc', client_secret: 'shh' } }
    expect(paymentFeedConnectRequestSchema.safeParse(request).success).toBe(true)
    expect(paymentFeedConnectRequestSchema.safeParse({ ...request, orgNumber: '556000-0000' }).success).toBe(false)
    expect(paymentFeedConnectRequestSchema.safeParse({ ...request, credentials: { 'Client Id': 'abc' } }).success).toBe(false)
    expect(paymentFeedConnectRequestSchema.safeParse({ ...request, credentials: { client_id: '' } }).success).toBe(false)
  })

  it('answers a connection with a handle, the merchant and its balances, never a credential', () => {
    const connection = {
      connectionHandle: 'pf_0123456789abcdef0123456789abcdef',
      provider,
      merchantRef: 'M-1',
      merchantName: 'Exempelbutiken AB',
      accounts: [
        { ref: 'bal_sek', currency: 'SEK', name: null },
        { ref: 'bal_eur', currency: 'EUR', name: 'Euro' },
      ],
      connectedAt: '2026-11-01T10:00:00.000Z',
    }
    const parsed = paymentFeedConnectionSchema.safeParse({ ...connection, credentials: { client_secret: 'shh' } })
    expect(parsed.success).toBe(true)
    expect(parsed.success && 'credentials' in parsed.data).toBe(false)
    expect(paymentFeedConnectionSchema.safeParse({ ...connection, accounts: [{ ref: 'bal', currency: 'sek', name: null }] }).success).toBe(false)
    expect(
      paymentFeedStatusResponseSchema.safeParse({ state: 'reconnect_required', accounts: [], checkedAt: '2026-11-01T10:00:00.000Z' }).success,
    ).toBe(true)
  })

  it('carries a fee as a row of its own that names its payment', () => {
    expect(paymentFeedTransactionSchema.safeParse(payment).success).toBe(true)
    expect(paymentFeedTransactionSchema.safeParse(fee).success).toBe(true)
    expect(fee.relatedId).toBe(payment.id)
    expect(PAYMENT_FEED_TRANSACTION_KINDS).toContain('fee')
    expect(PAYMENT_FEED_TRANSACTION_KINDS).toContain('other')
    expect(paymentFeedTransactionSchema.safeParse({ ...payment, id: '' }).success).toBe(false)
    expect(paymentFeedTransactionSchema.safeParse({ ...payment, description: ' ' }).success).toBe(false)
    expect(paymentFeedTransactionSchema.safeParse({ ...payment, bookingDate: '2026-11-03T09:14:02Z' }).success).toBe(false)
    expect(paymentFeedTransactionSchema.safeParse({ ...payment, kind: 'sale' }).success).toBe(false)
  })

  it('asks for transactions by account and window, and answers with the raw pages beside the rows', () => {
    expect(
      paymentFeedTransactionsRequestSchema.safeParse({ accountRef: 'bal_sek', dateFrom: '2026-11-01', dateTo: '2026-11-30' }).success,
    ).toBe(true)
    expect(paymentFeedTransactionsRequestSchema.safeParse({ dateFrom: '2026-11-01', dateTo: '2026-11-30' }).success).toBe(false)
    const response = {
      accountRef: 'bal_sek',
      transactions: [payment, fee],
      rawPages: ['{"transactions":[]}'],
      skippedPending: 1,
      more: false,
      nextCursor: null,
      fetchedAt: '2026-11-05T06:00:00.000Z',
    }
    expect(paymentFeedTransactionsResponseSchema.safeParse(response).success).toBe(true)
    expect(paymentFeedTransactionsResponseSchema.safeParse({ ...response, rawPages: undefined }).success).toBe(false)
  })

  it('accepts a payout whose lines sum to its amount, with its report verbatim', () => {
    expect(paymentFeedPayoutSchema.safeParse(payout).success).toBe(true)
    const sum = payout.lines.reduce((total, line) => total + line.amount, 0)
    expect(sum).toBe(payout.amount)
    expect(PAYMENT_FEED_PAYOUT_LINE_KINDS).toContain('fee_vat')
    expect(PAYMENT_FEED_PAYOUT_LINE_KINDS).toContain('adjustment')
    expect(paymentFeedPayoutSchema.safeParse({ ...payout, report: null, lines: [] }).success).toBe(true)
    expect(paymentFeedPayoutSchema.safeParse({ ...payout, lines: [{ kind: 'commission', amount: -1 }] }).success).toBe(false)
    expect(paymentFeedPayoutSchema.safeParse({ ...payout, report: { ...payout.report, sha256: 'ABC' } }).success).toBe(false)
  })

  it('pages payouts by window and cursor', () => {
    expect(paymentFeedPayoutsRequestSchema.safeParse({ dateFrom: '2026-11-01', dateTo: '2026-11-30' }).success).toBe(true)
    expect(paymentFeedPayoutsRequestSchema.safeParse({ dateFrom: '2026-11-01', dateTo: '2026-11-30', cursor: 'next' }).success).toBe(true)
    expect(paymentFeedPayoutsRequestSchema.safeParse({ dateFrom: '1 nov', dateTo: '2026-11-30' }).success).toBe(false)
    const page = { payouts: [payout], more: true, nextCursor: 'next', fetchedAt: '2026-11-05T06:00:00.000Z' }
    expect(paymentFeedPayoutsResponseSchema.safeParse(page).success).toBe(true)
    const tooMany = Array.from({ length: PAYMENT_FEEDS_PAYOUTS_PAGE_MAX + 1 }, () => payout)
    expect(paymentFeedPayoutsResponseSchema.safeParse({ ...page, payouts: tooMany }).success).toBe(false)
  })

  it('takes a provider with and without what it accepts, and a word it does not know yet', () => {
    expect(paymentFeedProviderSchema.parse(provider).accepts).toBeUndefined()
    expect(paymentFeedProviderSchema.parse({ ...provider, accepts: ['supplier_invoices', 'added_later'] }).accepts).toEqual([
      'supplier_invoices',
      'added_later',
    ])
  })

  it('carries what a row settles, and reads a row without it as before', () => {
    expect(paymentFeedTransactionSchema.parse(payment)).not.toHaveProperty('settles')
    const settling = { ...payment, amount: -500, settles: [{ ref: 'handover-1', amount: 500, currency: 'SEK' }] }
    expect(paymentFeedTransactionSchema.parse(settling).settles).toEqual([{ ref: 'handover-1', amount: 500, currency: 'SEK' }])
    expect(paymentFeedTransactionSchema.safeParse({ ...settling, settles: [] }).success).toBe(false)
  })

  const invoice = {
    ref: 'handover-1',
    supplier: { ref: 'supplier-1', name: 'Exempel Verktyg AB', orgNumber: '5590123456', street: null, postalCode: null, city: null, country: 'SE' },
    payee: { type: 'bankgiro', bankgiro: '50501055' },
    invoiceNumber: '2041',
    invoiceDate: '2026-11-03',
    dueDate: '2026-12-03',
    amount: 1250.5,
    currency: 'SEK',
    reference: { type: 'ocr', value: '20417' },
  }

  it('takes a supplier invoice, never one without an amount to pay', () => {
    expect(paymentFeedSupplierInvoiceSchema.safeParse(invoice).success).toBe(true)
    expect(paymentFeedSupplierInvoiceSchema.safeParse({ ...invoice, amount: 0 }).success).toBe(false)
    expect(paymentFeedSupplierInvoiceSchema.safeParse({ ...invoice, amount: -100 }).success).toBe(false)
    expect(paymentFeedSupplierInvoiceSchema.safeParse({ ...invoice, reference: { type: 'message', value: '  ' } }).success).toBe(false)
  })

  it('takes a payee as bare numbers only', () => {
    expect(paymentFeedInvoicePayeeSchema.safeParse({ type: 'bankgiro', bankgiro: '5050-1055' }).success).toBe(false)
    expect(paymentFeedInvoicePayeeSchema.safeParse({ type: 'iban', iban: 'DE89 3704 0044 0532 0130 00', bic: 'COBADEFF' }).success).toBe(false)
    expect(paymentFeedInvoicePayeeSchema.safeParse({ type: 'iban', iban: 'DE89370400440532013000', bic: 'COBADEFF' }).success).toBe(true)
  })

  it('ends an invoice only with a reason it knows', () => {
    expect(paymentFeedEndInvoicesRequestSchema.safeParse({ invoices: [{ ref: 'handover-1', reason: 'withdrawn' }] }).success).toBe(true)
    expect(paymentFeedEndInvoicesRequestSchema.safeParse({ invoices: [{ ref: 'handover-1', reason: 'deleted' }] }).success).toBe(false)
  })
})
