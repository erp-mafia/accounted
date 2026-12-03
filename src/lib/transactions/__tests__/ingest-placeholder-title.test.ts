/**
 * A bank-feed row the feed titled "Okänd transaktion" before it took the
 * title from the bank's structured remittance (Swedbank's monthly fee,
 * interest). The copy stored then keeps the placeholder as its original
 * description, which the dedup bridge compares, while every re-read now
 * carries the bank's text. The re-read must still pair with that copy on
 * every path that pairs by text, or it is stored a second time, and a new row
 * with no text on the same day and amount must not take that copy in its
 * place, or the new row is never imported. These run the real mapper
 * (mapBankFeedRows) and the real pipeline (ingestTransactions:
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
  offeredInvoiceMatch: vi.fn().mockReturnValue(null),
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
const FEE_TEXT = 'Pris banktjänster enligt faktura'
/** Swedbank's monthly fee: no message, no counterparty, the text in the structured remittance. */
const bankFee = (overrides: Partial<NormalizedBankTransaction> = {}) =>
  bankRow({ description: FALLBACK_DESCRIPTION, reference: FEE_TEXT, ...overrides })

/** One read, as the sync maps it today. */
const read = (rows: NormalizedBankTransaction[]): RawTransaction[] =>
  mapBankFeedRows({ rows, account, connectionId: CONNECTION, archivedPageIds: [] }).rows

/** One read as the sync mapped it before the remittance titled a row: the placeholder. */
const readBeforeRemittanceTitle = (rows: NormalizedBankTransaction[]): RawTransaction[] =>
  read(rows).map(({ was_placeholder_titled: wasPlaceholder, ...row }) =>
    wasPlaceholder ? { ...row, description: FALLBACK_DESCRIPTION } : row)

/**
 * The two copies the feed may hold of a fee it stored under the placeholder:
 * with the remittance stored beside it, as the feed stores whatever
 * remittance the bank sends, and one stored before the bank sent it at all.
 */
const storedCopies: Array<[string, (rows: NormalizedBankTransaction[]) => RawTransaction[]]> = [
  ['beside its remittance', readBeforeRemittanceTitle],
  ['before the bank sent its remittance', (rows) => read(rows.map((row) => ({ ...row, reference: null })))],
]

/** The order the bank lists a fee and a row with no text on the same day and amount. */
const orders: Array<[string, (fee: NormalizedBankTransaction, textless: NormalizedBankTransaction) => NormalizedBankTransaction[]]> = [
  ['the fee first', (fee, textless) => [fee, textless]],
  ['the row with no text first', (fee, textless) => [textless, fee]],
]

/** A bank file's copy of the fee, titled with its text. */
const seedBankFileFee = (db: IngestFakeDb) =>
  db.seed({ date: '2026-11-15', description: FEE_TEXT, amount: -50, import_source: 'csv_swedbank', external_id: 'csv-fee' })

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

  it.each(storedCopies)('pairs a re-dated entry with its placeholder copy stored %s by the bank id', async (_copy, storeEarlier) => {
    const db = createIngestFakeDb()
    const card = bankRow({ provider_transaction_id: 'card-1', amount: -129 })
    expect((await ingest(db, storeEarlier([card, bankFee({ provider_transaction_id: 'fee-1' })]))).imported).toBe(2)
    expect(db.stored().map((row) => row.original_description)).toContain(FALLBACK_DESCRIPTION)

    // The bank dates the fee one day later on the next read.
    const result = await ingest(db, read([card, bankFee({ provider_transaction_id: 'fee-1', booking_date: '2026-11-16' })]))

    expect(result.imported).toBe(0)
    expect(result.duplicates_by_reason).toMatchObject({ external_id_match: 2 })
    expect(db.stored().filter((row) => row.provider_transaction_id === 'fee-1')).toHaveLength(1)
  })

  it.each(storedCopies)('pairs a same-day entry without a bank id with its placeholder copy stored %s when the bank lists the day in another order', async (_copy, storeEarlier) => {
    const db = createIngestFakeDb()
    const card = bankRow({ description: 'Kortköp ICA' })
    expect((await ingest(db, storeEarlier([bankFee(), card]))).imported).toBe(2)

    const result = await ingest(db, read([card, bankFee()]))

    expect(result.imported).toBe(0)
    expect(db.stored()).toHaveLength(2)
  })

  it.each(storedCopies)('pairs it by content with its placeholder copy stored %s when that copy carries no id of the same family', async (_copy, storeEarlier) => {
    const db = createIngestFakeDb()
    const [stored] = storeEarlier([bankFee()])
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

  describe.each([
    ['its remittance', {}],
    ['the counterparty name', { counterparty_name: FEE_TEXT, reference: null }],
  ] as Array<[string, Partial<NormalizedBankTransaction>]>)('a fee whose text is %s', (_field, text) => {
    it.each(orders)('imports a new row with no text beside the fee the books hold twice, from the feed under the placeholder and from a bank file (%s)', async (_order, listed) => {
      const db = createIngestFakeDb()
      // The feed stored the fee under the placeholder with its text beside
      // it; a bank file stored the same fee again, titled with that text.
      expect((await ingest(db, readBeforeRemittanceTitle([bankFee(text)]))).imported).toBe(1)
      seedBankFileFee(db)
      const rows = read(listed(bankFee(text), bankFee({ reference: null })))
      const storedBefore = db.stored().length

      const preview = await previewIngestDedup(db.supabase as never, FAKE_COMPANY_ID, rows)
      const result = await ingest(db, rows)

      // The fee is the one the feed stored; the row with no text is new.
      expect(result.imported).toBe(1)
      const added = db.stored().slice(storedBefore)
      expect(added).toHaveLength(1)
      expect(added[0]).toMatchObject({ description: FALLBACK_DESCRIPTION, merchant_name: null, reference: null })
      expect(preview.map((row) => row.would_skip)).toEqual(rows.map((row) => row.was_placeholder_titled === true))
    })
  })

  it.each(orders)('imports a new row with no text when the feed stored the fee before the bank sent its remittance, and a bank file holds the fee (%s)', async (_order, listed) => {
    const db = createIngestFakeDb()
    // The copy the feed stored has no text, like the new row; a bank file
    // stored the fee again, titled with its text.
    expect((await ingest(db, read([bankFee({ reference: null })]))).imported).toBe(1)
    seedBankFileFee(db)
    const rows = read(listed(bankFee(), bankFee({ reference: null })))
    const storedBefore = db.stored().length

    const preview = await previewIngestDedup(db.supabase as never, FAKE_COMPANY_ID, rows)
    const result = await ingest(db, rows)

    // Nothing tells whose copy the stored row without text is, so the fee
    // pairs as its former title did and one of the two is imported: never
    // both skipped against the one fee.
    expect(result.imported).toBe(1)
    expect(db.stored().slice(storedBefore)).toHaveLength(1)
    expect(preview.filter((row) => !row.would_skip)).toHaveLength(1)
  })

  it.each(orders)('imports a new row with no text when the feed stored the fee under another remittance, and a bank file holds the fee (%s)', async (_order, listed) => {
    const db = createIngestFakeDb()
    // The bank changed the fee's remittance since the feed stored it under
    // the placeholder; a bank file stored the fee titled with today's text.
    expect((await ingest(db, readBeforeRemittanceTitle([bankFee({ reference: 'Avgift oktober' })]))).imported).toBe(1)
    seedBankFileFee(db)
    const rows = read(listed(bankFee(), bankFee({ reference: null })))
    const storedBefore = db.stored().length

    const preview = await previewIngestDedup(db.supabase as never, FAKE_COMPANY_ID, rows)
    const result = await ingest(db, rows)

    // Nothing tells whose copy the one under the old remittance is: one of
    // the two pairs with it and the other is imported, never both skipped.
    expect(result.imported).toBe(1)
    expect(db.stored().slice(storedBefore)).toHaveLength(1)
    expect(preview.filter((row) => !row.would_skip)).toHaveLength(1)
  })

  it('imports a new fee when another entry\'s copy no longer carries that entry\'s text and a bank file holds the entry', async () => {
    const db = createIngestFakeDb()
    // The interest's copy, stored under the placeholder with its remittance;
    // the bank has since added a message, which a bank file's copy carries.
    expect((await ingest(db, readBeforeRemittanceTitle([bankFee({ reference: 'Utlåningsränta' })]))).imported).toBe(1)
    db.seed({ date: '2026-11-15', description: 'Ränta november', amount: -50, import_source: 'csv_swedbank', external_id: 'csv-interest' })
    const rows = read([bankRow({ description: 'Ränta november', reference: 'Utlåningsränta' }), bankFee()])
    const storedBefore = db.stored().length

    const preview = await previewIngestDedup(db.supabase as never, FAKE_COMPANY_ID, rows)
    const result = await ingest(db, rows)

    expect(result.imported).toBe(1)
    expect(db.stored().slice(storedBefore).map((row) => row.description)).toEqual([FEE_TEXT])
    expect(preview.map((row) => row.would_skip)).toEqual([true, false])
  })

  it('imports a new row titled from its remittance beside a copy the feed stored of another entry under a remittance since changed', async () => {
    const db = createIngestFakeDb()
    // A card purchase and the fee's copy under its old remittance; a bank
    // file stored the fee again with today's text.
    await ingest(db, readBeforeRemittanceTitle([bankRow({ description: 'Kortköp ICA' }), bankFee({ reference: 'Avgift oktober' })]))
    seedBankFileFee(db)
    const rows = read([bankFee({ reference: 'Utlåningsränta' }), bankRow({ description: 'Kortköp ICA' }), bankFee()])
    const storedBefore = db.stored().length

    const preview = await previewIngestDedup(db.supabase as never, FAKE_COMPANY_ID, rows)
    const result = await ingest(db, rows)

    // The new interest is never lost; the fee may be stored again beside the
    // copies it already has, a visible duplicate.
    const added = db.stored().slice(storedBefore).map((row) => row.description)
    expect(added).toContain('Utlåningsränta')
    expect(added).not.toContain('Kortköp ICA')
    expect(preview.filter((row) => !row.would_skip)).toHaveLength(result.imported)
  })

  it.each(orders)('imports a new row with no text beside a fee two bank files hold, one copy with its text and one without (%s)', async (_order, listed) => {
    const db = createIngestFakeDb()
    // Two uploads stored the same fee: a CSV without its text, a camt.053
    // file with it. Nothing tells that the copy without text is the fee's.
    db.seed({ date: '2026-11-15', description: FALLBACK_DESCRIPTION, amount: -50, import_source: 'csv_swedbank', external_id: 'csv-fee' })
    db.seed({ date: '2026-11-15', description: FEE_TEXT, amount: -50, import_source: 'camt053', external_id: 'camt-fee' })
    const rows = read([...listed(bankFee(), bankFee({ reference: null })), bankRow({ description: 'Kortköp ICA' })])
    const storedBefore = db.stored().length

    const preview = await previewIngestDedup(db.supabase as never, FAKE_COMPANY_ID, rows)
    const result = await ingest(db, rows)

    // The fee reaches the files' copies only as its former title did, so one
    // of the two pairs with the copy without text and the other is imported,
    // with the card purchase. Had the fee taken the camt.053 copy by its new
    // text, the row with no text would have taken the CSV copy and never been
    // imported.
    expect(result.imported).toBe(2)
    expect(db.stored().slice(storedBefore).map((row) => row.description)).toContain('Kortköp ICA')
    expect(preview.filter((row) => !row.would_skip)).toHaveLength(2)
  })

  it('leaves a copy the feed stored under the placeholder with another remittance to the row with that remittance, outside the id family too', async () => {
    const db = createIngestFakeDb()
    // The interest's copy, stored under the placeholder under an id of
    // another family, so only the content bridge reads it; a bank file
    // stored the interest again.
    const [interestCopy] = readBeforeRemittanceTitle([bankFee({ reference: 'Utlåningsränta' })])
    expect((await ingest(db, [{ ...interestCopy, external_id: 'eb_OTHERSCOPE_2026-11-15_-5000_0' }])).imported).toBe(1)
    db.seed({ date: '2026-11-15', description: 'Utlåningsränta', amount: -50, import_source: 'csv_swedbank', external_id: 'csv-interest' })
    // A new fee, listed before the interest's re-read.
    const rows = read([bankFee(), bankFee({ reference: 'Utlåningsränta' })])
    const storedBefore = db.stored().length

    const preview = await previewIngestDedup(db.supabase as never, FAKE_COMPANY_ID, rows)
    const result = await ingest(db, rows)

    expect(result.imported).toBe(1)
    expect(db.stored().slice(storedBefore).map((row) => row.description)).toEqual([FEE_TEXT])
    expect(preview.map((row) => row.would_skip)).toEqual([false, true])
  })

  it('compares a bank file row stored without a title by the placeholder, whatever reference it carries', async () => {
    const db = createIngestFakeDb()
    db.seed({ date: '2026-11-15', description: FALLBACK_DESCRIPTION, reference: '4711000000009', amount: -50, import_source: 'csv_swedbank', external_id: 'csv-row-1' })

    // The same row in a second upload of the period, under another row id.
    const result = await ingest(db, [{ date: '2026-11-15', description: '', reference: '4711000000009', amount: -50, currency: 'SEK', external_id: 'csv-row-2', import_source: 'csv_swedbank' }])

    expect(result.imported).toBe(0)
    expect(result.duplicates_by_reason).toMatchObject({ content_match_unbooked: 1 })
  })

  it('reads a placeholder the service names in English as no message', () => {
    const [unknown] = read([bankRow({ description: 'Unknown', reference: 'Utlåningsränta' })])
    expect(unknown).toMatchObject({ description: 'Utlåningsränta', was_placeholder_titled: true })
  })

  it.each(storedCopies)('the preview says what the commit does, the copy stored %s', async (_copy, storeEarlier) => {
    const db = createIngestFakeDb()
    await ingest(db, storeEarlier([bankFee(), bankRow({ description: 'Kortköp ICA' })]))
    const writesBefore = db.writes.length

    const preview = await previewIngestDedup(db.supabase as never, FAKE_COMPANY_ID, read([bankRow({ description: 'Kortköp ICA' }), bankFee()]))

    expect(preview.map((row) => row.would_skip)).toEqual([true, true])
    expect(db.writes).toHaveLength(writesBefore)
  })
})
