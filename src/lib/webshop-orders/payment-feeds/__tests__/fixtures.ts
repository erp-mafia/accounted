import type { PaymentFeedConnection, PaymentFeedPayout, PaymentFeedProvider, PaymentFeedSupplierInvoice, PaymentFeedTransaction } from '@accounted/connect-contract'

/** A made-up provider: the ledger never names a real one in a code path. */
export const PROVIDER: PaymentFeedProvider = {
  ref: 'examplepay',
  displayName: 'Examplepay',
  legalName: 'Examplepay AB',
  portalUrl: 'https://portal.examplepay.example',
  supportUrl: null,
  feeds: ['transactions', 'payouts'],
  credentials: [
    { key: 'client_id', labelSv: 'Klient-id', secret: false, multiline: false, required: true },
    { key: 'client_secret', labelSv: 'Klienthemlighet', secret: true, multiline: false, required: true },
    { key: 'key_file', labelSv: 'Nyckelfil', secret: true, multiline: true, required: false },
  ],
  setupNoteSv: 'Skapa nyckeln under Inställningar i portalen.',
}

export const CONNECT_CONFIG = { baseUrl: 'https://connect.example.se', key: 'gnubok_ck_test_key_value_123456' }
export const SERVER_TIME = '2026-12-14T10:00:00Z'
export const HANDLE = `pf_${'h'.repeat(43)}`

export function connectionAnswer(overrides: Partial<PaymentFeedConnection> = {}): PaymentFeedConnection {
  return {
    connectionHandle: HANDLE,
    provider: PROVIDER,
    merchantRef: 'M100',
    merchantName: 'Exempelbutiken AB',
    accounts: [
      { ref: 'acc-sek', currency: 'SEK', name: 'SEK' },
      { ref: 'acc-eur', currency: 'EUR', name: null },
    ],
    connectedAt: SERVER_TIME,
    ...overrides,
  }
}

export function feedTransaction(overrides: Partial<PaymentFeedTransaction> = {}): PaymentFeedTransaction {
  return {
    id: 'tx-1',
    bookingDate: '2026-12-10',
    bookedAt: '2026-12-10T09:15:00+01:00',
    amount: 1250,
    currency: 'SEK',
    kind: 'payment',
    description: 'Betalning order 1042',
    counterpartyName: 'Anna Andersson',
    reference: '1042',
    relatedId: null,
    instructedAmount: null,
    instructedCurrency: null,
    exchangeRate: null,
    balanceAfter: null,
    rawPageIndex: 0,
    ...overrides,
  }
}

export function feedPayout(overrides: Partial<PaymentFeedPayout> = {}): PaymentFeedPayout {
  return {
    reference: 'PAY123',
    payoutDate: '2026-12-11',
    currency: 'SEK',
    amount: 934.37,
    lines: [
      { kind: 'sale', amount: 1250 },
      { kind: 'return', amount: -300 },
      { kind: 'fee', amount: -12.5 },
      { kind: 'fee_vat', amount: -3.13 },
    ],
    report: null,
    issues: [],
    ...overrides,
  }
}

export function feedInvoice(overrides: Partial<PaymentFeedSupplierInvoice> = {}): PaymentFeedSupplierInvoice {
  return {
    ref: 'handoff-1',
    supplier: { ref: 'supplier-1', name: 'Exempel Verktyg AB', orgNumber: '5590123456', street: null, postalCode: null, city: null, country: 'SE' },
    payee: { type: 'bankgiro', bankgiro: '50501055' },
    invoiceNumber: '2041',
    invoiceDate: '2026-12-01',
    dueDate: '2026-12-31',
    amount: 1250.5,
    currency: 'SEK',
    reference: { type: 'message', value: '2041' },
    ...overrides,
  }
}
