/**
 * attachDocumentToTransaction with copy: one document behind several bank
 * rows (a statement covering several fees). The document stays where it is
 * and the row gets a byte-identical copy of its own, pinned like any
 * document, so it follows the row when it is booked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { scopedDocumentCopyId } from '@/lib/documents/link-document'

const archive = vi.hoisted(() => ({ copy: vi.fn(), link: vi.fn() }))
vi.mock('@/lib/documents/link-document', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents/link-document')>()),
  archiveDocumentCopy: archive.copy,
  linkDocumentCopyToVoucher: archive.link,
}))

import { attachDocumentToTransaction } from '../document-attach'

const TX = '1f2e3d4c-5b6a-4978-8a6b-5c4d3e2f1a0b'
const OTHER = 'c0c0c0c0-0000-4000-8000-000000000003'
const DOC = '4f1c2b3a-4d5e-4f60-8a9b-0c1d2e3f4a5b'
const COPY = '5e2a0000-0000-4000-8000-000000000009'
const HELD_BY = 'b0b0b0b0-0000-4000-8000-000000000002'
const ROW_ENTRY = 'd0d0d0d0-0000-4000-8000-000000000004'
const SECOND_ENTRY = 'e0e0e0e0-0000-4000-8000-000000000005'
const CORRECTION = 'f0f0f0f0-0000-4000-8000-000000000006'
const HASH = 'a'.repeat(64)
const READING = { supplier: { name: 'Banken AB' }, totals: { total: 29, vatAmount: 0 } }

type Chain = Array<{ method: string; args: unknown[] }>
const eqArg = (chain: Chain, column: string) => chain.find((c) => c.method === 'eq' && c.args[0] === column)?.args[1]
const inArg = (chain: Chain, column: string) => (chain.find((c) => c.method === 'in' && c.args[0] === column)?.args[1] ?? []) as string[]
const has = (chain: Chain, method: string) => chain.some((c) => c.method === method)

const TX_ROW = {
  id: TX,
  document_id: null,
  journal_entry_id: null,
  description: 'AVGIFT',
  merchant_name: null,
  amount: -29,
  currency: 'SEK',
  date: '2026-11-30',
}

/**
 * The books: the row (booked on `rowEntry` or not), the document (held by
 * `docEntry` or not) and the other rows pinning it (`pinnedOn`). The copy is
 * a fresh row nothing holds.
 */
function books(
  options: {
    rowEntry?: string | null
    docEntry?: string | null
    pinnedOn?: string[]
    locked?: boolean
    rowDocument?: string
    /** The row's pin (rowDocument) is a document on no verifikat with the source's bytes. */
    rowDocumentUnbooked?: boolean
    /** This row's copy, made already, is pinned on OTHER. */
    copyMovedAway?: string
    /** This row's copy, made already, followed another row's booking onto HELD_BY. */
    copyBookedAway?: string
    /** OTHER is booked on HELD_BY. With copyMovedAway, the copy's link to that verifikat never landed. */
    bookedHolder?: boolean
    /** A bulk booking's samlingsverifikat books the row through its link (bank_row_anchors). */
    voucherEntry?: string
    /** A payment books the row: only bank_row_anchors names the verifikat, no pointer and no voucher link. */
    paymentEntry?: string
    /** Every verifikat bank_row_anchors names for the row, first by id: a row split over several. */
    anchorsOn?: string[]
    /** Pinning the copy to the row fails. */
    pinFails?: boolean
    /** What the pin under the lock answers, one per call; the last one sticks. Pinned when unset. */
    pinAnswers?: string[]
    /** The read of what books the row fails. */
    anchorsFail?: boolean
    /** Writing the reading onto the copy fails. */
    readingWriteFails?: boolean
    /** What the source document reads (extracted_data). */
    reading?: Record<string, unknown>
    /** What the source's inbox item reads: a correction its mirror never wrote onto the document. */
    itemReading?: Record<string, unknown>
    /** The read of the source's inbox item fails. */
    itemReadFails?: boolean
    /** What the verifikat's status reads, one per read (posted once these run out): a storno landing between them. */
    statuses?: string[]
    /** The posted verifikat that correct the row's booking (their correction_of_id): two while corrections race. */
    correctedBy?: string[]
    /** The storno's move of the underlag to the correction fails. */
    moveFails?: boolean
  } = {},
) {
  const rowEntry = options.rowEntry ?? null
  const statuses = [...(options.statuses ?? [])]
  const bookedOn = rowEntry ?? options.voucherEntry ?? options.paymentEntry ?? null
  /** Every write to document_attachments, each as the calls on its own chain. */
  const documentWrites: Chain[] = []
  const mock = createTableMockSupabase({
    transactions: (chain: Chain) => {
      // Which other rows pin the document: the source on `pinnedOn`, the copy on none.
      if (has(chain, 'neq')) {
        if (options.copyMovedAway && eqArg(chain, 'document_id') === options.copyMovedAway) return { data: [{ id: OTHER }] }
        return { data: eqArg(chain, 'document_id') === DOC ? (options.pinnedOn ?? []).map((id) => ({ id })) : [] }
      }
      // Who holds the document, for the dry run's claims: read, not needed here.
      if (has(chain, 'in')) return { data: [] }
      return { data: { ...TX_ROW, journal_entry_id: rowEntry, document_id: options.rowDocument ?? null } }
    },
    document_attachments: (chain: Chain) => {
      if (has(chain, 'update')) documentWrites.push([...chain])
      if (has(chain, 'update')) return options.readingWriteFails ? { data: null, error: { message: 'write failed' } } : { data: null }
      const id = eqArg(chain, 'id')
      if (id === DOC) {
        return {
          data: {
            id: DOC, file_name: 'kontoutdrag.pdf', mime_type: 'application/pdf', journal_entry_id: options.docEntry ?? null, sha256_hash: HASH,
            extracted_data: options.reading ?? null, extracted_at: options.reading ? '2026-12-01T10:00:00Z' : null,
            extraction_model: options.reading ? 'model-1' : null, model_reading: null,
          },
        }
      }
      // On a booked row the copy is archived onto the verifikat that books it.
      if (id === COPY) return { data: { id: COPY, file_name: 'kontoutdrag.pdf', mime_type: 'application/pdf', journal_entry_id: bookedOn } }
      if (options.copyBookedAway && id === options.copyBookedAway) return { data: { journal_entry_id: HELD_BY } }
      if (options.rowDocumentUnbooked && id === options.rowDocument) {
        return { data: { id, file_name: 'kontoutdrag.pdf', mime_type: 'application/pdf', journal_entry_id: null, sha256_hash: HASH } }
      }
      return { data: null }
    },
    invoice_inbox_items: (chain: Chain) => {
      if (has(chain, 'update')) return { data: null }
      // The source's own inbox item, read for the copy's reading.
      if (eqArg(chain, 'document_id') === DOC && has(chain, 'maybeSingle')) {
        if (options.itemReadFails) return { data: null, error: { message: 'read failed' } }
        return { data: options.itemReading ? { extracted_data: options.itemReading } : null }
      }
      return { data: [] }
    },
    // The other rows are unbooked, or the first is booked on HELD_BY; this
    // row is booked through a link on `voucherEntry`, or not.
    bank_row_anchors: (chain: Chain) => {
      if (inArg(chain, 'transaction_id').includes(TX)) {
        if (options.anchorsFail) return { data: null, error: { message: 'read failed' } }
        const anchoredOn = options.anchorsOn ?? [options.voucherEntry ?? options.paymentEntry].filter((entry): entry is string => entry != null)
        return { data: anchoredOn.map((entry) => ({ transaction_id: TX, journal_entry_id: entry })) }
      }
      return { data: options.bookedHolder ? [{ transaction_id: OTHER, journal_entry_id: HELD_BY }] : [] }
    },
    'rpc:pin_document_on_transaction': options.pinFails
      ? { data: null, error: { message: 'write failed' } }
      : (options.pinAnswers ?? ['pinned']).map((outcome) => ({ data: { outcome, journal_entry_id: rowEntry } })),
    pending_operations: { data: [] }, // no waiting proposal names the document
    'rpc:relink_documents_to_correction': options.moveFails ? { data: null, error: { message: 'move failed' } } : { data: 1 },
    transaction_voucher_links: { data: options.voucherEntry ? [{ transaction_id: TX, journal_entry_id: options.voucherEntry }] : [] },
    journal_entries: (chain: Chain) => {
      // The correction a copy linked onto a reversed verifikat follows.
      if (eqArg(chain, 'correction_of_id') !== undefined) return { data: (options.correctedBy ?? []).map((id) => ({ id })) }
      // Whether the verifikat still stands, read around the copy's link.
      if (chain.some((c) => c.method === 'select' && c.args[0] === 'status')) return { data: { status: statuses.shift() ?? 'posted' } }
      return { data: bookedOn ? [{ id: bookedOn, fiscal_period: { is_closed: options.locked === true, locked_at: null } }] : [] }
    },
  })
  return { ...mock, documentWrites }
}

/** Every pin written: the document, and the rows it was taken off in the same step. */
const pins = (findCalls: (table: string, method: string) => unknown[][]) =>
  findCalls('rpc:pin_document_on_transaction', 'rpc').map(([args]) => {
    const { p_document_id: document, p_leaves_transaction_ids: leaves } = args as { p_document_id: string; p_leaves_transaction_ids: string[] }
    return { document, leaves }
  })

const ctxOf = (supabase: unknown) =>
  ({ supabase, companyId: 'company-1', userId: 'user-1', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }) as never

beforeEach(() => {
  vi.clearAllMocks()
  archive.copy.mockResolvedValue({ id: COPY })
  archive.link.mockResolvedValue({ ok: true, document: { id: COPY }, source_document_id: DOC, reused: false })
})

describe('attachDocumentToTransaction with copy', () => {
  it('pins a copy to the row and leaves the document on the unbooked row that holds it', async () => {
    const { supabase, findCalls } = books({ pinnedOn: [OTHER] })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({
      ok: true,
      data: { transaction_id: TX, document_id: COPY, copy_of_document_id: DOC, moved_from_transaction_ids: [] },
    })
    // The copy is scoped to this row, so a retried approval converges on one.
    expect(archive.copy).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', DOC, `transaction:${TX}`)
    // Only this row's pin is written: the other row keeps its document.
    expect(pins(findCalls)).toEqual([{ document: COPY, leaves: [] }])
    expect(findCalls('invoice_inbox_items', 'in')).not.toContainEqual(['matched_transaction_id', [OTHER]])
  })

  it('releases the source\'s inbox item from this row when another row keeps the source, and only then', async () => {
    // An item matched to this row would bring the source onto its verifikat
    // beside the copy, and the row that keeps the source could not be booked on it.
    const released = [{ matched_transaction_id: null }]
    for (const rowEntry of [null, ROW_ENTRY]) {
      const { supabase, findCalls } = books({ pinnedOn: [OTHER], rowDocument: DOC, rowEntry })
      expect(await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })).toMatchObject({ ok: true, data: { document_id: COPY } })
      expect(findCalls('invoice_inbox_items', 'update')).toContainEqual(released)
      expect(findCalls('invoice_inbox_items', 'in')).toContainEqual(['matched_transaction_id', [TX]])
    }

    const { supabase, findCalls } = books({ docEntry: HELD_BY })
    expect(await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })).toMatchObject({ ok: true, data: { document_id: COPY } })
    expect(findCalls('invoice_inbox_items', 'update')).not.toContainEqual(released)
  })

  it('refuses, dry run and write alike, when this row\'s copy followed another row\'s booking', async () => {
    const own = await scopedDocumentCopyId('company-1', DOC, HASH, `transaction:${TX}`)
    for (const dryRun of [true, false]) {
      const { supabase, findCalls } = books({ pinnedOn: [OTHER], copyBookedAway: own })
      const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true, dryRun })

      expect(result).toMatchObject({
        ok: false,
        code: 'DOC_ATTACH_OTHER_VERIFIKAT',
        // Booked first, then its verifikat gets the copy: copy: true here would answer the same.
        details: { journal_entry_id: HELD_BY, next: { tool: 'gnubok_categorize_transaction', args: { transaction_id: TX } } },
      })
      // Then the attach, never the voucher link: that one copies only a
      // document on a verifikat, and would take this one off the row that pins it.
      const next = JSON.stringify(result.ok ? null : result.details?.next)
      expect(next).toContain('gnubok_attach_document_to_transaction')
      expect(next).not.toContain('gnubok_link_document_to_voucher')
      expect(archive.copy).not.toHaveBeenCalled()
      expect(pins(findCalls)).toEqual([])
    }

    // That next step, once the row is booked: a copy on its verifikat, the document left on the other row.
    const { supabase, findCalls } = books({ pinnedOn: [OTHER], copyBookedAway: own, rowEntry: ROW_ENTRY })
    expect(await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })).toMatchObject({
      ok: true,
      data: { document_id: COPY, copy_of_document_id: DOC, journal_entry_id: ROW_ENTRY },
    })
    expect(pins(findCalls)).toEqual([{ document: COPY, leaves: [] }])
  })

  it('refuses, dry run and write alike, when this row\'s copy is pinned on a booked row its link never reached', async () => {
    const own = await scopedDocumentCopyId('company-1', DOC, HASH, `transaction:${TX}`)
    for (const dryRun of [true, false]) {
      const { supabase, findCalls } = books({ pinnedOn: [OTHER], copyMovedAway: own, bookedHolder: true })
      const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true, dryRun })

      expect(result).toMatchObject({ ok: false, code: 'DOC_ATTACH_OTHER_VERIFIKAT', details: { journal_entry_id: HELD_BY } })
      // Refused before anything is written: the inbox item keeps its row.
      expect(archive.copy).not.toHaveBeenCalled()
      expect(findCalls('invoice_inbox_items', 'update')).toEqual([])
      expect(pins(findCalls)).toEqual([])
    }
  })

  it('takes the copy an earlier attempt pinned as the row\'s own: nothing is replaced, and it converges on it', async () => {
    // An approval pinned the copy and its booking then failed. Whoever holds
    // the document now (a verifikat, another row, nobody), the retry keeps it.
    const own = await scopedDocumentCopyId('company-1', DOC, HASH, `transaction:${TX}`)
    archive.copy.mockResolvedValue({ id: own })
    for (const held of [{ docEntry: HELD_BY }, { pinnedOn: [OTHER] }, {}]) {
      const { supabase: dry } = books({ ...held, rowDocument: own, rowDocumentUnbooked: true })
      const preview = await attachDocumentToTransaction(ctxOf(dry), TX, DOC, { copy: true, dryRun: true })
      expect(preview).toMatchObject({
        ok: true,
        preview: { replaces_document: false, adds_to_verifikat: false, moves_from_transaction_ids: [], copy_of_document_id: DOC },
      })

      const { supabase, findCalls } = books({ ...held, rowDocument: own, rowDocumentUnbooked: true })
      const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })
      expect(result).toMatchObject({ ok: true, data: { document_id: own, copy_of_document_id: DOC } })
      expect(pins(findCalls)).toEqual([{ document: own, leaves: [] }])
    }
  })

  it('still says it replaces a pin that is not this row\'s copy of the document', async () => {
    // The same bytes, but the copy made for another row.
    const others = await scopedDocumentCopyId('company-1', DOC, HASH, `transaction:${OTHER}`)
    const { supabase } = books({ docEntry: HELD_BY, rowDocument: others, rowDocumentUnbooked: true })
    const preview = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true, dryRun: true })

    expect(preview).toMatchObject({ ok: true, preview: { replaces_document: true, previous_document_id: others } })
  })

  it('names in the dry run the unbooked row this row\'s copy was moved to by hand: the attach takes it back', async () => {
    const own = await scopedDocumentCopyId('company-1', DOC, HASH, `transaction:${TX}`)
    const { supabase } = books({ docEntry: HELD_BY, copyMovedAway: own })
    const preview = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true, dryRun: true })

    expect(preview).toMatchObject({ ok: true, preview: { copy_of_document_id: DOC, moves_from_transaction_ids: [OTHER] } })
    // The person approving reads it too, not only the agent.
    expect((preview as { preview: Record<string, unknown> }).preview.shared_document_warning).toContain(`banktransaktion ${OTHER.slice(0, 8)}`)
  })

  it('archives the copy onto a booked row\'s own verifikat when the document is another verifikat\'s underlag', async () => {
    const { supabase, findCalls } = books({ docEntry: HELD_BY, rowEntry: ROW_ENTRY })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { document_id: COPY, copy_of_document_id: DOC, journal_entry_id: ROW_ENTRY } })
    // A copy link onto the verifikat: it reuses a copy of these bytes already
    // there, so a retry after the booking converges on the same one.
    expect(archive.link).toHaveBeenCalledWith(
      supabase, 'company-1', 'user-1', { document_id: DOC, journal_entry_id: ROW_ENTRY }, expect.anything(),
    )
    expect(archive.copy).not.toHaveBeenCalled()
    // The copy is pinned to the row; the source's link is never touched.
    expect(pins(findCalls)).toEqual([{ document: COPY, leaves: [] }])
    expect(findCalls('document_attachments', 'update')).toEqual([])
  })

  it('archives the copy onto the samlingsverifikat that books the row through a voucher link', async () => {
    const { supabase } = books({ pinnedOn: [OTHER], voucherEntry: ROW_ENTRY })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { document_id: COPY, copy_of_document_id: DOC } })
    expect(archive.link).toHaveBeenCalledWith(
      supabase, 'company-1', 'user-1', { document_id: DOC, journal_entry_id: ROW_ENTRY }, expect.anything(),
    )
    expect(archive.copy).not.toHaveBeenCalled()
  })

  it('pins the copy on a row only a payment books, linked onto that verifikat', async () => {
    // Neither the row's pointer nor a voucher link names the verifikat:
    // bank_row_anchors does, and the copy on it is the row's own underlag.
    const { supabase, findCalls } = books({ pinnedOn: [OTHER], paymentEntry: ROW_ENTRY })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({
      ok: true,
      data: { document_id: COPY, copy_of_document_id: DOC, journal_entry_id: ROW_ENTRY, moved_from_transaction_ids: [] },
    })
    expect(archive.link).toHaveBeenCalledWith(
      supabase, 'company-1', 'user-1', { document_id: DOC, journal_entry_id: ROW_ENTRY }, expect.anything(),
    )
    expect(pins(findCalls)).toEqual([{ document: COPY, leaves: [] }])
  })

  it('converges on the same copy when the call is repeated on a row only a payment books', async () => {
    // The row's pin is the copy, already on the verifikat the payment books.
    archive.link.mockResolvedValue({ ok: true, document: { id: COPY }, source_document_id: DOC, reused: true })
    for (const dryRun of [true, false]) {
      const { supabase } = books({ pinnedOn: [OTHER], paymentEntry: ROW_ENTRY, rowDocument: COPY })
      const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true, dryRun })

      expect(result).toMatchObject(
        dryRun
          ? { ok: true, dryRun: true, preview: { copy_of_document_id: DOC } }
          : { ok: true, data: { document_id: COPY, copy_of_document_id: DOC, journal_entry_id: ROW_ENTRY } },
      )
    }
  })

  it('attaches a document already on the verifikat a payment books the row on itself, with no copy', async () => {
    const { supabase, findCalls } = books({ docEntry: ROW_ENTRY, paymentEntry: ROW_ENTRY })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    // The answer names the verifikat the payment books the row on, not null.
    expect(result).toMatchObject({ ok: true, data: { document_id: DOC, copy_of_document_id: null, journal_entry_id: ROW_ENTRY } })
    expect(archive.link).not.toHaveBeenCalled()
    expect(pins(findCalls)).toEqual([{ document: DOC, leaves: [] }])
    // Already that verifikat's underlag: no same-value rewrite of its link.
    expect(findCalls('document_attachments', 'update')).toEqual([])

    const { supabase: dry } = books({ docEntry: ROW_ENTRY, paymentEntry: ROW_ENTRY })
    const preview = await attachDocumentToTransaction(ctxOf(dry), TX, DOC, { copy: true, dryRun: true })
    expect(preview).toMatchObject({ ok: true, dryRun: true, preview: { transaction_booked: true, journal_entry_id: ROW_ENTRY } })
  })

  it('keeps a document on the verifikat it is already on when the row is split over several', async () => {
    // The row is booked on two verifikat; the document is the second one's
    // underlag. It is the row's own there and is never linked onto the first.
    const { supabase, findCalls } = books({ docEntry: SECOND_ENTRY, voucherEntry: SECOND_ENTRY, anchorsOn: [ROW_ENTRY, SECOND_ENTRY] })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { document_id: DOC, copy_of_document_id: null, journal_entry_id: SECOND_ENTRY } })
    expect(findCalls('document_attachments', 'update')).toEqual([])
  })

  it('keeps a document on the second verifikat only bank_row_anchors names for a split row, pinned or not', async () => {
    // A payment books the row on two verifikat, no voucher link; the
    // document is the second one's underlag. It is the row's own there: no
    // copy onto the first, and a pin on it is no refusal.
    for (const rowDocument of [undefined, DOC]) {
      const { supabase, findCalls } = books({ docEntry: SECOND_ENTRY, anchorsOn: [ROW_ENTRY, SECOND_ENTRY], rowDocument })
      const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

      expect(result).toMatchObject({ ok: true, data: { document_id: DOC, copy_of_document_id: null, journal_entry_id: SECOND_ENTRY } })
      expect(archive.link).not.toHaveBeenCalled()
      expect(archive.copy).not.toHaveBeenCalled()
      expect(findCalls('document_attachments', 'update')).toEqual([])
    }
  })

  it('adds the copy beside a pin already on the second verifikat a split row is booked on', async () => {
    // The row's pin (here the copy fixture) is the second verifikat's
    // underlag; another verifikat holds the document asked for.
    const { supabase } = books({ docEntry: HELD_BY, paymentEntry: SECOND_ENTRY, anchorsOn: [ROW_ENTRY, SECOND_ENTRY], rowDocument: COPY })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { copy_of_document_id: DOC, journal_entry_id: SECOND_ENTRY } })
    expect(archive.link).toHaveBeenCalledWith(
      supabase, 'company-1', 'user-1', { document_id: DOC, journal_entry_id: SECOND_ENTRY }, expect.anything(),
    )
  })

  it('leaves a document on the second verifikat of a split row where it is when the pin is on the first', async () => {
    // The pin (the copy fixture) is the first verifikat's underlag, the
    // document the second's: both are the row's own, and no link moves.
    for (const dryRun of [false, true]) {
      const { supabase, findCalls } = books({ docEntry: SECOND_ENTRY, paymentEntry: ROW_ENTRY, anchorsOn: [ROW_ENTRY, SECOND_ENTRY], rowDocument: COPY })
      const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true, dryRun })

      expect(result).toMatchObject(
        dryRun
          ? { ok: true, dryRun: true, preview: { copy_of_document_id: null, journal_entry_id: SECOND_ENTRY, adds_to_verifikat: true } }
          : { ok: true, data: { document_id: DOC, copy_of_document_id: null, journal_entry_id: SECOND_ENTRY } },
      )
      expect(findCalls('document_attachments', 'update')).toEqual([])
      expect(pins(findCalls)).toEqual([])
    }
    expect(archive.link).not.toHaveBeenCalled()
  })

  it('links no copy onto a verifikat a storno has already taken, nor previews one', async () => {
    for (const dryRun of [false, true]) {
      const { supabase, findCalls } = books({ docEntry: HELD_BY, paymentEntry: ROW_ENTRY, statuses: ['reversed'] })
      const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true, dryRun })

      expect(result).toMatchObject({ ok: false, code: 'DOC_ATTACH_BOOKING_CHANGED', details: { journal_entry_id: ROW_ENTRY } })
      expect(result).not.toHaveProperty('partialPostedIds')
      expect(pins(findCalls)).toEqual([])
    }
    expect(archive.link).not.toHaveBeenCalled()
  })

  it('pins nothing when a storno takes the verifikat while the copy is linked, and names the copy for failed_partial', async () => {
    // Read as standing, reversed once the copy is on it: the storno moved
    // its underlag on before the copy landed, so a retry reads the booking again.
    const { supabase, findCalls } = books({ docEntry: HELD_BY, paymentEntry: ROW_ENTRY, reading: READING, statuses: ['posted', 'reversed'] })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({
      ok: false,
      code: 'DOC_ATTACH_BOOKING_CHANGED',
      details: { journal_entry_id: ROW_ENTRY },
      partialPostedIds: { document_id: COPY, journal_entry_id: ROW_ENTRY },
    })
    expect(pins(findCalls)).toEqual([])
    expect(findCalls('document_attachments', 'update')).toEqual([])
    // A reversal with no correction: the copy stays with the verifikat the row was booked on.
    expect(findCalls('rpc:relink_documents_to_correction', 'rpc')).toEqual([])
  })

  it('sends a copy linked onto a verifikat a correction took after the rest of its underlag, and names it there', async () => {
    // The storno moved the underlag to the correction before the copy landed
    // on the reversed verifikat: the copy goes the same way, by the storno's own move.
    const { supabase, findCalls } = books({ docEntry: HELD_BY, paymentEntry: ROW_ENTRY, statuses: ['posted', 'reversed'], correctedBy: [CORRECTION] })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({
      ok: false,
      code: 'DOC_ATTACH_BOOKING_CHANGED',
      details: { journal_entry_id: ROW_ENTRY, document_id: COPY, copy_journal_entry_id: CORRECTION },
      partialPostedIds: { document_id: COPY, journal_entry_id: CORRECTION },
    })
    expect(findCalls('rpc:relink_documents_to_correction', 'rpc')).toEqual([
      [{ p_user_id: 'user-1', p_from_entry_id: ROW_ENTRY, p_to_entry_id: CORRECTION }],
    ])
    expect(pins(findCalls)).toEqual([])
  })

  it('names the copy on the reversed verifikat when the move to the correction fails', async () => {
    const { supabase } = books({ docEntry: HELD_BY, paymentEntry: ROW_ENTRY, statuses: ['posted', 'reversed'], correctedBy: [CORRECTION], moveFails: true })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({
      ok: false,
      code: 'DOC_ATTACH_BOOKING_CHANGED',
      details: { journal_entry_id: ROW_ENTRY, copy_journal_entry_id: ROW_ENTRY },
      partialPostedIds: { document_id: COPY, journal_entry_id: ROW_ENTRY },
    })
  })

  it('follows no correction while two race for the reversed verifikat', async () => {
    // The one that lost is cancelled: moving the underlag onto it would strand it there.
    const { supabase, findCalls } = books({ docEntry: HELD_BY, paymentEntry: ROW_ENTRY, statuses: ['posted', 'reversed'], correctedBy: [CORRECTION, SECOND_ENTRY] })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: false, code: 'DOC_ATTACH_BOOKING_CHANGED', partialPostedIds: { document_id: COPY, journal_entry_id: ROW_ENTRY } })
    expect(findCalls('rpc:relink_documents_to_correction', 'rpc')).toEqual([])
  })

  it('moves nothing when the copy was already on the reversed verifikat before this attempt', async () => {
    archive.link.mockResolvedValue({ ok: true, document: { id: COPY }, source_document_id: DOC, reused: true })
    const { supabase, findCalls } = books({ docEntry: HELD_BY, paymentEntry: ROW_ENTRY, statuses: ['posted', 'reversed'], correctedBy: [CORRECTION] })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: false, code: 'DOC_ATTACH_BOOKING_CHANGED' })
    expect(result).not.toHaveProperty('partialPostedIds')
    expect(findCalls('rpc:relink_documents_to_correction', 'rpc')).toEqual([])
  })

  it('links a document nothing holds onto the verifikat a payment books the row on, or previews the locked period', async () => {
    const { supabase, findCalls } = books({ paymentEntry: ROW_ENTRY })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { document_id: DOC, copy_of_document_id: null, journal_entry_id: ROW_ENTRY } })
    expect(archive.copy).not.toHaveBeenCalled()
    expect(findCalls('document_attachments', 'update')).toContainEqual([expect.objectContaining({ journal_entry_id: ROW_ENTRY })])

    const { supabase: locked, findCalls: lockedCalls } = books({ paymentEntry: ROW_ENTRY, locked: true })
    const preview = await attachDocumentToTransaction(ctxOf(locked), TX, DOC, { copy: true, dryRun: true })
    expect(preview).toMatchObject({ ok: false, code: 'PERIOD_LOCKED', details: { journal_entry_id: ROW_ENTRY } })
    expect(pins(lockedCalls)).toEqual([])
  })

  it('reads what books the row in a fixed order, so a retry picks the same verifikat', async () => {
    const { supabase, findCalls } = books({ pinnedOn: [OTHER], paymentEntry: ROW_ENTRY })
    await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(findCalls('bank_row_anchors', 'order')).toContainEqual(['journal_entry_id', { ascending: true }])
  })

  it('still refuses the document itself on a row only a payment books when another verifikat holds it', async () => {
    const { supabase, findCalls } = books({ docEntry: HELD_BY, paymentEntry: ROW_ENTRY })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC)

    expect(result).toMatchObject({ ok: false, code: 'DOC_ATTACH_OTHER_VERIFIKAT', details: { journal_entry_id: HELD_BY } })
    expect(pins(findCalls)).toEqual([])
  })

  it('names the copy it linked when a later step fails, so a staged approval lands in failed_partial', async () => {
    for (const options of [{ reading: READING, readingWriteFails: true }, { pinFails: true }]) {
      const { supabase } = books({ docEntry: HELD_BY, rowEntry: ROW_ENTRY, ...options })
      const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

      expect(result).toMatchObject({
        ok: false,
        details: { document_id: COPY, journal_entry_id: ROW_ENTRY },
        partialPostedIds: { document_id: COPY, journal_entry_id: ROW_ENTRY },
      })
      // A thrown error would skip failed_partial in the commit path: it was logged.
      expect(result).not.toHaveProperty('error')
    }
  })

  it('fails plainly when the copy was already on the verifikat before this attempt', async () => {
    archive.link.mockResolvedValue({ ok: true, document: { id: COPY }, source_document_id: DOC, reused: true })
    const { supabase } = books({ docEntry: HELD_BY, rowEntry: ROW_ENTRY, reading: READING, readingWriteFails: true })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(result).not.toHaveProperty('partialPostedIds')
  })

  it('archives no copy for a row a voucher link books in a locked period, nor previews one', async () => {
    for (const dryRun of [false, true]) {
      const { supabase, findCalls } = books({ pinnedOn: [OTHER], voucherEntry: ROW_ENTRY, locked: true })
      const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true, dryRun })

      expect(result).toMatchObject({ ok: false, code: 'PERIOD_LOCKED', details: { journal_entry_id: ROW_ENTRY } })
      expect(pins(findCalls)).toEqual([])
    }
    expect(archive.copy).not.toHaveBeenCalled()
    expect(archive.link).not.toHaveBeenCalled()
  })

  it('refuses the copy when what books the row cannot be read', async () => {
    const { supabase, findCalls } = books({ pinnedOn: [OTHER], anchorsFail: true })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(archive.copy).not.toHaveBeenCalled()
    expect(archive.link).not.toHaveBeenCalled()
    expect(pins(findCalls)).toEqual([])
  })

  it('gives an unbooked row\'s copy the source\'s reading as it is now, which categorizing checks the seller\'s VAT on', async () => {
    const { supabase, documentWrites } = books({ pinnedOn: [OTHER], reading: READING })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { document_id: COPY, copy_of_document_id: DOC } })
    // One write, to the copy and not its source. Only ever read from its
    // source, so a retry brings a corrected reading along, but only while the
    // copy is on no verifikat: a row booked meanwhile keeps the reading its
    // verifikat was booked with.
    expect(documentWrites).toEqual([[
      { method: 'update', args: [{ extracted_data: READING, extracted_at: '2026-12-01T10:00:00Z', extraction_model: 'model-1', model_reading: null }] },
      { method: 'eq', args: ['id', COPY] },
      { method: 'eq', args: ['company_id', 'company-1'] },
      { method: 'is', args: ['journal_entry_id', null] },
    ]])
  })

  it('gives a booked row\'s copy the source\'s reading only when it reads nothing, for a categorize after a storno', async () => {
    const { supabase, documentWrites } = books({ docEntry: HELD_BY, rowEntry: ROW_ENTRY, reading: READING })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { document_id: COPY, journal_entry_id: ROW_ENTRY } })
    // A document of these bytes already on the verifikat keeps its own reading.
    expect(documentWrites).toEqual([[
      { method: 'update', args: [expect.objectContaining({ extracted_data: READING })] },
      { method: 'eq', args: ['id', COPY] },
      { method: 'eq', args: ['company_id', 'company-1'] },
      { method: 'is', args: ['extracted_data', null] },
    ]])
  })

  it('gives the copy a correction its source\'s inbox item holds and the document never took, the model\'s reading kept beside it', async () => {
    const BY_PERSON = { supplier: { name: 'Banken AB' }, totals: { total: 29, vatAmount: 5.8 }, personFields: ['totals.vatAmount'] }
    const BY_AGENT = { supplier: { name: 'Banken AB' }, totals: { total: 29, vatAmount: 5.8 }, confidence: 0.95 }
    for (const itemReading of [BY_PERSON, BY_AGENT]) {
      for (const options of [{ pinnedOn: [OTHER] }, { docEntry: HELD_BY, rowEntry: ROW_ENTRY }]) {
        const { supabase, findCalls } = books({ ...options, reading: READING, itemReading })
        const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

        expect(result).toMatchObject({ ok: true, data: { document_id: COPY, copy_of_document_id: DOC } })
        expect(findCalls('document_attachments', 'update')).toEqual([[{
          extracted_data: itemReading, extracted_at: '2026-12-01T10:00:00Z', extraction_model: 'model-1',
          model_reading: { extracted_data: READING, extraction_model: 'model-1', extracted_at: '2026-12-01T10:00:00Z' },
        }]])
      }
    }
  })

  it('takes the document\'s reading over an inbox item\'s that is no correction, and nothing from an unread item\'s skeleton', async () => {
    const MODEL_ON_ITEM = { supplier: { name: 'Banken AB' }, totals: { total: 29, vatAmount: 0 }, confidence: 1 }
    const read = books({ pinnedOn: [OTHER], reading: READING, itemReading: MODEL_ON_ITEM })
    const { supabase: readDb, findCalls: readCalls } = read
    await attachDocumentToTransaction(ctxOf(readDb), TX, DOC, { copy: true })
    expect(readCalls('document_attachments', 'update')).toEqual([[{
      extracted_data: READING, extracted_at: '2026-12-01T10:00:00Z', extraction_model: 'model-1', model_reading: null,
    }]])

    const { supabase: unreadDb, findCalls: unreadCalls } = books({ pinnedOn: [OTHER], itemReading: { invoice: { currency: 'SEK' } } })
    const result = await attachDocumentToTransaction(ctxOf(unreadDb), TX, DOC, { copy: true })
    expect(result).toMatchObject({ ok: true, data: { document_id: COPY } })
    expect(unreadCalls('document_attachments', 'update')).toEqual([])
  })

  it('fails the attach, pinning nothing, when the source\'s inbox item cannot be read', async () => {
    const { supabase, findCalls } = books({ pinnedOn: [OTHER], reading: READING, itemReadFails: true })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(findCalls('document_attachments', 'update')).toEqual([])
    expect(pins(findCalls)).toEqual([])
  })

  it('makes no copy, and links none to a booked row\'s verifikat, when the source\'s reading cannot be read', async () => {
    for (const options of [{ pinnedOn: [OTHER] }, { docEntry: HELD_BY, rowEntry: ROW_ENTRY }]) {
      vi.clearAllMocks()
      const { supabase, findCalls } = books({ ...options, reading: READING, itemReadFails: true })
      const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

      expect(result).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
      // A link onto a verifikat is never undone: nothing is archived or linked first.
      expect(archive.copy).not.toHaveBeenCalled()
      expect(archive.link).not.toHaveBeenCalled()
      expect(pins(findCalls)).toEqual([])
    }
  })

  it('fails the attach, pinning nothing, when the reading cannot be copied', async () => {
    const { supabase, findCalls } = books({ pinnedOn: [OTHER], reading: READING, readingWriteFails: true })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(pins(findCalls)).toEqual([])
  })

  it('copies no reading from a source that has none', async () => {
    const { supabase, findCalls } = books({ pinnedOn: [OTHER] })
    await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(findCalls('document_attachments', 'update')).toEqual([])
  })

  it('archives no copy for a booked row in a locked period', async () => {
    const { supabase, findCalls } = books({ docEntry: HELD_BY, rowEntry: ROW_ENTRY, locked: true })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: false, code: 'PERIOD_LOCKED', details: { journal_entry_id: ROW_ENTRY } })
    expect(archive.copy).not.toHaveBeenCalled()
    expect(archive.link).not.toHaveBeenCalled()
    expect(pins(findCalls)).toEqual([])
  })

  it('pins the document itself when nothing else holds it', async () => {
    const { supabase, findCalls } = books()
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { document_id: DOC, copy_of_document_id: null } })
    expect(archive.copy).not.toHaveBeenCalled()
    expect(pins(findCalls)).toEqual([{ document: DOC, leaves: [] }])
  })

  it('leaves a row that already holds the document alone as it is', async () => {
    const { supabase, findCalls } = books({ rowDocument: DOC })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { document_id: DOC, copy_of_document_id: null, moved_from_transaction_ids: [] } })
    expect(archive.copy).not.toHaveBeenCalled()
    expect(pins(findCalls).flatMap((pin) => pin.leaves)).toEqual([])
  })

  it('gives the row a copy in place of a pin another unbooked row holds too, and takes it from neither', async () => {
    // Two rows sharing one document: only one verifikat could take it, so
    // this row gets bytes of its own and the other keeps the document.
    const { supabase, findCalls } = books({ pinnedOn: [OTHER], rowDocument: DOC })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { document_id: COPY, copy_of_document_id: DOC, moved_from_transaction_ids: [] } })
    expect(archive.copy).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', DOC, `transaction:${TX}`)
    expect(pins(findCalls)).toEqual([{ document: COPY, leaves: [] }])
  })

  it('links a copy, not the shared pin, onto a booked row\'s verifikat when another unbooked row holds the document too', async () => {
    const { supabase, findCalls } = books({ pinnedOn: [OTHER], rowDocument: DOC, rowEntry: ROW_ENTRY })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { document_id: COPY, copy_of_document_id: DOC } })
    expect(archive.link).toHaveBeenCalledWith(
      supabase, 'company-1', 'user-1', { document_id: DOC, journal_entry_id: ROW_ENTRY }, expect.anything(),
    )
    expect(pins(findCalls).flatMap((pin) => pin.leaves)).toEqual([])
  })

  it('refuses copy when the row\'s own pin is the document and another verifikat holds it', async () => {
    // That pin never gives way, so no copy can take its place, and the
    // answer does not send the caller back to copy.
    const { supabase, findCalls } = books({ docEntry: HELD_BY, rowDocument: DOC })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: false, code: 'DOC_ATTACH_OTHER_VERIFIKAT', details: { journal_entry_id: HELD_BY } })
    expect((result as { details: Record<string, unknown> }).details.next).toBeUndefined()
    expect(archive.copy).not.toHaveBeenCalled()
    expect(archive.link).not.toHaveBeenCalled()
    expect(pins(findCalls)).toEqual([])
  })

  it('points a booked row whose own pin another verifikat holds to a copy on its verifikat', async () => {
    const { supabase, findCalls } = books({ docEntry: HELD_BY, rowDocument: DOC, rowEntry: ROW_ENTRY })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({
      ok: false,
      code: 'DOC_ATTACH_OTHER_VERIFIKAT',
      details: { next: { tool: 'gnubok_link_document_to_voucher', args: { document_id: DOC, journal_entry_id: ROW_ENTRY, copy: true } } },
    })
    expect(archive.link).not.toHaveBeenCalled()
    expect(pins(findCalls)).toEqual([])
    expect(findCalls('document_attachments', 'update')).toEqual([])
  })

  it('gives the row a copy in place of a pin that a booked row holds too', async () => {
    const { supabase, findCalls } = books({ pinnedOn: [OTHER], rowDocument: DOC, bookedHolder: true })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { document_id: COPY, copy_of_document_id: DOC, moved_from_transaction_ids: [] } })
    expect(archive.copy).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', DOC, `transaction:${TX}`)
    expect(pins(findCalls)).toEqual([{ document: COPY, leaves: [] }])
  })

  it('previews the copy in a dry run and writes nothing', async () => {
    const { supabase, findCalls } = books({ pinnedOn: [OTHER] })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true, dryRun: true })

    expect(result).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { copy_of_document_id: DOC, moves_from_transaction_ids: [], shared_document_warning: null },
    })
    expect(archive.copy).not.toHaveBeenCalled()
    expect(pins(findCalls)).toEqual([])
  })

  it('still moves the document without copy', async () => {
    const { supabase, findCalls } = books({ pinnedOn: [OTHER] })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC)

    expect(result).toMatchObject({ ok: true, data: { document_id: DOC, moved_from_transaction_ids: [OTHER], copy_of_document_id: null } })
    expect(archive.copy).not.toHaveBeenCalled()
    expect(pins(findCalls)).toEqual([{ document: DOC, leaves: [OTHER] }])
  })

  it('gives the row a copy when another row took the document between the read and the pin', async () => {
    // Two approvals with copy at the same moment: both read that nobody holds it.
    const { supabase, findCalls, setTable } = books({ pinAnswers: ['changed', 'pinned'] })
    let reads = 0
    setTable('transactions', (chain) => {
      if (!has(chain, 'neq')) return { data: TX_ROW }
      reads += 1
      return { data: reads === 1 || eqArg(chain, 'document_id') !== DOC ? [] : [{ id: OTHER }] }
    })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC, { copy: true })

    expect(result).toMatchObject({ ok: true, data: { document_id: COPY, copy_of_document_id: DOC, moved_from_transaction_ids: [] } })
    expect(pins(findCalls)).toEqual([{ document: DOC, leaves: [] }, { document: COPY, leaves: [] }])
  })

  it('lets a proposal wait when another approval is booking the row that holds the document', async () => {
    const { supabase, findCalls } = books({ pinnedOn: [OTHER], pinAnswers: ['being_booked'] })
    const result = await attachDocumentToTransaction(ctxOf(supabase), TX, DOC)

    expect(result).toEqual({ ok: false, code: 'DOC_DETACH_CONCURRENT', returnToPending: true })
    // Asked once: that approval is not waited out here.
    expect(pins(findCalls)).toHaveLength(1)
    expect(findCalls('invoice_inbox_items', 'update')).toEqual([])
  })

  it('never takes the document off a row that got it after the first read', async () => {
    // An approval was shown a plain pin; another attach took the document meanwhile.
    const { supabase, findCalls, setTable } = books({ pinAnswers: ['changed', 'pinned'] })
    let reads = 0
    setTable('transactions', (chain) => {
      if (!has(chain, 'neq')) return { data: TX_ROW }
      reads += 1
      return { data: reads === 1 ? [] : [{ id: OTHER }] }
    })

    expect(await attachDocumentToTransaction(ctxOf(supabase), TX, DOC)).toEqual({ ok: false, code: 'DOC_DETACH_CONCURRENT', returnToPending: true })
    expect(pins(findCalls)).toEqual([{ document: DOC, leaves: [] }])
  })

  it('gives up after three attempts when the holders keep changing', async () => {
    const { supabase, findCalls } = books({ pinAnswers: ['changed'] })
    expect(await attachDocumentToTransaction(ctxOf(supabase), TX, DOC)).toEqual({ ok: false, code: 'DOC_DETACH_CONCURRENT', returnToPending: true })
    expect(pins(findCalls)).toHaveLength(3)
  })
})
