/**
 * A bank-feed row the feed titled "Okänd transaktion" before it took the
 * title from the bank's structured remittance (Swedbank's monthly fee,
 * interest). The copy stored then keeps the placeholder as its original
 * description, which the dedup bridge compares, while every re-read now
 * carries the bank's text. The re-read must still pair with that copy on
 * every path that pairs by text, or it is stored a second time. These run the
 * real mapper (mapBankFeedRows) and the real pipeline (ingestTransactions:
 * rekeyIncomingExternalIds, decideIngestRow) against in-memory tables.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { NormalizedBankTransaction } from '@accounted/connect-contract'
import { ingestTransactions } from '../ingest'
import { previewIngestDedup } from '../dedup-preview'
import { FALLBACK_DESCRIPTION } from '../external-id'
import { mapBankFeedRows, type BankFeedAccount } from '@/lib/bank-feed/sync'
import type { RawTransaction } from '@/types'
import { createIngestFakeDb, FAKE_COMPANY_ID, type IngestFakeDb } from '@/tests/ingest-fake-db'

vi.mock('@/lib/bookkeeping/mapping-engine', () => ({
  evaluateMappingRules: vi.fn().mockResolvedValue({ confidence: 0, requires_review: true }),
}))
vi.mock('@/lib/bookkeeping/transaction-entries', () => ({
  createTransactionJournalEntry: vi.fn(),
}))
vi.mock('@/lib/invoices/invoice-matching', () => ({
  loadInvoiceMatchPool: vi.fn().mockResolvedValue({ invoices: [] }),
  bestInvoiceMatch: vi.fn().mockReturnValue(null),
}))
vi.mock('@/lib/currency/riksbanken', () => ({
  fetchExchangeRate: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/invoices/rot-rut-payout-candidates', () => ({
  loadOpenRotRutPayoutRequests: vi.fn().mockResolvedValue([]),
}))

const account: BankFeedAccount = { uid: 'ACC001', currency: 'SEK', iban: 'SE45 8000 0000 0000 0000 0001' }
const CONNECTION = 'bc-swedbank'

/** A row as the service sends it. */
const bankRow = (overrides: Partial<NormalizedBankTransaction>): NormalizedBankTransaction => ({
  booking_date: '2026-11-15', amount: -50, currency: 'SEK', description: 'Kortköp ICA', counterparty_name: null,
  counterparty_account: null, reference: null, merchant_category_code: null, bank_transaction_code: null,
  proprietary_bank_transaction_code: null,
  ...overrides,
})
/** Swedbank's monthly fee: no message, no counterparty, the text in the structured remittance. */
const bankFee = (overrides: Partial<NormalizedBankTransaction> = {}) =>
  bankRow({ description: FALLBACK_DESCRIPTION, reference: 'Pris banktjänster enligt faktura', ...overrides })

/** One read, as the sync maps it today. */
const read = (rows: NormalizedBankTransaction[]): RawTransaction[] =>
  mapBankFeedRows({ rows, account, connectionId: CONNECTION, archivedPageIds: [] }).rows

/** One read as the sync mapped it before the remittance titled a row: the placeholder. */
const readBeforeRemittanceTitle = (rows: NormalizedBankTransaction[]): RawTransaction[] =>
  read(rows).map(({ was_placeholder_titled: wasPlaceholder, ...row }) =>
    wasPlaceholder ? { ...row, description: FALLBACK_DESCRIPTION } : row)

const ingest = (db: IngestFakeDb, rows: RawTransaction[]) =>
  ingestTransactions(db.supabase as never, FAKE_COMPANY_ID, 'user-1', rows)

beforeEach(() => {
  vi.clearAllMocks()
})

describe('a re-read titled from the structured remittance, stored earlier as "Okänd transaktion"', () => {
  it('titles the re-read with the bank text and marks that it was the placeholder before', () => {
    const [fee, card] = read([bankFee(), bankRow({ booking_date: '2026-11-16' })])
    expect(fee).toMatchObject({ description: 'Pris banktjänster enligt faktura', was_placeholder_titled: true })
    expect(card.description).toBe('Kortköp ICA')
    expect(card).not.toHaveProperty('was_placeholder_titled')
  })

  it('pairs a re-dated entry with its stored placeholder copy by the bank id', async () => {
    const db = createIngestFakeDb()
    const card = bankRow({ provider_transaction_id: 'card-1', amount: -129 })
    expect((await ingest(db, readBeforeRemittanceTitle([card, bankFee({ provider_transaction_id: 'fee-1' })]))).imported).toBe(2)
    expect(db.stored().map((row) => row.original_description)).toContain(FALLBACK_DESCRIPTION)

    // The bank dates the fee one day later on the next read.
    const result = await ingest(db, read([card, bankFee({ provider_transaction_id: 'fee-1', booking_date: '2026-11-16' })]))

    expect(result.imported).toBe(0)
    expect(result.duplicates_by_reason).toMatchObject({ external_id_match: 2 })
    expect(db.stored().filter((row) => row.provider_transaction_id === 'fee-1')).toHaveLength(1)
  })

  it('pairs a same-day entry without a bank id with its stored placeholder copy when the bank lists the day in another order', async () => {
    const db = createIngestFakeDb()
    const card = bankRow({ description: 'Kortköp ICA' })
    expect((await ingest(db, readBeforeRemittanceTitle([bankFee(), card]))).imported).toBe(2)

    const result = await ingest(db, read([card, bankFee()]))

    expect(result.imported).toBe(0)
    expect(db.stored()).toHaveLength(2)
  })

  it('pairs it by content when the stored copy carries no id of the same family', async () => {
    const db = createIngestFakeDb()
    const [stored] = readBeforeRemittanceTitle([bankFee()])
    expect((await ingest(db, [{ ...stored, external_id: 'eb_legacy_fee' }])).imported).toBe(1)

    const result = await ingest(db, read([bankFee()]))

    expect(result.imported).toBe(0)
    expect(result.duplicates_by_reason).toMatchObject({ content_match_unbooked: 1 })
    expect(db.stored()).toHaveLength(1)
  })

  it('leaves a stored placeholder copy to a row whose own text is the placeholder, and imports a new fee beside it', async () => {
    const db = createIngestFakeDb()
    // A row with no text at all: the placeholder before and after.
    const textless = bankFee({ reference: null })
    expect((await ingest(db, read([textless]))).imported).toBe(1)

    // A new fee on the same day and amount, listed first.
    const result = await ingest(db, read([bankFee(), textless]))

    expect(result.imported).toBe(1)
    expect(db.stored().map((row) => row.description).sort()).toEqual([FALLBACK_DESCRIPTION, 'Pris banktjänster enligt faktura'])
  })

  it('takes a stored copy with its own text in either map before a stored placeholder copy', async () => {
    const db = createIngestFakeDb()
    // Outside the id family, so only the content bridge can pair them: a
    // booked copy of a row with no text, and an unbooked copy of the fee.
    const [textlessCopy] = read([bankFee({ reference: null })])
    const [feeCopy] = read([bankFee()])
    await ingest(db, [{ ...textlessCopy, external_id: 'eb_legacy_textless' }, { ...feeCopy, external_id: 'eb_legacy_fee' }])
    db.book('eb_legacy_textless')

    const result = await ingest(db, read([bankFee(), bankFee({ reference: null })]))

    expect(result.imported).toBe(0)
    expect(db.stored()).toHaveLength(2)
  })

  it('reads a placeholder the service names in English as no message', () => {
    const [unknown] = read([bankRow({ description: 'Unknown', reference: 'Utlåningsränta' })])
    expect(unknown).toMatchObject({ description: 'Utlåningsränta', was_placeholder_titled: true })
  })

  it('the preview says what the commit does', async () => {
    const db = createIngestFakeDb()
    await ingest(db, readBeforeRemittanceTitle([bankFee(), bankRow({ description: 'Kortköp ICA' })]))
    const writesBefore = db.writes.length

    const preview = await previewIngestDedup(db.supabase as never, FAKE_COMPANY_ID, read([bankRow({ description: 'Kortköp ICA' }), bankFee()]))

    expect(preview.map((row) => row.would_skip)).toEqual([true, true])
    expect(db.writes).toHaveLength(writesBefore)
  })
})
