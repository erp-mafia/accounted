import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AisBalances, NormalizedBankTransaction } from '@accounted/connect-contract'
import { buildStableExternalIds } from '@/lib/transactions/external-id'
import type { BankIngestRoute, IngestOptions } from '@/types'

const mocks = vi.hoisted(() => ({ upload: vi.fn(), ingest: vi.fn(), arrival: vi.fn(), log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ createLogger: () => mocks.log }))
vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: (...a: unknown[]) => mocks.upload(...a) }))
vi.mock('../page-arrival', () => ({ recordBankFeedPageArrival: (...a: unknown[]) => mocks.arrival(...a) }))
vi.mock('@/lib/transactions/ingest', () => ({ ingestTransactions: (...a: unknown[]) => mocks.ingest(...a) }))

import { BANK_FEED_NOT_FOUND, BankFeedRefusedError, ConsentOverError, type BankFeedConnect } from '../connect'
import { accountDedupScope, enrichmentOf, mapBankFeedRows, syncOpenPaymentsAccount, type BankFeedAccount } from '../sync'

const PARTY = { orgNumber: '5595386219', accountContext: 'corporate' as const, bic: 'SWEDSESS', personalNumber: null, psuIpAddress: null, psuUserAgent: null, affiliatedAspspId: null }
const ROUTE: BankIngestRoute = { connectionId: 'conn-1', sessionId: 'consent-1', accountUid: 'ACC003', cashAccountId: 'cash-1', ledgerAccount: '1930', currency: 'SEK', token: 't', aggregator: 'open_payments', bic: 'SWEDSESS' }

const row = (overrides: Partial<NormalizedBankTransaction> = {}): NormalizedBankTransaction => ({
  booking_date: '2026-10-01', amount: -125.5, currency: 'SEK', description: 'Kortköp ICA', counterparty_name: 'ICA Maxi',
  counterparty_account: null, reference: null, merchant_category_code: '5411', bank_transaction_code: 'PMNT/CCRD', proprietary_bank_transaction_code: null,
  ...overrides,
})

function page(rows: NormalizedBankTransaction[], extra: Record<string, unknown> = {}) {
  return { transactions: rows, raw_pages: ['{"page":1}'], skipped_pending: 0, returned_min_booking_date: '2026-10-01', returned_max_booking_date: '2026-10-01', effective_date_from: null, pages: 1, ...extra }
}

function fakeConnect(overrides: Partial<BankFeedConnect> = {}): BankFeedConnect {
  return {
    banks: vi.fn(), bank: vi.fn(), createConsent: vi.fn(), startConsentSigning: vi.fn(), pollConsentSigning: vi.fn(), consentStatus: vi.fn(),
    accounts: vi.fn(), balances: vi.fn().mockResolvedValue({ booked: 1000, available: 900 }),
    syncTransactions: vi.fn().mockResolvedValue(page([row()])), revokeConsent: vi.fn(),
    ...overrides,
  } as unknown as BankFeedConnect
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.upload.mockResolvedValue({ id: 'doc-1' })
  mocks.ingest.mockResolvedValue({ imported: 1, duplicates: 0, errors: 0, reconciled: 0, auto_categorized: 0, auto_matched_invoices: 0, transaction_ids: ['tx-1'] })
})

describe('mapBankFeedRows', () => {
  const account: BankFeedAccount = { uid: 'ACC003', currency: 'SEK', iban: 'SE80 5000 0000 0521 3123 4567' }

  it('mints the same eb external ids Enable Banking would, scoped by dedup_scope, else the IBAN, else the uid', () => {
    expect(accountDedupScope({ uid: 'u', iban: 'SE80 5000', dedup_scope: 'legacy' })).toBe('legacy')
    expect(accountDedupScope({ uid: 'u', iban: 'se80 5000 0000' })).toBe('SE8050000000')
    expect(accountDedupScope({ uid: 'u', iban: null })).toBe('u')
    const rows = [row(), row({ amount: -125.5 }), row({ booking_date: '2026-10-02', amount: 10 })]
    const mapped = mapBankFeedRows({ rows, account, connectionId: 'conn-1', archivedPageIds: ['doc-1'] })
    expect(mapped.rows.map((r) => r.external_id)).toEqual(buildStableExternalIds('eb', 'SE8050000000052131234567', rows.map((r) => ({ date: r.booking_date, amount: r.amount }))))
    expect(mapped.scope).toBe('SE8050000000052131234567')
    expect(mapped.minBookingDate).toBe('2026-10-01')
    expect(mapped.maxBookingDate).toBe('2026-10-02')
  })

  it('drops a bank entry the response served twice and keeps equal payments the bank tells apart (crm#1295)', () => {
    const swish = (id: string, description: string) => row({ booking_date: '2026-06-15', amount: 250, description, provider_transaction_id: id })
    const rows = [swish('T-1', 'Swish ref-1'), swish('T-2', 'Swish'), swish('T-1', 'Swish ref-1'), swish('T-3', 'Swish')]
    const mapped = mapBankFeedRows({ rows, account, connectionId: 'conn-1', archivedPageIds: ['doc-1'] })
    expect(mapped.repeatsDropped).toBe(1)
    expect(mapped.rows.map((r) => r.provider_transaction_id)).toEqual(['T-1', 'T-2', 'T-3'])
    expect(mapped.rows.map((r) => r.external_id)).toEqual(buildStableExternalIds('eb', 'SE8050000000052131234567',
      [rows[0], rows[1], rows[3]].map((r) => ({ date: r.booking_date, amount: r.amount }))))
  })

  it('carries what Open Payments reports: source, value date, end-to-end id, provider id, counterparty IBAN, the archived page', () => {
    const [mapped] = mapBankFeedRows({
      rows: [row({ value_date: '2026-10-02', end_to_end_id: 'E2E-1', provider_transaction_id: 'T-1', counterparty_iban: 'se45 5000 0000 0583 9825 7466', counterparty_account: '123456789', raw_page_index: 0, reference: '4711000000009' })],
      account, connectionId: 'conn-1', archivedPageIds: ['doc-1'],
    }).rows
    expect(mapped).toMatchObject({
      import_source: 'open_payments', bank_connection_id: 'conn-1', value_date: '2026-10-02', end_to_end_id: 'E2E-1', provider_transaction_id: 'T-1',
      counterparty_iban: 'SE4550000000058398257466', counterparty_account: '123456789', raw_document_id: 'doc-1', reference: '4711000000009',
      mcc_code: 5411, merchant_name: 'ICA Maxi', bank_transaction_code: 'PMNT/CCRD', currency: 'SEK',
    })
  })

  it('carries the daily enrichment: organisationsnummer, the instructed amount and currency of a foreign purchase with the bank\'s rate on a SEK account, the balance after, the enriched flag', () => {
    const [enriched, plain] = mapBankFeedRows({
      rows: [
        row({ counterparty_org_number: '5560160680', instructed_amount: -11.9, instructed_currency: 'eur', exchange_rate: 11.26, balance_after: 20500.5, is_enriched: true, parts: [{ amount: -125.5, currency: 'SEK', counterparty_name: 'ICA Maxi', counterparty_org_number: null, counterparty_account: null, reference: null, invoice_numbers: [], message: null, provider_part_id: 'P1' }] }),
        row({ instructed_amount: -125.5, instructed_currency: 'SEK', exchange_rate: 1 }),
      ],
      account, connectionId: 'conn-1', archivedPageIds: ['doc-1'],
    }).rows
    expect(enriched).toMatchObject({ counterparty_org_number: '5560160680', instructed_amount: -11.9, instructed_currency: 'EUR', exchange_rate: 11.26, balance_after: 20500.5, is_enriched: true })
    // The Bankgirot split rides the row for ingest to store (bank_transaction_parts).
    expect(enriched.parts).toEqual([{ amount: -125.5, currency: 'SEK', counterparty_name: 'ICA Maxi', counterparty_org_number: null, counterparty_account: null, reference: null, invoice_numbers: [], message: null, provider_part_id: 'P1' }])
    // In the account currency: no instructed amount, no rate, no split.
    expect(plain).toMatchObject({ counterparty_org_number: null, instructed_amount: null, instructed_currency: null, exchange_rate: null, balance_after: null, is_enriched: null, parts: null })
    // An empty split (which the contract never sends) is no split.
    expect(mapBankFeedRows({ rows: [row({ parts: [] })], account, connectionId: 'conn-1', archivedPageIds: [] }).rows[0]!.parts).toBeNull()
    // A row an older service sends without the fields maps to nulls.
    expect(mapBankFeedRows({ rows: [row()], account, connectionId: 'conn-1', archivedPageIds: [] }).rows[0]).toMatchObject({ counterparty_org_number: null, instructed_amount: null, is_enriched: null })
  })

  it('keeps exchange_rate for the Riksbanken SEK rate on a foreign-currency account: the bank\'s rate into EUR is not stored there', () => {
    const [mapped] = mapBankFeedRows({
      rows: [row({ currency: 'EUR', amount: -40, instructed_amount: -44.1, instructed_currency: 'USD', exchange_rate: 0.907 })],
      account: { uid: 'EUR1', currency: 'EUR', iban: null }, connectionId: 'conn-1', archivedPageIds: [],
    }).rows
    expect(mapped).toMatchObject({ currency: 'EUR', instructed_amount: -44.1, instructed_currency: 'USD', exchange_rate: null })
  })

  it('reads an IBAN-shaped counterparty account as the IBAN, and links no page when the index is unknown', () => {
    const [mapped] = mapBankFeedRows({
      rows: [row({ counterparty_account: 'SE45 5000 0000 0583 9825 7466', end_to_end_id: null })],
      account, connectionId: 'conn-1', archivedPageIds: ['doc-1'],
    }).rows
    expect(mapped.counterparty_iban).toBe('SE4550000000058398257466')
    expect(mapped.counterparty_account).toBeNull()
    expect(mapped.raw_document_id).toBeNull()
    expect(mapped.end_to_end_id).toBeNull()
  })

  it('counts the rows that name no page of the response, and not a row whose page the archive lost', () => {
    const mapped = mapBankFeedRows({
      rows: [row({ raw_page_index: 0 }), row({ booking_date: '2026-10-02' }), row({ booking_date: '2026-10-03', raw_page_index: 2 }), row({ booking_date: '2026-10-04', raw_page_index: 1 })],
      account, connectionId: 'conn-1', archivedPageIds: ['doc-1', null],
    })
    expect(mapped.rows.map((r) => r.raw_document_id)).toEqual(['doc-1', null, null, null])
    expect(mapped.rowsWithoutPage).toBe(2)
  })

  it('titles a row whose only text is the structured remittance with it, as Enable Banking did, not "Okänd transaktion"', () => {
    // The shape the service returns for Swedbank's monthly fee and interest
    // rows: no message, no counterparty, the text in the structured remittance.
    const swedbank = (reference: string) => row({ description: 'Okänd transaktion', counterparty_name: null, reference, merchant_category_code: null, bank_transaction_code: null })
    const mapped = mapBankFeedRows({
      rows: [swedbank('Pris banktjänster enligt faktura'), swedbank('Utlåningsränta')],
      account, connectionId: 'conn-1', archivedPageIds: [],
    }).rows
    expect(mapped.map((r) => r.description)).toEqual(['Pris banktjänster enligt faktura', 'Utlåningsränta'])
    expect(mapped.map((r) => r.reference)).toEqual(['Pris banktjänster enligt faktura', 'Utlåningsränta'])
    expect(mapped.map((r) => r.was_placeholder_titled)).toEqual([true, true])
  })

  it('keeps the bank message and the counterparty name ahead of the structured remittance, and the placeholder when the bank sent no text', () => {
    const mapped = mapBankFeedRows({
      rows: [
        row({ description: 'Kortköp ICA', reference: '4711000000009' }),
        row({ booking_date: '2026-10-02', description: '', counterparty_name: 'ICA Maxi', reference: '4711000000009' }),
        row({ booking_date: '2026-10-03', description: 'Okänd transaktion', counterparty_name: null, reference: '  ' }),
        row({ booking_date: '2026-10-04', description: 'Okänd transaktion', counterparty_name: null, reference: null }),
        row({ booking_date: '2026-10-05', description: 'Okänd transaktion', counterparty_name: '  ', reference: 'Sparränta' }),
      ],
      account, connectionId: 'conn-1', archivedPageIds: [],
    }).rows
    expect(mapped.map((r) => r.description)).toEqual(['Kortköp ICA', 'ICA Maxi', 'Okänd transaktion', 'Okänd transaktion', 'Sparränta'])
    // Only the row whose title changed from the placeholder says so.
    expect(mapped.map((r) => r.was_placeholder_titled === true)).toEqual([false, false, false, false, true])
  })
})

describe('syncOpenPaymentsAccount', () => {
  const account = (): BankFeedAccount => ({ uid: 'ACC003', currency: 'SEK', iban: 'SE8050000000052131234567', usage: 'ORGA' })

  it('asks the service for the window, archives every page, ingests with the route and refreshes a stale balance', async () => {
    const connect = fakeConnect()
    const acc = account()
    const result = await syncOpenPaymentsAccount({} as never, {
      companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: acc, fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect, now: Date.parse('2026-10-12T10:00:00Z'),
    })
    expect(connect.syncTransactions).toHaveBeenCalledWith('co-1', { party: PARTY, consentId: 'consent-1', accountUid: 'ACC003', accountCurrency: 'SEK', accountUsage: 'ORGA', dateFrom: '2026-09-01', dateTo: '2026-10-12' })
    expect(mocks.upload).toHaveBeenCalledTimes(1)
    expect((mocks.upload.mock.calls[0] as unknown[])[3]).toMatchObject({ name: expect.stringMatching(/^psd2-response_conn-1_ACC003_.*_p1\.json$/), type: 'application/json' })
    const [, companyId, userId, rows, options] = mocks.ingest.mock.calls[0] as [unknown, string, string, Array<{ import_source: string; raw_document_id: string | null }>, { bankRoute: BankIngestRoute; settlementAccount: string }]
    expect([companyId, userId]).toEqual(['co-1', 'user-1'])
    expect(rows[0]).toMatchObject({ import_source: 'open_payments', bank_connection_id: 'conn-1' })
    expect(options).toMatchObject({ bankRoute: ROUTE, settlementAccount: '1930' })
    expect(connect.balances).toHaveBeenCalledWith('co-1', { party: PARTY, consentId: 'consent-1', accountUid: 'ACC003' })
    expect(acc).toMatchObject({ dedup_scope: 'SE8050000000052131234567', balance: 1000, available_balance: 900, balance_updated_at: '2026-10-12T10:00:00.000Z' })
    expect(result).toMatchObject({ imported: 1, duplicates: 0, errors: 0, transactionIds: ['tx-1'], returnedMinBookingDate: '2026-10-01', requestedFromDate: '2026-09-01', historyNarrowed: false, truncated: false })
  })

  it("leaves Nordea's card holds out before the ids are built, should Connect let one through (crm#2076)", async () => {
    const hold = row({ amount: -129, description: 'Reservation Kortköp FACEBK *7K4XZ2PQ9M' })
    const purchase = row({ amount: -129, description: 'Kortköp 261119 KAFFEROSTERIET' })
    const readAt = async (bankName: string) => {
      mocks.ingest.mockClear()
      await syncOpenPaymentsAccount({} as never, {
        companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12',
        bankRoute: ROUTE, party: PARTY, bankName, connect: fakeConnect({ syncTransactions: vi.fn().mockResolvedValue(page([hold, purchase])) }),
      })
      return mocks.ingest.mock.calls[0][3] as Array<{ description: string; external_id: string }>
    }

    const nordea = await readAt('Nordea')
    expect(nordea.map((r) => r.description)).toEqual(['Kortköp 261119 KAFFEROSTERIET'])
    // The purchase takes the index the hold would have taken.
    expect(nordea[0].external_id).toMatch(/_0$/)
    expect((await readAt('Swedbank')).map((r) => r.description)).toEqual(['Reservation Kortköp FACEBK *7K4XZ2PQ9M', 'Kortköp 261119 KAFFEROSTERIET'])
  })

  it("keeps a Nordea payment whose payer's message starts with the word: only a card purchase is held", async () => {
    const incoming = row({ amount: 3126, description: 'Reservation no 1000001' })
    mocks.ingest.mockClear()
    await syncOpenPaymentsAccount({} as never, {
      companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12',
      bankRoute: ROUTE, party: PARTY, bankName: 'Nordea', connect: fakeConnect({ syncTransactions: vi.fn().mockResolvedValue(page([incoming])) }),
    })
    const [, , , rows, options] = mocks.ingest.mock.calls[0] as [unknown, string, string, Array<{ description: string; amount: number }>, IngestOptions]
    expect(rows.map((r) => [r.description, r.amount])).toEqual([['Reservation no 1000001', 3126]])
    expect(options.isNotBooked?.('Reservation no 1000001')).toBe(false)
  })

  it("tells ingest how the bank's card holds read, so a hold stored before never takes a purchase (crm#2076)", async () => {
    const isNotBookedAt = async (bankName?: string) => {
      mocks.ingest.mockClear()
      await syncOpenPaymentsAccount({} as never, {
        companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12',
        bankRoute: ROUTE, party: PARTY, connect: fakeConnect(), ...(bankName === undefined ? {} : { bankName }),
      })
      return (mocks.ingest.mock.calls[0][4] as IngestOptions).isNotBooked
    }

    const nordea = await isNotBookedAt('Nordea')
    expect(nordea?.('Reservation Kortköp FACEBK *7K4XZ2PQ9M')).toBe(true)
    expect(nordea?.('Kortköp 261119 KAFFEROSTERIET')).toBe(false)
    expect((await isNotBookedAt('Swedbank'))?.('Reservation Kortköp FACEBK *7K4XZ2PQ9M')).toBe(false)
    expect(await isNotBookedAt()).toBeUndefined()
  })

  it('records each archived page as a bank_feed arrival, and none for a page the archive lost', async () => {
    mocks.upload.mockResolvedValueOnce({ id: 'doc-1' }).mockRejectedValueOnce(new Error('storage down'))
    const connect = fakeConnect({ syncTransactions: vi.fn().mockResolvedValue(page([row()], { raw_pages: ['{"page":1}', '{"page":2}'] })) })
    await syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect })
    expect(mocks.arrival).toHaveBeenCalledTimes(1)
    expect(mocks.arrival).toHaveBeenCalledWith({}, {
      companyId: 'co-1', userId: 'user-1', documentId: 'doc-1', connectionId: 'conn-1', accountUid: 'ACC003', page: 1, aggregator: 'open_payments',
    })
  })

  it('links rows to the page they arrived in, and to nothing when the archive failed', async () => {
    mocks.upload.mockRejectedValueOnce(new Error('storage down'))
    const connect = fakeConnect({ syncTransactions: vi.fn().mockResolvedValue(page([row({ raw_page_index: 0 })])) })
    await syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect })
    const rows = (mocks.ingest.mock.calls[0] as unknown[])[3] as Array<{ raw_document_id: string | null }>
    expect(rows[0].raw_document_id).toBeNull()
    // Those rows keep no BFL 7 kap evidence, for good: an error that reaches error tracking.
    expect(mocks.log.error).toHaveBeenCalledWith('raw bank response page not archived', expect.any(Error), expect.objectContaining({ connectionId: 'conn-1', companyId: 'co-1', page: 1 }))
  })

  // #87: Connect sent Open Payments rows without raw_page_index; the field is
  // optional on the wire, so every row was stored unlinked without a word.
  it('logs one error when the service sends rows that name no page of the response, and none when every row names its page', async () => {
    const unpaged = fakeConnect({ syncTransactions: vi.fn().mockResolvedValue(page([row(), row({ booking_date: '2026-10-02' }), row({ booking_date: '2026-10-03', raw_page_index: 0 })])) })
    await syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect: unpaged })
    expect(mocks.log.error).toHaveBeenCalledTimes(1)
    expect(mocks.log.error).toHaveBeenCalledWith(expect.stringContaining('without a link to the raw bank page'), { connectionId: 'conn-1', companyId: 'co-1', accountUid: 'ACC003', rowsWithoutPage: 2, rows: 3, pages: 1 })
    // The sync itself goes on: the rows are booked, only the link is missing.
    expect(mocks.ingest).toHaveBeenCalledTimes(1)

    mocks.log.error.mockClear()
    const paged = fakeConnect({ syncTransactions: vi.fn().mockResolvedValue(page([row({ raw_page_index: 0 }), row({ booking_date: '2026-10-02', raw_page_index: 0 })])) })
    await syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect: paged })
    expect(mocks.log.error).not.toHaveBeenCalled()
  })

  it('keeps a fresh balance, forwards the ingest options, and reports a truncated or narrowed window', async () => {
    const connect = fakeConnect({ syncTransactions: vi.fn().mockResolvedValue(page([row()], { truncated: true, effective_date_from: '2026-09-15' })) })
    const acc = { ...account(), balance: 5, balance_updated_at: new Date().toISOString() }
    const result = await syncOpenPaymentsAccount({} as never, {
      companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: acc, fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect,
      options: { skipAutoCategorization: true, rawInsertOnly: true },
    })
    expect(connect.balances).not.toHaveBeenCalled()
    expect(acc.balance).toBe(5)
    expect((mocks.ingest.mock.calls[0] as unknown[])[4]).toMatchObject({ skipAutoCategorization: true, rawInsertOnly: true })
    expect(result).toMatchObject({ truncated: true, historyNarrowed: true, effectiveFromDate: '2026-09-15' })
  })

  it('reads the balance when a person asked, however fresh the stored one is (crm#2774)', async () => {
    const connect = fakeConnect()
    const acc = { ...account(), balance: 5, balance_updated_at: new Date().toISOString() }
    await syncOpenPaymentsAccount({} as never, {
      companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: acc, fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE,
      party: { ...PARTY, psuIpAddress: '203.0.113.7' }, connect,
    })
    expect(connect.balances).toHaveBeenCalledTimes(1)
    expect(acc.balance).toBe(1000)
  })

  it('fails the sync when rows were rejected, keeping the cursor for a retry', async () => {
    mocks.ingest.mockResolvedValueOnce({ imported: 0, duplicates: 0, errors: 1, first_error: { code: 'PT409', message: 'route changed' }, transaction_ids: [] })
    await expect(syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect: fakeConnect() }))
      .rejects.toMatchObject({ code: 'PT409', message: expect.stringContaining('route changed') })
  })

  it('tells the caller what ingest stored before a check that fails the account, so those rows are announced', async () => {
    // Rows ingest rejected beside stored ones, and a consent that ended on the
    // balance read after them: both throw after the rows are in the inbox.
    const input = (connect: BankFeedConnect, onStored: (ids: readonly string[]) => void) => ({
      companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect, onStored,
    })
    const rejected = vi.fn()
    mocks.ingest.mockResolvedValueOnce({ imported: 1, duplicates: 0, errors: 1, first_error: { code: '23505', message: 'duplicate' }, transaction_ids: ['tx-9'] })
    await expect(syncOpenPaymentsAccount({} as never, input(fakeConnect(), rejected))).rejects.toMatchObject({ code: '23505' })
    expect(rejected).toHaveBeenCalledWith(['tx-9'])

    const ended = vi.fn()
    await expect(syncOpenPaymentsAccount({} as never, input(fakeConnect({ balances: vi.fn().mockRejectedValue(new ConsentOverError('over')) }), ended)))
      .rejects.toBeInstanceOf(ConsentOverError)
    expect(ended).toHaveBeenCalledWith(['tx-1'])
  })

  it('reports the rows ingest set aside as another currency, and the rest of the sync stands (crm#1767)', async () => {
    const connect = fakeConnect({ syncTransactions: vi.fn().mockResolvedValue(page([row(), row({ currency: 'USD', amount: -10 })])) })
    mocks.ingest.mockResolvedValueOnce({ imported: 1, duplicates: 0, errors: 0, reconciled: 0, auto_categorized: 0, auto_matched_invoices: 0, transaction_ids: ['tx-1'], other_currency: { USD: 1 } })
    const result = await syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect })
    expect(result).toMatchObject({ imported: 1, errors: 0, otherCurrency: 1 })
    const plain = await syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect: fakeConnect() })
    expect(plain).not.toHaveProperty('otherCurrency')
  })

  it('takes the available balance when the bank reports no booked one, as Enable Banking does, and keeps the old figure when it reports neither', async () => {
    const now = Date.parse('2026-12-01T15:31:00Z')
    const run = (connect: BankFeedConnect, acc: BankFeedAccount) => syncOpenPaymentsAccount({} as never, {
      companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: acc, fromDate: '2026-11-25', toDate: '2026-12-01', bankRoute: ROUTE, party: PARTY, connect, now,
    })
    const stale = () => ({ ...account(), balance: 100, available_balance: 100, balance_updated_at: '2026-11-26T09:41:03.637Z' })

    const onlyAvailable = stale()
    await run(fakeConnect({ balances: vi.fn().mockResolvedValue({ booked: null, available: 2500.5 }) }), onlyAvailable)
    expect(onlyAvailable).toMatchObject({ balance: 2500.5, available_balance: 2500.5, balance_updated_at: '2026-12-01T15:31:00.000Z' })

    const neither = stale()
    await run(fakeConnect({ balances: vi.fn().mockResolvedValue({ booked: null, available: null }) }), neither)
    expect(neither).toMatchObject({ balance: 100, available_balance: 100, balance_updated_at: '2026-11-26T09:41:03.637Z' })

    // A booked balance of zero is a balance: the available figure never replaces it.
    const empty = stale()
    await run(fakeConnect({ balances: vi.fn().mockResolvedValue({ booked: 0, available: 500 }) }), empty)
    expect(empty).toMatchObject({ balance: 0, available_balance: 500, balance_updated_at: '2026-12-01T15:31:00.000Z' })

    const onlyBooked = { ...account(), balance_updated_at: '2026-11-26T09:41:03.637Z' }
    await run(fakeConnect({ balances: vi.fn().mockResolvedValue({ booked: 750, available: null }) }), onlyBooked)
    expect(onlyBooked).toMatchObject({ balance: 750, balance_updated_at: '2026-12-01T15:31:00.000Z' })
    expect(onlyBooked.available_balance).toBeUndefined()
  })

  it('keeps the day and type the bank gave with the booked balance, and none with a balance that came without', async () => {
    const run = (balances: AisBalances, acc: BankFeedAccount) => syncOpenPaymentsAccount({} as never, {
      companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: acc, fromDate: '2026-11-25', toDate: '2026-12-01', bankRoute: ROUTE, party: PARTY,
      connect: fakeConnect({ balances: vi.fn().mockResolvedValue(balances) }), now: Date.parse('2026-12-01T21:18:00Z'),
    })
    // Read late in the evening, the booked balance is still the close of the day before.
    const closed = account()
    await run({ booked: 1000, available: 850, bookedReference: { date: '2026-11-30', type: 'closingBooked' } }, closed)
    expect(closed).toMatchObject({ balance: 1000, balance_updated_at: '2026-12-01T21:18:00.000Z', balance_reference: { date: '2026-11-30', type: 'closingBooked' } })

    // Replaced with the balance, never kept: a service that does not say, a
    // bank that names no day, the available balance taken for want of a booked one.
    const unnamed: AisBalances[] = [
      { booked: 750, available: 700 },
      { booked: 750, available: 700, bookedReference: null },
      { booked: null, available: 750, bookedReference: { date: '2026-11-30', type: 'closingBooked' } },
    ]
    for (const balances of unnamed) {
      const acc: BankFeedAccount = { ...account(), balance: 5, balance_updated_at: '2026-11-26T09:41:03.637Z', balance_reference: { date: '2026-11-25', type: 'closingBooked' } }
      await run(balances, acc)
      expect(acc).toMatchObject({ balance: 750, balance_reference: null })
    }
  })

  it('lets a consent that is over fail the sync even from the balance read, and swallows any other balance failure', async () => {
    const over = fakeConnect({ balances: vi.fn().mockRejectedValue(new ConsentOverError('over')) })
    await expect(syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect: over }))
      .rejects.toBeInstanceOf(ConsentOverError)
    const flaky = fakeConnect({ balances: vi.fn().mockRejectedValue(new Error('timeout')) })
    const acc = account()
    await expect(syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: acc, fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect: flaky })).resolves.toMatchObject({ imported: 1 })
    expect(acc.balance).toBeUndefined()
    // A balance read answered 404 just after the same account's transactions
    // were read is no sign the bank lost the account: the sync stands, so the
    // feed never asks for a renewal on it.
    const unknown = fakeConnect({ balances: vi.fn().mockRejectedValue(new BankFeedRefusedError('not found', { code: BANK_FEED_NOT_FOUND, status: 404 })) })
    await expect(syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect: unknown })).resolves.toMatchObject({ imported: 1 })
  })

  it('hands back what the service says about the bank\'s enrichment, and how many stored rows the re-read updated', async () => {
    const connect = fakeConnect({ syncTransactions: vi.fn().mockResolvedValue(page([row()], { enrichment: { last_enriched_at: '2026-10-12T04:05:00Z', window_enriched: true } })) })
    mocks.ingest.mockResolvedValueOnce({ imported: 0, duplicates: 1, errors: 0, reconciled: 0, auto_categorized: 0, auto_matched_invoices: 0, transaction_ids: [], enriched_updated: 1 })
    const result = await syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-10-05', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect })
    expect(result).toMatchObject({ duplicates: 1, enrichedUpdated: 1, enrichment: { lastEnrichedAt: '2026-10-12T04:05:00Z', windowEnriched: true } })
    // The request did not ask: the facts came anyway and are kept. Asking is the runner's call (feed.ts), forwarded as the contract's include_enrichment.
    expect((connect.syncTransactions as ReturnType<typeof vi.fn>).mock.calls[0][1]).not.toHaveProperty('include_enrichment')
    const asking = fakeConnect()
    await syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-10-05', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect: asking, includeEnrichment: true })
    expect(asking.syncTransactions).toHaveBeenCalledWith('co-1', expect.objectContaining({ accountUid: 'ACC003', include_enrichment: true }))
    expect(enrichmentOf({ last_enriched_at: null, window_enriched: false })).toEqual({ lastEnrichedAt: null, windowEnriched: false })
    expect(enrichmentOf(null)).toBeNull()
    expect(enrichmentOf(undefined)).toBeNull()
    // An older service (no enrichment, no counter): null and zero.
    const older = await syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-10-05', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect: fakeConnect() })
    expect(older).toMatchObject({ enrichment: null, enrichedUpdated: 0 })
  })

  it('propagates the typed errors of the transactions read untouched', async () => {
    const connect = fakeConnect({ syncTransactions: vi.fn().mockRejectedValue(new ConsentOverError('gone')) })
    await expect(syncOpenPaymentsAccount({} as never, { companyId: 'co-1', userId: 'user-1', connectionId: 'conn-1', account: account(), fromDate: '2026-09-01', toDate: '2026-10-12', bankRoute: ROUTE, party: PARTY, connect }))
      .rejects.toBeInstanceOf(ConsentOverError)
    expect(mocks.ingest).not.toHaveBeenCalled()
  })
})
