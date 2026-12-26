/**
 * linkDocumentCopyToVoucher (crm#1207): the same underlag on a second
 * verifikat, a rättelse resting on the original's invoice. A document row
 * holds one verifikat for good, so the second one gets a byte-identical copy
 * archived straight onto it; the source never moves. Agents used to re-upload
 * the file, met content dedupe, and changed a byte to get a new id.
 */
import { createHash } from 'node:crypto'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const download = vi.fn()
vi.mock('@/lib/auth/api-keys', () => ({
  createServiceClientNoCookies: () => ({ storage: { from: () => ({ download }) } }),
}))

const uploadDocument = vi.fn()
vi.mock('@/lib/core/documents/document-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/documents/document-service')>()),
  uploadDocument: (...args: unknown[]) => uploadDocument(...args),
}))

import { deterministicDocumentId } from '@/lib/core/documents/document-service'
import { archiveDocumentCopy, checkDocumentLink, copyUnderlagOffSpentEntry, linkDocumentCopyToVoucher, linkDocumentToVoucher, scopedDocumentCopyId } from '../link-document'

const DOC = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const JE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const ORIGINAL_JE = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const LINE = '11111111-1111-4111-8111-111111111111'
const PERIOD = '22222222-2222-4222-8222-222222222222'

const BYTES = new TextEncoder().encode('%PDF-1.7 the supplier invoice')
const SHA = createHash('sha256').update(BYTES).digest('hex')

const HELD_BY_ORIGINAL = {
  id: DOC, file_name: 'faktura.pdf', mime_type: 'application/pdf', journal_entry_id: ORIGINAL_JE, journal_entry_line_id: null,
}
const CORRECTION = {
  id: JE, entry_date: '2026-03-02', description: 'Rättelse A2', voucher_series: 'A', voucher_number: 27,
  status: 'posted', fiscal_period_id: PERIOD,
}
const OPEN_PERIOD = { id: PERIOD, period_start: '2025-09-01', is_closed: false, locked_at: null, closed_externally: false, closing_entry_id: null }
const SOURCE = {
  id: DOC, storage_path: 'documents/company-1/user-1/faktura.pdf', sha256_hash: SHA, file_name: 'faktura.pdf',
  mime_type: 'application/pdf', upload_source: 'api',
}

function supabaseFor(steps: Array<{ data: unknown; error?: unknown }>) {
  const mock = createQueuedMockSupabase()
  for (const step of steps) mock.enqueue({ data: step.data, error: step.error ?? null })
  return mock
}

const asClient = (s: unknown) => s as SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
  download.mockResolvedValue({ data: new Blob([BYTES]), error: null })
  uploadDocument.mockImplementation(async (_s, _u, _c, file: { name: string }, meta: Record<string, unknown>) => ({
    id: 'copy-1', file_name: file.name, journal_entry_id: meta.journal_entry_id, sha256_hash: SHA,
  }))
})

describe('checkDocumentLink with asCopy', () => {
  it('lets a document held by another verifikat through, without reading the holder', async () => {
    const { supabase, findCall } = supabaseFor([{ data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: OPEN_PERIOD }])

    const result = await checkDocumentLink(asClient(supabase), 'company-1', { document_id: DOC, journal_entry_id: JE }, { asCopy: true })

    expect(result.ok).toBe(true)
    expect(findCall('fiscal_periods', 'select')).toBeDefined()
  })
})

describe('linkDocumentCopyToVoucher', () => {
  it('copies nothing from a source row whose key is not inside the company', async () => {
    const { supabase } = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: OPEN_PERIOD },
      { data: { ...SOURCE, storage_path: 'documents/company-2/user-9/faktura.pdf' } },
      { data: [] },
    ])

    await expect(
      linkDocumentCopyToVoucher(asClient(supabase), 'company-1', 'user-1', { document_id: DOC, journal_entry_id: JE }),
    ).rejects.toThrow(/failed to read the source file/)
    expect(download).not.toHaveBeenCalled()
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it('archives a byte-identical copy on the verifikat, provenance kept, the source untouched', async () => {
    const { supabase, findCall } = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: OPEN_PERIOD }, // the link rules
      { data: SOURCE },                                                          // the source row
      { data: [] },                                                              // the verifikat holds no such bytes yet
    ])

    const result = await linkDocumentCopyToVoucher(asClient(supabase), 'company-1', 'user-1', { document_id: DOC, journal_entry_id: JE })

    expect(result).toMatchObject({ ok: true, reused: false, source_document_id: DOC, document: { id: 'copy-1', journal_entry_id: JE } })
    expect(download).toHaveBeenCalledWith(SOURCE.storage_path)
    expect(uploadDocument).toHaveBeenCalledTimes(1)
    const [, userId, companyId, file, meta] = uploadDocument.mock.calls[0]!
    expect([userId, companyId]).toEqual(['user-1', 'company-1'])
    expect(file).toMatchObject({ name: 'faktura.pdf', type: 'application/pdf' })
    expect(createHash('sha256').update(new Uint8Array(file.buffer)).digest('hex')).toBe(SHA)
    expect(meta).toEqual({
      upload_source: 'api',
      journal_entry_id: JE,
      linkBasis: { link_basis: 'user_confirmed', link_evidence: null },
      idempotency_key: `document-copy:${DOC}:${JE}`,
      extractionOwner: 'none',
    })
    // The source document is never written: its link is permanent.
    expect(findCall('document_attachments', 'update')).toBeUndefined()
  })

  it('gives the copy the type the source already has, so it never lands untyped', async () => {
    const { supabase } = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: OPEN_PERIOD },
      { data: { ...SOURCE, doc_type: 'bank_statement', journal_entry_id: ORIGINAL_JE, journal_entry_line_id: null } },
      { data: [] },
    ])

    await linkDocumentCopyToVoucher(asClient(supabase), 'company-1', 'user-1', { document_id: DOC, journal_entry_id: JE })

    expect(uploadDocument.mock.calls[0]![4]).toMatchObject({ doc_type: 'bank_statement' })
  })

  it('takes the type from the classification when the period lock kept it off the source row', async () => {
    const { supabase, findCall } = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: OPEN_PERIOD },
      { data: { ...SOURCE, doc_type: null, journal_entry_id: ORIGINAL_JE, journal_entry_line_id: null } },
      { data: [{ document_id: DOC, doc_type: 'tax_account_statement' }] }, // the current classification
      { data: [] },
    ])

    await linkDocumentCopyToVoucher(asClient(supabase), 'company-1', 'user-1', { document_id: DOC, journal_entry_id: JE })

    expect(findCall('document_classifications', 'select')).toBeDefined()
    expect(uploadDocument.mock.calls[0]![4]).toMatchObject({ doc_type: 'tax_account_statement' })
  })

  it('leaves the type off when the source has none, so the copy is typed as before', async () => {
    const { supabase } = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: OPEN_PERIOD },
      { data: { ...SOURCE, doc_type: null, journal_entry_id: null, journal_entry_line_id: null } },
      { data: [] },
    ])

    await linkDocumentCopyToVoucher(asClient(supabase), 'company-1', 'user-1', { document_id: DOC, journal_entry_id: JE })

    expect(uploadDocument.mock.calls[0]![4]).not.toHaveProperty('doc_type')
  })

  it('pins the copy to the line when one is given', async () => {
    const { supabase } = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: { id: LINE } }, { data: OPEN_PERIOD },
      { data: SOURCE }, { data: [] },
    ])

    await linkDocumentCopyToVoucher(asClient(supabase), 'company-1', 'user-1', { document_id: DOC, journal_entry_id: JE, journal_entry_line_id: LINE })

    expect(uploadDocument.mock.calls[0]![4]).toMatchObject({ journal_entry_id: JE, journal_entry_line_id: LINE })
  })

  it('writes nothing when the verifikat already holds these exact bytes (a retried approval)', async () => {
    const { supabase } = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: OPEN_PERIOD },
      { data: SOURCE },
      { data: [{ id: 'copy-1', journal_entry_id: JE, sha256_hash: SHA }] },
    ])

    const result = await linkDocumentCopyToVoucher(asClient(supabase), 'company-1', 'user-1', { document_id: DOC, journal_entry_id: JE })

    expect(result).toMatchObject({ ok: true, reused: true, document: { id: 'copy-1' } })
    expect(download).not.toHaveBeenCalled()
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it('never reuses a row of these bytes whose link was struck there, and keys the new copy past it', async () => {
    const { supabase } = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: OPEN_PERIOD },
      { data: SOURCE },
      { data: [{ id: 'struck-1', journal_entry_id: JE, sha256_hash: SHA, link_struck_at: '2026-11-27T10:00:00Z' }] },
    ])

    const result = await linkDocumentCopyToVoucher(asClient(supabase), 'company-1', 'user-1', { document_id: DOC, journal_entry_id: JE })

    expect(result).toMatchObject({ ok: true, reused: false, document: { id: 'copy-1' } })
    // The struck row took the plain key's id: the new copy's key names it.
    expect(uploadDocument.mock.calls[0]![4]).toMatchObject({ idempotency_key: `document-copy:${DOC}:${JE}:after:struck-1` })
  })

  it('refuses to copy a file whose bytes no longer match the archived hash', async () => {
    download.mockResolvedValue({ data: new Blob([new TextEncoder().encode('something else')]), error: null })
    const { supabase } = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: OPEN_PERIOD }, { data: SOURCE }, { data: [] },
    ])

    await expect(
      linkDocumentCopyToVoucher(asClient(supabase), 'company-1', 'user-1', { document_id: DOC, journal_entry_id: JE }),
    ).rejects.toThrow(/integrity check/)
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it('refuses a verifikat in a locked period before reading or writing any file', async () => {
    const { supabase } = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION },
      { data: { ...OPEN_PERIOD, is_closed: true, locked_at: '2026-09-01T00:00:00Z' } },
    ])

    const result = await linkDocumentCopyToVoucher(asClient(supabase), 'company-1', 'user-1', { document_id: DOC, journal_entry_id: JE })

    expect(result).toMatchObject({ ok: false, code: 'PERIOD_LOCKED' })
    expect(download).not.toHaveBeenCalled()
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it('answers NOT_FOUND for a verifikat outside the company', async () => {
    const { supabase } = supabaseFor([{ data: HELD_BY_ORIGINAL }, { data: null }])

    const result = await linkDocumentCopyToVoucher(asClient(supabase), 'company-1', 'user-1', { document_id: DOC, journal_entry_id: JE })

    expect(result).toEqual({ ok: false, code: 'NOT_FOUND', details: { resource: 'journal_entry', field: 'journal_entry_id' } })
    expect(uploadDocument).not.toHaveBeenCalled()
  })
})

describe('scopedDocumentCopyId', () => {
  it('is the id archiveDocumentCopy\'s key gives the copy, one per company, source and scope', async () => {
    const { supabase } = supabaseFor([{ data: { ...SOURCE, doc_type: 'invoice' } }])
    await archiveDocumentCopy(asClient(supabase), 'company-1', 'user-1', DOC, 'transaction:t-1')
    const { idempotency_key: key } = uploadDocument.mock.calls[0]![4] as { idempotency_key: string }
    const archivedAs = await deterministicDocumentId('company-1', key, SHA)

    expect(await scopedDocumentCopyId('company-1', DOC, SHA, 'transaction:t-1')).toBe(archivedAs)
    expect(await scopedDocumentCopyId('company-1', DOC, SHA, 'transaction:t-2')).not.toBe(archivedAs)
    expect(await scopedDocumentCopyId('company-1', JE, SHA, 'transaction:t-1')).not.toBe(archivedAs)
    expect(await scopedDocumentCopyId('company-2', DOC, SHA, 'transaction:t-1')).not.toBe(archivedAs)
  })
})

describe('linkDocumentToVoucher with copy (crm#1171 item 9): the one door every caller uses', () => {
  const HOLDER = { status: 'posted', voucher_series: 'A', voucher_number: 22 }
  const input = { document_id: DOC, journal_entry_id: JE, copy: true }

  it('copies a document another verifikat holds, naming the source; the source is never written', async () => {
    const { supabase, findCall } = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: HOLDER }, // the plain check: held elsewhere
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: OPEN_PERIOD }, // the copy's rules
      { data: SOURCE }, { data: [] },
    ])

    const result = await linkDocumentToVoucher(asClient(supabase), 'company-1', input, { userId: 'user-1' })

    expect(result).toMatchObject({ ok: true, dryRun: false, copy_of_document_id: DOC, document: { id: 'copy-1', journal_entry_id: JE } })
    expect(uploadDocument).toHaveBeenCalledTimes(1)
    expect(findCall('document_attachments', 'update')).toBeUndefined()
  })

  it('a dry run says a copy would be made and writes nothing', async () => {
    const { supabase } = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: HOLDER },
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: OPEN_PERIOD },
    ])

    const result = await linkDocumentToVoucher(asClient(supabase), 'company-1', input, { dryRun: true })

    expect(result).toMatchObject({ ok: true, dryRun: true, copy_of_document_id: DOC })
    expect(download).not.toHaveBeenCalled()
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it('links a free document itself: no copy when nothing else holds it', async () => {
    const { supabase } = supabaseFor([
      { data: { ...HELD_BY_ORIGINAL, journal_entry_id: null } }, { data: CORRECTION }, { data: OPEN_PERIOD },
    ])

    const result = await linkDocumentToVoucher(asClient(supabase), 'company-1', input, { dryRun: true })

    expect(result).toMatchObject({ ok: true, dryRun: true, copy_of_document_id: null })
  })

  it('without copy, a document another verifikat holds is refused as before', async () => {
    const { supabase } = supabaseFor([{ data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: HOLDER }])

    const result = await linkDocumentToVoucher(asClient(supabase), 'company-1', { document_id: DOC, journal_entry_id: JE }, { userId: 'user-1' })

    expect(result).toMatchObject({ ok: false, code: 'DOC_LINK_ALREADY_LINKED', details: { current_journal_entry_id: ORIGINAL_JE } })
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it('refuses a copy into a locked period, and never copies without the acting user', async () => {
    const locked = supabaseFor([
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: HOLDER },
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: { ...OPEN_PERIOD, locked_at: '2026-09-01T00:00:00Z' } },
    ])
    expect(await linkDocumentToVoucher(asClient(locked.supabase), 'company-1', input, { userId: 'user-1' }))
      .toMatchObject({ ok: false, code: 'PERIOD_LOCKED' })

    const noUser = supabaseFor([{ data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: HOLDER }])
    await expect(linkDocumentToVoucher(asClient(noUser.supabase), 'company-1', input)).rejects.toThrow(/acting user/)
    expect(uploadDocument).not.toHaveBeenCalled()
  })
})

describe('copyUnderlagOffSpentEntry', () => {
  const BASIS = { link_basis: 'system_derived', link_evidence: { rule_id: 'inbox_item_bank_row_match' } } as never
  const HELD = { journal_entry_id: ORIGINAL_JE, is_current_version: true, sha256_hash: SHA }
  const entry = (id: string, status: string) => ({ id, status, user_id: `booker-of-${id}` })
  const copy = (steps: Array<{ data: unknown; error?: unknown }>) => {
    const mock = supabaseFor(steps)
    return { ...mock, result: copyUnderlagOffSpentEntry(asClient(mock.supabase), 'company-1', DOC, JE, BASIS) }
  }

  it.each(['reversed', 'cancelled'])('gives the verifikat a copy when the document sits on a %s one, filed by who booked it', async (status) => {
    const { result } = copy([
      { data: HELD },
      { data: [entry(ORIGINAL_JE, status), entry(JE, 'posted')] },
      { data: [] },
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: OPEN_PERIOD },
      { data: { ...SOURCE, doc_type: 'receipt' } },
      { data: [] },
    ])

    await expect(result).resolves.toBe(true)
    expect(uploadDocument).toHaveBeenCalledTimes(1)
    const [, userId, , , metadata] = uploadDocument.mock.calls[0]!
    expect(userId).toBe(`booker-of-${JE}`)
    expect(metadata).toMatchObject({ journal_entry_id: JE, linkBasis: BASIS })
  })

  it.each([
    ['the holder still books something', [{ data: HELD }, { data: [entry(ORIGINAL_JE, 'posted'), entry(JE, 'posted')] }]],
    ['the holder cannot be read', [{ data: HELD }, { data: [entry(JE, 'posted')] }]],
    ['the new verifikat is itself reversed', [{ data: HELD }, { data: [entry(ORIGINAL_JE, 'reversed'), entry(JE, 'reversed')] }]],
    ['the document is a superseded version', [{ data: { ...HELD, is_current_version: false } }]],
    ['a person struck it from the verifikat', [{ data: HELD }, { data: [entry(ORIGINAL_JE, 'reversed'), entry(JE, 'posted')] }, { data: [{ link_struck_at: '2026-03-05T10:00:00Z' }] }]],
    ['no verifikat holds the document', [{ data: { journal_entry_id: null } }]],
    ['the verifikat holds the document itself', [{ data: { journal_entry_id: JE } }]],
  ])('copies nothing when %s', async (_when, steps) => {
    await expect(copy(steps).result).resolves.toBe(false)
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it('throws on a failed read and on a locked period, so no caller reads them as done', async () => {
    await expect(copy([{ data: null, error: { code: '57014', message: 'timeout' } }]).result).rejects.toThrow()
    await expect(copy([
      { data: HELD },
      { data: [entry(ORIGINAL_JE, 'reversed'), entry(JE, 'posted')] },
      { data: [] },
      { data: HELD_BY_ORIGINAL }, { data: CORRECTION }, { data: { ...OPEN_PERIOD, is_closed: true } },
    ]).result).rejects.toThrow('PERIOD_LOCKED')
    expect(uploadDocument).not.toHaveBeenCalled()
  })
})
