import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock api-client
const mockGetAllTransactionsWithRaw = vi.fn()
const mockConvertTransaction = vi.fn()
const mockGetAccountBalance = vi.fn()
const archiveLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('@/lib/logger', () => ({ createLogger: () => archiveLog }))

vi.mock('../api-client', () => ({
  getAllTransactionsWithRaw: (...args: unknown[]) => mockGetAllTransactionsWithRaw(...args),
  convertTransaction: (...args: unknown[]) => mockConvertTransaction(...args),
  getAccountBalance: (...args: unknown[]) => mockGetAccountBalance(...args),
}))

// Mock document service
const mockUploadDocument = vi.fn()
vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: (...args: unknown[]) => mockUploadDocument(...args),
}))

const mockResolveBankIngestRoute = vi.fn()
vi.mock('@/lib/bank-sync/ingest-route', () => ({ resolveBankIngestRoute: (...args: unknown[]) => mockResolveBankIngestRoute(...args) }))

const mockRecordPageArrival = vi.fn()
vi.mock('@/lib/bank-feed/page-arrival', () => ({
  recordBankFeedPageArrival: (...args: unknown[]) => mockRecordPageArrival(...args),
}))

// Mock ingest
const mockIngest = vi.fn()

import { bookedDateOf, notBookedReasons, syncAccountTransactions } from '../sync'
import type { StoredAccount } from '../../types'

const USER_ID = 'user-1'
const COMPANY_ID = 'company-1'
const CONNECTION_ID = 'conn-1'

function makeAccount(overrides: Partial<StoredAccount> = {}): StoredAccount {
  return {
    uid: 'acc-uid-1',
    currency: 'SEK',
    ...overrides,
  }
}

describe('syncAccountTransactions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveBankIngestRoute.mockImplementation(async (_db, _company, connectionId, accountUid, currency) => ({
      connectionId, accountUid, currency, sessionId: 'session', cashAccountId: 'cash', ledgerAccount: '1930', token: 'route-token',
    }))
    mockGetAccountBalance.mockRejectedValue(new Error('skip'))
    mockIngest.mockResolvedValue({ imported: 1, duplicates: 0, errors: 0, reconciled: 0, auto_categorized: 0, auto_matched_invoices: 0, transaction_ids: ['tx-1'] })
  })

  it('does not fetch or ingest when the authoritative route cannot be read', async () => {
    mockResolveBankIngestRoute.mockRejectedValue(new Error('route unavailable'))
    await expect(syncAccountTransactions({} as never, COMPANY_ID, USER_ID, CONNECTION_ID,
      makeAccount(), '2024-01-01', '2024-12-31', mockIngest)).rejects.toThrow('route unavailable')
    expect(mockGetAllTransactionsWithRaw).not.toHaveBeenCalled()
    expect(mockIngest).not.toHaveBeenCalled()
  })

  it('rejects a changed destination before provider or persistence calls with a reloadable conflict', async () => {
    await expect(syncAccountTransactions({} as never, COMPANY_ID, USER_ID, CONNECTION_ID,
      makeAccount({ ledger_account: '1931' }), '2024-01-01', '2024-12-31', mockIngest))
      .rejects.toMatchObject({ code: 'PT409' })
    expect(mockGetAllTransactionsWithRaw).not.toHaveBeenCalled()
    expect(mockUploadDocument).not.toHaveBeenCalled()
    expect(mockIngest).not.toHaveBeenCalled()
  })

  it('rejects a partially persisted batch after archiving it, so callers cannot advance the cursor', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: [], rawPages: ['{"transactions":[]}'] })
    mockIngest.mockResolvedValue({ imported: 1, duplicates: 0, errors: 1, first_error: { code: 'PT409', message: 'route changed' } })
    await expect(syncAccountTransactions({} as never, COMPANY_ID, USER_ID, CONNECTION_ID,
      makeAccount(), '2024-01-01', '2024-12-31', mockIngest)).rejects.toMatchObject({ code: 'PT409', message: expect.stringContaining('route changed') })
    expect(mockUploadDocument).toHaveBeenCalledTimes(1)
    expect(mockGetAccountBalance).not.toHaveBeenCalled()
  })

  it('calls uploadDocument for each raw page with correct filename pattern', async () => {
    const rawPage1 = JSON.stringify({ transactions: [{ transaction_amount: { amount: '100', currency: 'SEK' } }] })
    const rawPage2 = JSON.stringify({ transactions: [{ transaction_amount: { amount: '200', currency: 'SEK' } }] })

    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [
        { transaction_amount: { amount: '100', currency: 'SEK' } },
        { transaction_amount: { amount: '200', currency: 'SEK' } },
      ],
      rawPages: [rawPage1, rawPage2],
    })

    mockConvertTransaction.mockImplementation((tx: { transaction_amount: { amount: string } }) => ({
      id: `tx-${tx.transaction_amount.amount}`,
      date: '2024-06-15',
      booking_date: '2024-06-15',
      amount: parseFloat(tx.transaction_amount.amount),
      currency: 'SEK',
      description: 'Test',
    }))

    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    const account = makeAccount()
    await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      account,
      '2024-01-01',
      '2024-12-31',
      mockIngest
    )

    expect(mockUploadDocument).toHaveBeenCalledTimes(2)

    // Verify filename pattern
    const firstCall = mockUploadDocument.mock.calls[0]
    expect(firstCall[3].name).toMatch(/^psd2-response_conn-1_acc-uid-1_.*_p1\.json$/)
    expect(firstCall[3].type).toBe('application/json')
    expect(firstCall[4]).toEqual({ upload_source: 'api' })

    const secondCall = mockUploadDocument.mock.calls[1]
    expect(secondCall[3].name).toMatch(/^psd2-response_conn-1_acc-uid-1_.*_p2\.json$/)

    // Each archived page is recorded as a bank_feed arrival.
    expect(mockRecordPageArrival.mock.calls.map((call) => call[1])).toEqual([1, 2].map((page) => ({
      companyId: COMPANY_ID, userId: USER_ID, documentId: 'doc-1', connectionId: CONNECTION_ID,
      accountUid: 'acc-uid-1', page, aggregator: 'enable_banking',
    })))
  })

  it('links every row to the archived page it came in and keeps the bank fields', async () => {
    const page1 = [
      { entry_reference: 'E1', booking_date: '2024-06-15', transaction_amount: { amount: '100', currency: 'SEK' } },
      { booking_date: null, transaction_amount: { amount: '150', currency: 'SEK' } }, // pending, skipped
    ]
    const page2 = [
      { entry_reference: 'E3', booking_date: '2024-06-16', transaction_amount: { amount: '200', currency: 'SEK' } },
    ]
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [...page1, ...page2],
      rawPages: [JSON.stringify({ transactions: page1 }), JSON.stringify({ transactions: page2 })],
    })
    mockConvertTransaction.mockImplementation((tx: { entry_reference?: string; transaction_amount: { amount: string } }) => ({
      id: tx.entry_reference ?? 'x',
      date: '2024-06-15',
      booking_date: '2024-06-15',
      amount: parseFloat(tx.transaction_amount.amount),
      currency: 'SEK',
      description: 'Test',
      reference: `OCR-${tx.entry_reference}`,
      value_date: '2024-06-17',
      provider_transaction_id: tx.entry_reference,
    }))
    mockUploadDocument.mockResolvedValueOnce({ id: 'doc-p1' }).mockResolvedValueOnce({ id: 'doc-p2' })

    await syncAccountTransactions({} as never, COMPANY_ID, USER_ID, CONNECTION_ID,
      makeAccount(), '2024-01-01', '2024-12-31', mockIngest)

    const rows = mockIngest.mock.calls[0][3]
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ raw_document_id: 'doc-p1', provider_transaction_id: 'E1', value_date: '2024-06-17', reference: 'OCR-E1' })
    expect(rows[1]).toMatchObject({ raw_document_id: 'doc-p2', provider_transaction_id: 'E3' })
  })

  it('links no row to a page whose archive failed', async () => {
    const page = [{ booking_date: '2024-06-15', transaction_amount: { amount: '100', currency: 'SEK' } }]
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: page, rawPages: [JSON.stringify({ transactions: page })] })
    mockConvertTransaction.mockReturnValue({ id: 'x', date: '2024-06-15', booking_date: '2024-06-15', amount: 100, currency: 'SEK', description: 'Test' })
    mockUploadDocument.mockRejectedValue(new Error('storage down'))

    await syncAccountTransactions({} as never, COMPANY_ID, USER_ID, CONNECTION_ID,
      makeAccount(), '2024-01-01', '2024-12-31', mockIngest)

    expect(mockIngest.mock.calls[0][3][0].raw_document_id).toBeNull()
  })

  it('completes sync even if uploadDocument throws', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [{ transaction_amount: { amount: '100', currency: 'SEK' } }],
      rawPages: ['{"transactions":[]}'],
    })

    mockConvertTransaction.mockReturnValue({
      id: 'tx-1',
      date: '2024-06-15',
      booking_date: '2024-06-15',
      amount: 100,
      currency: 'SEK',
      description: 'Test',
    })

    mockUploadDocument.mockRejectedValue(new Error('Storage error'))

    const account = makeAccount()
    const result = await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      account,
      '2024-01-01',
      '2024-12-31',
      mockIngest
    )

    expect(result.imported).toBe(1)
    expect(result.errors).toBe(0)
    // The rows landed without their BFL 7 kap evidence, for good: an error that reaches error tracking.
    expect(archiveLog.error).toHaveBeenCalledWith(
      'raw bank response page not archived',
      expect.any(Error),
      expect.objectContaining({ connectionId: CONNECTION_ID, companyId: COMPANY_ID, page: 1 }),
    )
  })

  it('forwards strategy from sync options to getAllTransactionsWithRaw', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [],
      rawPages: ['{}'],
    })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      makeAccount(),
      '2024-01-01',
      '2024-12-31',
      mockIngest,
      { strategy: 'longest' }
    )

    expect(mockGetAllTransactionsWithRaw).toHaveBeenCalledWith(
      'acc-uid-1',
      '2024-01-01',
      '2024-12-31',
      'longest',
      { acceptedHistoryDays: undefined }
    )
  })

  it('omits strategy when sync options do not include it', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [],
      rawPages: ['{}'],
    })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      makeAccount(),
      '2024-01-01',
      '2024-12-31',
      mockIngest
    )

    expect(mockGetAllTransactionsWithRaw).toHaveBeenCalledWith(
      'acc-uid-1',
      '2024-01-01',
      '2024-12-31',
      undefined,
      { acceptedHistoryDays: undefined }
    )
  })

  it('passes raw transactions to ingest function', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [{ transaction_amount: { amount: '500', currency: 'SEK' }, booking_date: '2024-06-15' }],
      rawPages: ['{}'],
    })

    mockConvertTransaction.mockReturnValue({
      id: 'tx-500',
      date: '2024-06-15',
      booking_date: '2024-06-15',
      amount: -500,
      currency: 'SEK',
      description: 'Purchase',
      counterparty_name: 'Store',
      merchant_category_code: '5411',
    })

    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    const account = makeAccount()
    await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      account,
      '2024-01-01',
      '2024-12-31',
      mockIngest
    )

    expect(mockIngest).toHaveBeenCalledTimes(1)
    const rawTxns = mockIngest.mock.calls[0][3]
    expect(rawTxns).toHaveLength(1)
    // Content-derived external_id: eb_{accountScope}_{date}_{öre}_{occurrence}.
    // Deliberately NOT keyed off the bank's (unstable) tx id.
    expect(rawTxns[0].external_id).toBe('eb_acc-uid-1_2024-06-15_-50000_0')
    expect(rawTxns[0].import_source).toBe('enable_banking')
  })

  it('skips pending entries (no booking_date) and ingests only booked ones', async () => {
    // A pending PSD2 entry has no booking_date: only a value_date. Importing it
    // is what produced the production duplicates: its date (hence its dedup id)
    // differs from the same transaction's booked representation. Pending entries
    // must be skipped; booked ones import as usual, keyed on booking_date.
    mockConvertTransaction.mockImplementation((tx: { transaction_amount: { amount: string }, booking_date?: string, value_date?: string }) => ({
      id: 'x',
      date: tx.booking_date || tx.value_date,
      booking_date: tx.booking_date || tx.value_date,
      amount: -parseFloat(tx.transaction_amount.amount),
      currency: 'SEK',
      description: 'T',
    }))
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [
        { transaction_amount: { amount: '50', currency: 'SEK' }, value_date: '2026-02-15' },   // pending → skipped
        { transaction_amount: { amount: '75', currency: 'SEK' }, booking_date: '2026-03-01' }, // booked → kept
      ],
      rawPages: ['{}'],
    })

    const result = await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-01-01', '2026-06-01', mockIngest
    )

    const batch = mockIngest.mock.calls[0][3]
    expect(batch).toHaveLength(1)
    expect(batch[0].date).toBe('2026-03-01')
    expect(batch[0].external_id).toBe('eb_acc-uid-1_2026-03-01_-7500_0')
    // The skipped entry is counted, so an empty sync can say why (PH 221).
    expect(result.notBooked).toBe(1)
  })

  it('says in its log why each entry was skipped: the bank\'s status and which dates it carried, never a value (PH 221)', async () => {
    // Every Wamo entry was skipped for twelve days; the log said only "3 of 3",
    // not whether the bank marks them pending or books them without a booking_date.
    mockConvertTransaction.mockImplementation((tx: { transaction_amount: { amount: string }, booking_date?: string, value_date?: string }) => ({
      id: 'x',
      date: tx.booking_date || tx.value_date,
      booking_date: tx.booking_date || tx.value_date,
      amount: -parseFloat(tx.transaction_amount.amount),
      currency: 'SEK',
      description: 'T',
    }))
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [
        // No status and no booking_date: nothing says it is settled.
        { transaction_amount: { amount: '50', currency: 'SEK' }, value_date: '2026-10-31', transaction_date: '2026-10-31' },
        { transaction_amount: { amount: '60', currency: 'SEK' }, value_date: '2026-11-03', transaction_date: '2026-11-03' },
        { status: 'PDNG', transaction_amount: { amount: '70', currency: 'SEK' }, booking_date: '2026-11-05', value_date: '2026-11-05' },
        { status: 'BOOK', transaction_amount: { amount: '75', currency: 'SEK' }, booking_date: '2026-11-04' },
      ],
      rawPages: ['{}'],
    })
    archiveLog.info.mockClear()

    const result = await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-10-30', '2026-11-06', mockIngest
    )

    expect(result.notBooked).toBe(3)
    expect(archiveLog.info).toHaveBeenCalledWith('Skipped pending transactions (not booked or no booking_date)', expect.objectContaining({
      skippedPending: 3,
      total: 4,
      reasons: { 'NONE/value_date+transaction_date': 2, 'PDNG/booking_date+value_date': 1 },
    }))
  })

  it('reports no unbooked entries when every entry is booked (PH 221)', async () => {
    mockConvertTransaction.mockImplementation((tx: { transaction_amount: { amount: string }, booking_date?: string }) => ({
      id: 'x',
      date: tx.booking_date,
      booking_date: tx.booking_date,
      amount: -parseFloat(tx.transaction_amount.amount),
      currency: 'SEK',
      description: 'T',
    }))
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [{ transaction_amount: { amount: '75', currency: 'SEK' }, booking_date: '2026-03-01' }],
      rawPages: ['{}'],
    })

    const result = await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-01-01', '2026-06-01', mockIngest
    )

    expect(result).not.toHaveProperty('notBooked')
  })

  it('skips entries the bank marks as not booked even when they carry a booking_date (Svea PDNG card purchase in USD)', async () => {
    mockConvertTransaction.mockImplementation((tx: { transaction_amount: { amount: string, currency: string }, booking_date?: string, value_date?: string }) => ({
      id: 'x',
      date: tx.booking_date || tx.value_date,
      booking_date: tx.booking_date || tx.value_date,
      amount: -parseFloat(tx.transaction_amount.amount),
      currency: tx.transaction_amount.currency,
      description: 'T',
    }))
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [
        { status: 'BOOK', transaction_amount: { amount: '75', currency: 'SEK' }, booking_date: '2026-10-12' },
        { status: 'PDNG', transaction_amount: { amount: '20', currency: 'USD' }, booking_date: '2026-10-11' }, // pending, dated: skipped
        { status: 'hold', transaction_amount: { amount: '30', currency: 'SEK' }, booking_date: '2026-10-11' }, // held: skipped
        { status: 'OTHR', transaction_amount: { amount: '40', currency: 'SEK' }, booking_date: '2026-10-10' }, // other: the date rule stands
        { transaction_amount: { amount: '50', currency: 'SEK' }, booking_date: '2026-10-09' },                // no status: the date rule stands
      ],
      rawPages: ['{}'],
    })

    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-10-01', '2026-10-15', mockIngest
    )

    const batch = mockIngest.mock.calls[0][3]
    expect(batch.map((row: { date: string }) => row.date)).toEqual(['2026-10-12', '2026-10-10', '2026-10-09'])
    expect(batch.every((row: { currency: string }) => row.currency === 'SEK')).toBe(true)
  })

  it('imports entries the bank marks BOOK without a booking_date, dated by value_date else transaction_date (crm#1767)', async () => {
    // PayPal sends every settled entry as status BOOK with only a
    // transaction_date; read as pending, its whole feed stayed empty.
    mockConvertTransaction.mockImplementation((tx: { transaction_amount: { amount: string } }) => ({
      id: 'x',
      date: '2099-01-01', // convertTransaction's own fallback, never the ledger date
      booking_date: '2099-01-01',
      amount: -parseFloat(tx.transaction_amount.amount),
      currency: 'SEK',
      description: 'T',
    }))
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [
        { status: 'BOOK', transaction_amount: { amount: '10', currency: 'SEK' }, transaction_date: '2026-11-02' },
        { status: 'book', transaction_amount: { amount: '20', currency: 'SEK' }, value_date: '2026-11-04', transaction_date: '2026-11-03' },
        { status: 'RJCT', transaction_amount: { amount: '30', currency: 'SEK' }, transaction_date: '2026-11-05' }, // rejected: skipped
        { status: 'PDNG', transaction_amount: { amount: '40', currency: 'SEK' }, transaction_date: '2026-11-06' }, // pending: skipped
        { status: 'BOOK', transaction_amount: { amount: '50', currency: 'SEK' } },                                  // no date at all: skipped
      ],
      rawPages: ['{}'],
    })

    const result = await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-11-01', '2026-11-08', mockIngest
    )

    const batch = mockIngest.mock.calls[0][3]
    expect(batch.map((row: { date: string; amount: number }) => [row.date, row.amount])).toEqual([
      ['2026-11-02', -10],
      ['2026-11-04', -20],
    ])
    expect(batch[0].external_id).toBe('eb_acc-uid-1_2026-11-02_-1000_0')
    expect(result.notBooked).toBe(3)
    expect(result.returnedMinBookingDate).toBe('2026-11-02')
    expect(result.returnedMaxBookingDate).toBe('2026-11-04')
  })

  it("skips Nordea's card holds from its booked list, and only those (crm#2076)", async () => {
    // Since 2026-11-20 Nordea lists a card purchase that has not settled among
    // its booked rows: status BOOK, booked on the day it was made, its text
    // starting "Reservation ". The purchase itself arrives later as its own
    // row, so the hold imported as booked is the same purchase twice.
    const { convertTransaction } = await vi.importActual<typeof import('../api-client')>('../api-client')
    mockConvertTransaction.mockImplementation(convertTransaction)
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })
    const row = (amount: string, text: string, day: string) => ({
      status: 'BOOK', credit_debit_indicator: 'DBIT', transaction_amount: { amount, currency: 'SEK' },
      booking_date: day, value_date: day, remittance_information: [text],
    })
    const nordeaFeed = [
      row('272.00', 'Reservation Kortköp FACEBK *7K4XZ2PQ9M', '2026-11-21'),
      row('341.64', 'Kortköp 261119 KAFFEROSTERIET', '2026-11-20'),
      // A settled purchase at a merchant whose name carries the word.
      row('24.50', 'Kortköp 260824 Hotel Reservation', '2026-08-25'),
    ]
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: nordeaFeed, rawPages: ['{}'] })

    const nordea = await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-08-01', '2026-11-21', mockIngest, { bankName: 'Nordea' },
    )

    expect(mockIngest.mock.calls[0][3].map((r: { description: string }) => r.description)).toEqual([
      'Kortköp 261119 KAFFEROSTERIET',
      'Kortköp 260824 Hotel Reservation',
    ])
    expect(nordea.notBooked).toBe(1)
    expect(nordea.returnedMaxBookingDate).toBe('2026-11-20')

    // Another bank's row with the same text is its own booked row.
    mockIngest.mockClear()
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-08-01', '2026-11-21', mockIngest, { bankName: 'Handelsbanken' },
    )
    expect(mockIngest.mock.calls[0][3]).toHaveLength(3)
  })

  it("tells ingest how the bank's card holds read, so a hold stored before never takes a purchase (crm#2076)", async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: [], rawPages: [] })
    const isNotBookedAt = async (bankName?: string) => {
      mockIngest.mockClear()
      await syncAccountTransactions(
        {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
        '2026-11-13', '2026-11-21', mockIngest, bankName === undefined ? undefined : { bankName },
      )
      return (mockIngest.mock.calls[0][4] as { isNotBooked?: (text: string) => boolean }).isNotBooked
    }

    const nordea = await isNotBookedAt('Nordea')
    expect(nordea?.('Reservation Kortköp FACEBK *7K4XZ2PQ9M')).toBe(true)
    expect(nordea?.('Kortköp 261119 KAFFEROSTERIET')).toBe(false)
    expect((await isNotBookedAt('Handelsbanken'))?.('Reservation Kortköp FACEBK *7K4XZ2PQ9M')).toBe(false)
    expect(await isNotBookedAt()).toBeUndefined()
  })

  it('reports the rows ingest set aside as another currency, and the rest of the sync stands (crm#1767)', async () => {
    mockConvertTransaction.mockImplementation((tx: { transaction_amount: { amount: string, currency: string } }) => ({
      id: 'x',
      date: '2026-11-02',
      booking_date: '2026-11-02',
      amount: -parseFloat(tx.transaction_amount.amount),
      currency: tx.transaction_amount.currency,
      description: 'T',
    }))
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [
        { status: 'BOOK', transaction_amount: { amount: '10', currency: 'SEK' }, transaction_date: '2026-11-02' },
        { status: 'BOOK', transaction_amount: { amount: '20', currency: 'USD' }, transaction_date: '2026-11-02' },
        { status: 'BOOK', transaction_amount: { amount: '30', currency: 'EUR' }, transaction_date: '2026-11-02' },
      ],
      rawPages: ['{}'],
    })
    mockIngest.mockResolvedValue({ imported: 1, duplicates: 0, errors: 0, reconciled: 0, auto_categorized: 0,
      auto_matched_invoices: 0, transaction_ids: ['tx-1'], other_currency: { USD: 1, EUR: 1 } })

    const result = await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-11-01', '2026-11-08', mockIngest
    )

    // Every row goes to ingest with its own currency; the route decides there.
    expect(mockIngest.mock.calls[0][3].map((row: { currency: string }) => row.currency)).toEqual(['SEK', 'USD', 'EUR'])
    expect(result).toMatchObject({ imported: 1, errors: 0, otherCurrency: 2 })
  })

  it('omits otherCurrency when every row is in the account currency', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: [], rawPages: [] })
    const result = await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-11-01', '2026-11-08', mockIngest
    )
    expect(result).not.toHaveProperty('otherCurrency')
  })

  it('does not re-import a booked transaction when a later sync returns it pending (no booking_date)', async () => {
    // Regression for the 45→90 duplication. The same transaction is returned
    // booked in sync 1 (booking_date 2026-04-21) and pending in sync 2 (only
    // value_date 2026-02-15). Previously sync 2 ingested the pending copy with a
    // value_date-derived id (different date → new id → duplicate). It must now
    // be skipped, so sync 2 ingests nothing for it.
    mockConvertTransaction.mockImplementation((tx: { transaction_amount: { amount: string }, booking_date?: string, value_date?: string }) => ({
      id: 'x',
      date: tx.booking_date || tx.value_date,
      booking_date: tx.booking_date || tx.value_date,
      amount: -parseFloat(tx.transaction_amount.amount),
      currency: 'SEK',
      description: 'AVI ÖVERDRAG',
    }))
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    // Sync 1: booked
    mockGetAllTransactionsWithRaw.mockResolvedValueOnce({
      transactions: [{ transaction_amount: { amount: '100', currency: 'SEK' }, booking_date: '2026-04-21', value_date: '2026-02-15' }],
      rawPages: ['{}'],
    })
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-01-01', '2026-06-01', mockIngest
    )
    const firstBatch = mockIngest.mock.calls[0][3]
    expect(firstBatch).toHaveLength(1)
    expect(firstBatch[0].date).toBe('2026-04-21')
    expect(firstBatch[0].external_id).toBe('eb_acc-uid-1_2026-04-21_-10000_0')

    // Sync 2: same transaction now returned pending (booking_date dropped)
    mockGetAllTransactionsWithRaw.mockResolvedValueOnce({
      transactions: [{ transaction_amount: { amount: '100', currency: 'SEK' }, value_date: '2026-02-15' }],
      rawPages: ['{}'],
    })
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-01-01', '2026-06-01', mockIngest
    )
    const secondBatch = mockIngest.mock.calls[1][3]
    expect(secondBatch).toHaveLength(0)
  })

  it('gives identical same-day same-amount transactions distinct, stable external_ids', async () => {
    // Two genuinely distinct transactions that share date + amount must both be
    // kept (distinct ids), and re-running the sync must reproduce the SAME set
    // of ids so the second sync dedupes instead of duplicating.
    const apiTxns = [
      { transaction_amount: { amount: '250', currency: 'SEK' }, booking_date: '2024-06-15' },
      { transaction_amount: { amount: '250', currency: 'SEK' }, booking_date: '2024-06-15' },
    ]
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: apiTxns, rawPages: ['{}'] })
    mockConvertTransaction.mockImplementation((tx: { transaction_amount: { amount: string }, booking_date: string }) => ({
      id: `bank-id-${Math.random()}`, // unstable bank id: must NOT influence external_id
      date: tx.booking_date,
      booking_date: tx.booking_date,
      amount: -parseFloat(tx.transaction_amount.amount),
      currency: 'SEK',
      description: 'Kaffe',
    }))
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2024-06-01', '2024-06-30', mockIngest
    )

    const ids = mockIngest.mock.calls[0][3].map((t: { external_id: string }) => t.external_id)
    expect(ids).toEqual([
      'eb_acc-uid-1_2024-06-15_-25000_0',
      'eb_acc-uid-1_2024-06-15_-25000_1',
    ])
  })

  describe('a bank entry the response serves more than once (crm#1295)', () => {
    type ApiTx = { entry_reference?: string; booking_date: string; transaction_amount: { amount: string; currency: string }; text: string }
    const swish = (ref: string | undefined, text: string, amount = '250'): ApiTx =>
      ({ entry_reference: ref, booking_date: '2026-06-15', transaction_amount: { amount, currency: 'SEK' }, text })
    const convert = (tx: ApiTx) => ({
      id: tx.entry_reference ?? 'x',
      date: tx.booking_date,
      booking_date: tx.booking_date,
      amount: parseFloat(tx.transaction_amount.amount),
      currency: 'SEK',
      description: tx.text,
      provider_transaction_id: tx.entry_reference,
    })
    const sync = async (pages: ApiTx[][]) => {
      mockGetAllTransactionsWithRaw.mockResolvedValueOnce({
        transactions: pages.flat(),
        rawPages: pages.map((rows) => JSON.stringify({ transactions: rows })),
      })
      await syncAccountTransactions({} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
        '2026-06-01', '2026-06-30', mockIngest)
      return mockIngest.mock.calls[mockIngest.mock.calls.length - 1][3] as Array<{ external_id: string; provider_transaction_id: string | null; raw_document_id: string | null }>
    }

    beforeEach(() => {
      mockConvertTransaction.mockImplementation(convert)
      mockUploadDocument.mockImplementation(async (_db: unknown, _u: unknown, _c: unknown, file: { name: string }) => ({ id: file.name.replace(/^.*_(p\d+)\.json$/, '$1') }))
    })

    it('ingests each entry once when a later page repeats rows of an earlier one', async () => {
      const rows = await sync([
        [swish('E3', 'Swish ref-3'), swish('E2', 'Swish ref-2')],
        [swish('E2', 'Swish ref-2'), swish('E1', 'Swish ref-1')],
      ])
      expect(rows.map((r) => r.provider_transaction_id)).toEqual(['E3', 'E2', 'E1'])
      expect(rows.map((r) => r.external_id)).toEqual([
        'eb_acc-uid-1_2026-06-15_25000_0',
        'eb_acc-uid-1_2026-06-15_25000_1',
        'eb_acc-uid-1_2026-06-15_25000_2',
      ])
      // The kept copy stays linked to the page it first came in.
      expect(rows.map((r) => r.raw_document_id)).toEqual(['p1', 'p1', 'p2'])
    })

    it('mints the same ids as a response without the repeat, so a re-sync dedupes', async () => {
      const clean = await sync([[swish('E3', 'Swish ref-3'), swish('E2', 'Swish ref-2'), swish('E1', 'Swish ref-1')]])
      const repeated = await sync([
        [swish('E3', 'Swish ref-3'), swish('E2', 'Swish ref-2')],
        [swish('E2', 'Swish ref-2'), swish('E3', 'Swish ref-3'), swish('E1', 'Swish ref-1')],
      ])
      expect(repeated.map((r) => r.external_id)).toEqual(clean.map((r) => r.external_id))
    })

    it('keeps two equal Swish payments on the same day: the bank ids differ', async () => {
      const rows = await sync([[swish('E1', 'Swish'), swish('E2', 'Swish')]])
      expect(rows.map((r) => r.external_id)).toEqual([
        'eb_acc-uid-1_2026-06-15_25000_0',
        'eb_acc-uid-1_2026-06-15_25000_1',
      ])
    })

    it('keeps identical rows the bank sent without an id', async () => {
      const rows = await sync([[swish(undefined, 'Swish'), swish(undefined, 'Swish')]])
      expect(rows).toHaveLength(2)
    })
  })

  it('prefers IBAN over uid for the external_id account scope', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [{ transaction_amount: { amount: '100', currency: 'SEK' }, booking_date: '2024-06-15' }],
      rawPages: ['{}'],
    })
    mockConvertTransaction.mockReturnValue({
      id: 'tx-1', date: '2024-06-15', booking_date: '2024-06-15', amount: 100, currency: 'SEK', description: 'Test',
    })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID,
      makeAccount({ iban: 'SE4550000000058398257466' }),
      '2024-06-01', '2024-06-30', mockIngest
    )

    const ids = mockIngest.mock.calls[0][3].map((t: { external_id: string }) => t.external_id)
    expect(ids).toEqual(['eb_SE4550000000058398257466_2024-06-15_10000_0'])
  })

  it('normalizes IBAN whitespace/case so the account scope is stable across syncs', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [{ transaction_amount: { amount: '100', currency: 'SEK' }, booking_date: '2024-06-15' }],
      rawPages: ['{}'],
    })
    mockConvertTransaction.mockReturnValue({
      id: 'tx-1', date: '2024-06-15', booking_date: '2024-06-15', amount: 100, currency: 'SEK', description: 'Test',
    })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    // ASPSP returns the IBAN in grouped, lowercased display form.
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID,
      makeAccount({ iban: 'se45 5000 0000 0583 9825 7466' }),
      '2024-06-01', '2024-06-30', mockIngest
    )

    const ids = mockIngest.mock.calls[0][3].map((t: { external_id: string }) => t.external_id)
    // Same scope as the spaced/cased variant above.
    expect(ids).toEqual(['eb_SE4550000000058398257466_2024-06-15_10000_0'])
  })

  it('keeps external_ids identical across a uid change when dedup_scope is preserved', async () => {
    // The renewal case for accounts WITHOUT an IBAN: many ASPSPs mint a fresh
    // uid on re-authorization. dedup_scope pins the scope of the first ingest,
    // so the re-synced ids must be byte-identical and collide on
    // (company_id, external_id) instead of re-importing the history.
    mockConvertTransaction.mockReturnValue({
      id: 'tx-1', date: '2024-06-15', booking_date: '2024-06-15', amount: 100, currency: 'SEK', description: 'Test',
    })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    mockGetAllTransactionsWithRaw.mockResolvedValueOnce({
      transactions: [{ transaction_amount: { amount: '100', currency: 'SEK' }, booking_date: '2024-06-15' }],
      rawPages: ['{}'],
    })
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID,
      makeAccount({ uid: 'uid-before-renewal', dedup_scope: 'uid-before-renewal' }),
      '2024-06-01', '2024-06-30', mockIngest
    )
    const firstIds = mockIngest.mock.calls[0][3].map((t: { external_id: string }) => t.external_id)

    // Renewed consent: the ASPSP minted a NEW uid, the carried scope survives.
    mockGetAllTransactionsWithRaw.mockResolvedValueOnce({
      transactions: [{ transaction_amount: { amount: '100', currency: 'SEK' }, booking_date: '2024-06-15' }],
      rawPages: ['{}'],
    })
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID,
      makeAccount({ uid: 'uid-after-renewal', dedup_scope: 'uid-before-renewal' }),
      '2024-06-01', '2024-06-30', mockIngest
    )
    const secondIds = mockIngest.mock.calls[1][3].map((t: { external_id: string }) => t.external_id)

    expect(firstIds).toEqual(['eb_uid-before-renewal_2024-06-15_10000_0'])
    expect(secondIds).toEqual(firstIds)
  })

  it('prefers dedup_scope over both IBAN and uid for the external_id account scope', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [{ transaction_amount: { amount: '100', currency: 'SEK' }, booking_date: '2024-06-15' }],
      rawPages: ['{}'],
    })
    mockConvertTransaction.mockReturnValue({
      id: 'tx-1', date: '2024-06-15', booking_date: '2024-06-15', amount: 100, currency: 'SEK', description: 'Test',
    })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID,
      makeAccount({ iban: 'SE4550000000058398257466', dedup_scope: 'pinned-scope' }),
      '2024-06-01', '2024-06-30', mockIngest
    )

    const ids = mockIngest.mock.calls[0][3].map((t: { external_id: string }) => t.external_id)
    expect(ids).toEqual(['eb_pinned-scope_2024-06-15_10000_0'])
  })

  it('stamps dedup_scope with the scope used, so the accounts_data write-back persists it', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [{ transaction_amount: { amount: '100', currency: 'SEK' }, booking_date: '2024-06-15' }],
      rawPages: ['{}'],
    })
    mockConvertTransaction.mockReturnValue({
      id: 'tx-1', date: '2024-06-15', booking_date: '2024-06-15', amount: 100, currency: 'SEK', description: 'Test',
    })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    const withIban = makeAccount({ iban: 'se45 5000 0000 0583 9825 7466' })
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, withIban,
      '2024-06-01', '2024-06-30', mockIngest
    )
    expect(withIban.dedup_scope).toBe('SE4550000000058398257466')

    const withoutIban = makeAccount()
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, withoutIban,
      '2024-06-01', '2024-06-30', mockIngest
    )
    expect(withoutIban.dedup_scope).toBe('acc-uid-1')
  })

  it('reproduces the same SET of external_ids when a re-sync returns transactions in a different order', async () => {
    // Two genuinely distinct same-day/same-amount transactions. A later sync may
    // return them in any order; the dedupe guarantee is that the id SET is
    // identical, so the re-sync collides on (company_id, external_id).
    const mk = (booking_date: string, amount: string) => ({ transaction_amount: { amount, currency: 'SEK' }, booking_date })
    const convert = (tx: { transaction_amount: { amount: string }, booking_date: string }) => ({
      id: `bank-${Math.random()}`, // unstable bank id: irrelevant to external_id
      date: tx.booking_date,
      booking_date: tx.booking_date,
      amount: -parseFloat(tx.transaction_amount.amount),
      currency: 'SEK',
      description: 'Lunch',
    })
    mockConvertTransaction.mockImplementation(convert)
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    // First sync order.
    mockGetAllTransactionsWithRaw.mockResolvedValueOnce({
      transactions: [mk('2024-06-15', '250'), mk('2024-06-15', '250')],
      rawPages: ['{}'],
    })
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2024-06-01', '2024-06-30', mockIngest
    )
    const firstIds = mockIngest.mock.calls[0][3].map((t: { external_id: string }) => t.external_id)

    // Re-sync, reversed order (and different lookback window does not matter).
    mockGetAllTransactionsWithRaw.mockResolvedValueOnce({
      transactions: [mk('2024-06-15', '250'), mk('2024-06-15', '250')],
      rawPages: ['{}'],
    })
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2024-03-01', '2024-06-30', mockIngest
    )
    const secondIds = mockIngest.mock.calls[1][3].map((t: { external_id: string }) => t.external_id)

    expect(new Set(firstIds)).toEqual(new Set(secondIds))
    expect(firstIds).toHaveLength(2)
  })

  it('returns the min/max booking date the ASPSP returned for the activation UI', async () => {
    // The min/max loop reads booking_date from the *raw* transactions (sync.ts:75-82),
    // before convertTransaction runs: so the dates need to be set here.
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [
        { transaction_amount: { amount: '100', currency: 'SEK' }, booking_date: '2026-04-15' },
        { transaction_amount: { amount: '200', currency: 'SEK' }, booking_date: '2026-02-20' },
        { transaction_amount: { amount: '300', currency: 'SEK' }, booking_date: '2026-05-10' },
      ],
      rawPages: ['{}'],
    })

    mockConvertTransaction.mockImplementation((tx: { transaction_amount: { amount: string }, booking_date: string }) => ({
      id: `tx-${tx.transaction_amount.amount}`,
      date: tx.booking_date,
      booking_date: tx.booking_date,
      amount: parseFloat(tx.transaction_amount.amount),
      currency: 'SEK',
      description: 'Test',
    }))

    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    const account = makeAccount()
    const result = await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      account,
      '2026-02-13',
      '2026-05-13',
      mockIngest
    )

    expect(result.returnedMinBookingDate).toBe('2026-02-20')
    expect(result.returnedMaxBookingDate).toBe('2026-05-10')
  })

  it('returns undefined min/max when no transactions came back', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [],
      rawPages: [],
    })

    const account = makeAccount()
    const result = await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      account,
      '2026-02-13',
      '2026-05-13',
      mockIngest
    )

    expect(result.returnedMinBookingDate).toBeUndefined()
    expect(result.returnedMaxBookingDate).toBeUndefined()
  })

  // Issue #2202: ASPSP_ERROR cannot say whether the window was too wide or the
  // bank is refusing right now, so the sync records the widest window each
  // account's bank has answered and reports a narrowed sync as narrowed.
  it('hands the accepted history width to the fetch and records the widest window the bank answered', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [],
      rawPages: ['{}'],
      requestedDateFrom: '2026-04-27',
      effectiveDateFrom: '2026-06-26',
      narrowed: true,
    })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const account = makeAccount({ accepted_history_days: 30 })
    const result = await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      account,
      '2026-04-27',
      '2026-08-19',
      mockIngest
    )

    expect(mockGetAllTransactionsWithRaw).toHaveBeenCalledWith(
      'acc-uid-1',
      '2026-04-27',
      '2026-08-19',
      undefined,
      { acceptedHistoryDays: 30 }
    )
    // 2026-06-26 .. 2026-08-19 = 54 days: wider than the 30 on record.
    expect(account.accepted_history_days).toBe(54)
    expect(result).toMatchObject({
      requestedFromDate: '2026-04-27',
      effectiveFromDate: '2026-06-26',
      historyNarrowed: true,
    })
    expect(warnSpy).toHaveBeenCalledWith(
      '[enable-banking] Bank refused the requested history window; synced a narrower one',
      expect.objectContaining({ requestedFromDate: '2026-04-27', effectiveFromDate: '2026-06-26' })
    )
    warnSpy.mockRestore()
  })

  // PH 195: the read stopped at the page cap while the bank still had pages.
  it('passes on a read the bank had not finished as truncated', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [],
      rawPages: ['{"transactions":[],"continuation_key":"k"}'],
      requestedDateFrom: '2025-10-20',
      effectiveDateFrom: '2025-10-20',
      narrowed: false,
      truncated: true,
    })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    const result = await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      makeAccount(),
      '2025-10-20',
      '2026-10-20',
      mockIngest
    )

    expect(result.truncated).toBe(true)
  })

  it('never shrinks accepted_history_days: an incremental sync keeps the wider record', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [],
      rawPages: ['{}'],
      requestedDateFrom: '2026-08-12',
      effectiveDateFrom: '2026-08-12',
      narrowed: false,
    })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    const account = makeAccount({ accepted_history_days: 90 })
    const result = await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      account,
      '2026-08-12',
      '2026-08-19',
      mockIngest
    )

    expect(account.accepted_history_days).toBe(90)
    expect(result.historyNarrowed).toBe(false)
    expect(result.effectiveFromDate).toBe('2026-08-12')
  })

  it('leaves accepted_history_days alone when the fetch reports no effective window (legacy shape)', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: [], rawPages: ['{}'] })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    const account = makeAccount()
    const result = await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      account,
      '2026-08-12',
      '2026-08-19',
      mockIngest
    )

    expect(account.accepted_history_days).toBeUndefined()
    expect(result.historyNarrowed).toBe(false)
    expect(result.effectiveFromDate).toBeUndefined()
  })

  it('passes the verified route into ingestion', async () => {
    mockResolveBankIngestRoute.mockResolvedValue({ connectionId: CONNECTION_ID, accountUid: 'eur-acc', currency: 'EUR',
      sessionId: 'session', cashAccountId: 'eur-cash', ledgerAccount: '1932', token: 'route-token' })
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [{ transaction_amount: { amount: '100', currency: 'EUR' }, booking_date: '2026-04-01' }],
      rawPages: ['{}'],
    })
    mockConvertTransaction.mockReturnValue({
      id: 'tx-1',
      date: '2026-04-01',
      booking_date: '2026-04-01',
      amount: 100,
      currency: 'EUR',
      description: 'EUR purchase',
    })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    const account = makeAccount({ uid: 'eur-acc', currency: 'EUR', ledger_account: '1932' })
    await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      account,
      '2026-02-13',
      '2026-05-13',
      mockIngest
    )

    const ingestOptions = mockIngest.mock.calls[0][4]
    expect(ingestOptions).toMatchObject({ settlementAccount: '1932', bankRoute: { cashAccountId: 'eur-cash', token: 'route-token' } })
  })

  it('skips the balance call when the stored balance is fresher than 12 hours', async () => {
    // PSD2 unattended consents allow only 4 BALANCES calls per account per
    // day; a fresh stored balance must not burn the quota on every manual sync.
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: [], rawPages: [] })

    const freshAt = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString()
    const account = makeAccount({ balance: 500, balance_updated_at: freshAt })

    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, account,
      '2026-01-01', '2026-06-01', mockIngest
    )

    expect(mockGetAccountBalance).not.toHaveBeenCalled()
    expect(account.balance).toBe(500)
    expect(account.balance_updated_at).toBe(freshAt)
  })

  it('refreshes the balance when the stored balance is older than 12 hours', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: [], rawPages: [] })
    mockGetAccountBalance.mockResolvedValue({ amount: 1234.56, referenceDate: '2026-05-31', type: 'closingBooked', available: 1100.5 })

    const staleAt = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString()
    const account = makeAccount({ balance: 500, balance_updated_at: staleAt })

    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, account,
      '2026-01-01', '2026-06-01', mockIngest
    )

    expect(mockGetAccountBalance).toHaveBeenCalledWith('acc-uid-1', undefined, 'SEK', true)
    expect(account.balance).toBe(1234.56)
    expect(account.available_balance).toBe(1100.5)
    expect(account.balance_updated_at).not.toBe(staleAt)
    expect(account.balance_reference).toEqual({ date: '2026-05-31', type: 'closingBooked' })
  })

  it('keeps the previous balance and timestamp when the bank reports no balances (null result)', async () => {
    // A 200 with zero balances used to fabricate amount 0; with balances now
    // user-facing that would pin "banken rapporterar 0 kr" for 12h.
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: [], rawPages: [] })
    mockGetAccountBalance.mockResolvedValue(null)

    const staleAt = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString()
    const reference = { date: '2026-05-01', type: 'closingBooked', fetched_at: staleAt }
    const account = makeAccount({ balance: 500, available_balance: 480, balance_updated_at: staleAt, balance_reference: reference })

    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, account,
      '2026-01-01', '2026-06-01', mockIngest
    )

    expect(mockGetAccountBalance).toHaveBeenCalledTimes(1)
    expect(account.balance).toBe(500)
    expect(account.available_balance).toBe(480)
    expect(account.balance_updated_at).toBe(staleAt)
    expect(account.balance_reference).toEqual(reference)
  })

  it('clears a stored available balance when the refresh reports none', async () => {
    // A stale available figure next to a fresh booked figure would misstate
    // what can be spent: null from the bank overwrites, never keeps.
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: [], rawPages: [] })
    mockGetAccountBalance.mockResolvedValue({ amount: 1234.56, referenceDate: null, type: 'ITBD', available: null })

    const staleAt = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString()
    const account = makeAccount({
      balance: 500, available_balance: 480, balance_updated_at: staleAt,
      balance_reference: { date: '2026-05-01', type: 'closingBooked', fetched_at: staleAt },
    })

    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, account,
      '2026-01-01', '2026-06-01', mockIngest
    )

    expect(account.balance).toBe(1234.56)
    expect(account.available_balance).toBeUndefined()
    // No day from the bank: the old day must not date the new balance.
    expect(account.balance_reference).toBeNull()
  })

  it('treats a future balance_updated_at as stale and refreshes', async () => {
    // Clock skew or bad data can store a future timestamp; its negative age
    // must not count as fresh, or refreshes would be suppressed indefinitely.
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: [], rawPages: [] })
    mockGetAccountBalance.mockResolvedValue({ amount: 1234.56, referenceDate: '2026-06-01', type: 'closingBooked', available: null })

    const futureAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    const account = makeAccount({ balance: 500, balance_updated_at: futureAt })

    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, account,
      '2026-01-01', '2026-06-01', mockIngest
    )

    expect(mockGetAccountBalance).toHaveBeenCalledWith('acc-uid-1', undefined, 'SEK', true)
    expect(account.balance).toBe(1234.56)
    expect(account.balance_updated_at).not.toBe(futureAt)
  })

  it('attempts a balance refresh when no timestamp is stored', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: [], rawPages: [] })

    const account = makeAccount() // no balance_updated_at

    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, account,
      '2026-01-01', '2026-06-01', mockIngest
    )

    // The beforeEach default rejects the call: the sync must survive that and
    // leave the timestamp unset (so the next sync tries again).
    expect(mockGetAccountBalance).toHaveBeenCalledTimes(1)
    expect(account.balance_updated_at).toBeUndefined()
  })

  it('uses the verified destination when the cached account has no ledger', async () => {
    mockGetAllTransactionsWithRaw.mockResolvedValue({
      transactions: [{ transaction_amount: { amount: '100', currency: 'SEK' }, booking_date: '2026-04-01' }],
      rawPages: ['{}'],
    })
    mockConvertTransaction.mockReturnValue({
      id: 'tx-1',
      date: '2026-04-01',
      booking_date: '2026-04-01',
      amount: 100,
      currency: 'SEK',
      description: 'SEK purchase',
    })
    mockUploadDocument.mockResolvedValue({ id: 'doc-1' })

    const account = makeAccount() // No ledger_account
    await syncAccountTransactions(
      {} as never,
      COMPANY_ID,
      USER_ID,
      CONNECTION_ID,
      account,
      '2026-02-13',
      '2026-05-13',
      mockIngest
    )

    const ingestOptions = mockIngest.mock.calls[0][4]
    expect(ingestOptions.settlementAccount).toBe('1930')
  })
})

describe('syncAccountTransactions: the person asking', () => {
  const SIGNER = { personalNumber: null, ipAddress: '203.0.113.7', userAgent: 'Mozilla/5.0 test' }
  const PSU = { 'Psu-Ip-Address': '203.0.113.7', 'Psu-User-Agent': 'Mozilla/5.0 test' }

  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveBankIngestRoute.mockImplementation(async (_db, _company, connectionId, accountUid, currency) => ({
      connectionId, accountUid, currency, sessionId: 'session', cashAccountId: 'cash', ledgerAccount: '1930', token: 'route-token',
    }))
    mockGetAllTransactionsWithRaw.mockResolvedValue({ transactions: [], rawPages: [] })
    mockGetAccountBalance.mockResolvedValue(null)
  })

  it('reads transactions and the balance with the PSU headers when a person asked', async () => {
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-07-01', '2026-10-01', mockIngest, { signer: SIGNER }
    )

    expect(mockGetAllTransactionsWithRaw).toHaveBeenCalledWith(
      'acc-uid-1', '2026-07-01', '2026-10-01', undefined, { acceptedHistoryDays: undefined, psu: PSU }
    )
    expect(mockGetAccountBalance).toHaveBeenCalledWith('acc-uid-1', PSU, 'SEK', true)
  })

  it('refreshes a fresh balance when a person asked, and not for a person the bank cannot be told of (crm#2774)', async () => {
    mockGetAccountBalance.mockResolvedValue({ amount: 1234.56, referenceDate: null, type: 'interimAvailable', available: null })
    const freshAt = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const sync = async (signer: typeof SIGNER | { personalNumber: null; ipAddress: string; userAgent: null }) => {
      const account = makeAccount({ balance: 500, balance_updated_at: freshAt })
      await syncAccountTransactions(
        {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, account,
        '2026-07-01', '2026-10-01', mockIngest, { signer }
      )
      return account
    }

    expect((await sync(SIGNER)).balance).toBe(1234.56)
    // A bank that refuses the headers is not read again without them: no background read is due.
    expect(mockGetAccountBalance.mock.calls).toEqual([['acc-uid-1', PSU, 'SEK', false]])

    // Without the headers the read is a background one and counts against the four a day.
    expect((await sync({ ...SIGNER, userAgent: null })).balance).toBe(500)
    expect(mockGetAccountBalance).toHaveBeenCalledTimes(1)
  })

  it('reads in the background without a person (the cron, the agent)', async () => {
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-07-01', '2026-10-01', mockIngest
    )

    expect(mockGetAllTransactionsWithRaw.mock.calls[0][4]).not.toHaveProperty('psu')
    expect(mockGetAccountBalance.mock.calls[0][1]).toBeUndefined()
  })

  it('reads in the background when the person cannot be named in full', async () => {
    await syncAccountTransactions(
      {} as never, COMPANY_ID, USER_ID, CONNECTION_ID, makeAccount(),
      '2026-07-01', '2026-10-01', mockIngest, { signer: { ...SIGNER, userAgent: null } }
    )

    expect(mockGetAllTransactionsWithRaw.mock.calls[0][4]).not.toHaveProperty('psu')
  })
})

describe('bookedDateOf (crm#1767)', () => {
  it('books a dated entry unless the bank marks it as not booked', () => {
    expect(bookedDateOf({ booking_date: ' 2026-11-02 ' })).toBe('2026-11-02')
    expect(bookedDateOf({ status: 'OTHR', booking_date: '2026-11-02' })).toBe('2026-11-02')
    expect(bookedDateOf({ status: 'PDNG', booking_date: '2026-11-02' })).toBeNull()
    expect(bookedDateOf({ status: 'RJCT', transaction_date: '2026-11-02' })).toBeNull()
  })

  it('books an entry the bank marks BOOK without a booking_date on its value_date, else its transaction_date', () => {
    expect(bookedDateOf({ status: 'BOOK', value_date: '2026-11-04', transaction_date: '2026-11-03' })).toBe('2026-11-04')
    expect(bookedDateOf({ status: 'BOOK', transaction_date: '2026-11-03' })).toBe('2026-11-03')
    expect(bookedDateOf({ status: ' book ', value_date: '', transaction_date: '2026-11-03' })).toBe('2026-11-03')
    expect(bookedDateOf({ status: 'BOOK' })).toBeNull()
  })

  it('dates a booking time with an offset on the Swedish day it fell on', () => {
    expect(bookedDateOf({ booking_date: '2026-08-31T22:01:00Z' })).toBe('2026-09-01')
    expect(bookedDateOf({ booking_date: '2026-11-16T00:01:00+01:00' })).toBe('2026-11-16')
    expect(bookedDateOf({ status: 'BOOK', value_date: '2026-11-15T23:30:00Z' })).toBe('2026-11-16')
  })

  it('keeps an undated entry without that status out', () => {
    expect(bookedDateOf({ value_date: '2026-11-04' })).toBeNull()
    expect(bookedDateOf({ status: 'OTHR', transaction_date: '2026-11-03' })).toBeNull()
    expect(bookedDateOf({ booking_date: null, value_date: null, transaction_date: null })).toBeNull()
  })
})

describe('notBookedReasons (PH 221)', () => {
  it('counts by status and the dates present, and never logs a status the bank made up verbatim', () => {
    expect(notBookedReasons([
      { status: ' book ', value_date: '2026-10-31' },
      { status: 'PDNG', booking_date: '2026-11-05', value_date: '2026-11-05', transaction_date: '2026-11-04' },
      { status: 'weird-status-123', booking_date: '' },
      {},
    ])).toEqual({
      'BOOK/value_date': 1,
      'PDNG/booking_date+value_date+transaction_date': 1,
      'OTHER/no_dates': 1,
      'NONE/no_dates': 1,
    })
  })
})
