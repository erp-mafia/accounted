import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

const linkDocumentCopyToVoucher = vi.fn()
const checkDocumentLink = vi.fn()
vi.mock('@/lib/documents/link-document', () => ({
  linkDocumentCopyToVoucher: (...args: unknown[]) => linkDocumentCopyToVoucher(...args),
  checkDocumentLink: (...args: unknown[]) => checkDocumentLink(...args),
}))
const resolvePeriodStatusForDate = vi.fn()
vi.mock('@/lib/core/bookkeeping/period-status', () => ({
  resolvePeriodStatusForDate: (...args: unknown[]) => resolvePeriodStatusForDate(...args),
}))

import { previewDocumentStrike, strikeDocumentLink } from '../strike-link'

/**
 * Striking the link of an underlag attached to the wrong verifikat: the rules
 * the app asks before anything is written, the copy before the strike, and
 * the trigger's refusals read back as codes. The database rules themselves are
 * tests/pg/document-link-strike.pg.test.ts.
 */

const DOC = '11111111-1111-4111-8111-111111111111'
const WRONG = '22222222-2222-4222-8222-222222222222'
const RIGHT = '33333333-3333-4333-8333-333333333333'
const COPY = '44444444-4444-4444-8444-444444444444'

type Calls = { method: string; args: unknown[] }[]
const eqValue = (chain: Calls, column: string) => chain.find((c) => c.method === 'eq' && c.args[0] === column)?.args[1]
const isUpdate = (chain: Calls) => chain.some((c) => c.method === 'update')

function setup(overrides: {
  doc?: Record<string, unknown> | null
  wrongStatus?: string | null
  right?: Record<string, unknown> | null
  txPin?: boolean
  siPin?: boolean
  update?: { data: unknown; error?: unknown }
  /** The document as a read after the update finds it. */
  reread?: Record<string, unknown> | null
} = {}) {
  const doc = overrides.doc === undefined
    ? { id: DOC, journal_entry_id: WRONG, is_current_version: true, link_struck_at: null }
    : overrides.doc
  const struck = {
    id: DOC,
    file_name: 'kvitto.pdf',
    journal_entry_id: WRONG,
    link_struck_at: '2026-11-27T10:00:00Z',
    link_struck_by: 'user-1',
    link_struck_reason: 'Hör till A12',
    link_struck_copy_id: COPY,
  }
  let updated = false
  return createTableMockSupabase({
    document_attachments: (chain) => {
      if (isUpdate(chain)) {
        updated = true
        return overrides.update ?? { data: struck }
      }
      return { data: updated && overrides.reread !== undefined ? overrides.reread : doc }
    },
    journal_entries: (chain) => {
      const id = eqValue(chain, 'id')
      if (id === WRONG) {
        return { data: overrides.wrongStatus === null ? null : { id: WRONG, status: overrides.wrongStatus ?? 'posted', entry_date: '2026-09-02' } }
      }
      return { data: overrides.right === undefined ? { id: RIGHT, status: 'posted' } : overrides.right }
    },
    transactions: { data: overrides.txPin ? [{ id: 'tx-1' }] : [] },
    supplier_invoices: { data: overrides.siPin ? [{ id: 'si-1' }] : [] },
  })
}

const input = { document_id: DOC, journal_entry_id: RIGHT, reason: '  Hör till A12  ' }

describe('strikeDocumentLink', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resolvePeriodStatusForDate.mockResolvedValue({ period_id: 'p1', status: 'open', lock_date: null })
    linkDocumentCopyToVoucher.mockResolvedValue({
      ok: true,
      document: { id: COPY, journal_entry_id: RIGHT },
      source_document_id: DOC,
      target: {},
      reused: false,
    })
  })

  it('gives the right verifikat its copy, then strikes the link with the reason and the copy', async () => {
    const { supabase, findCalls } = setup()

    const result = await strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', input)

    expect(result).toEqual({
      ok: true,
      document: expect.objectContaining({ id: DOC, journal_entry_id: WRONG, link_struck_copy_id: COPY }),
      copy: { id: COPY, journal_entry_id: RIGHT, reused: false },
    })
    expect(linkDocumentCopyToVoucher).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', {
      document_id: DOC,
      journal_entry_id: RIGHT,
    })
    const [update] = findCalls('document_attachments', 'update')[0] as [Record<string, unknown>]
    expect(update).toMatchObject({ link_struck_by: 'user-1', link_struck_reason: 'Hör till A12', link_struck_copy_id: COPY })
    // Nothing moves: the update names only the strike's own columns.
    expect(Object.keys(update).sort()).toEqual(['link_struck_at', 'link_struck_by', 'link_struck_copy_id', 'link_struck_reason'])
    // Only an unstruck row is struck, on the verifikat the checks read.
    expect(findCalls('document_attachments', 'is')).toContainEqual(['link_struck_at', null])
    expect(findCalls('document_attachments', 'eq')).toContainEqual(['journal_entry_id', WRONG])
    // The window is read for the date of the verifikat that holds the document.
    expect(resolvePeriodStatusForDate).toHaveBeenCalledWith(supabase, 'company-1', '2026-09-02')
  })

  it.each([
    ['a document on no verifikat', { doc: { id: DOC, journal_entry_id: null, is_current_version: true, link_struck_at: null } }, 'DOC_STRIKE_NOT_LINKED'],
    ['a link already struck', { doc: { id: DOC, journal_entry_id: WRONG, is_current_version: true, link_struck_at: '2026-11-01T00:00:00Z' } }, 'DOC_STRIKE_ALREADY_STRUCK'],
    ['an old version', { doc: { id: DOC, journal_entry_id: WRONG, is_current_version: false, link_struck_at: null } }, 'DOC_STRIKE_NOT_CURRENT'],
    ['a draft verifikat', { wrongStatus: 'draft' }, 'DOC_STRIKE_NOT_POSTED'],
    ['a right verifikat that is not posted', { right: { id: RIGHT, status: 'draft' } }, 'DOC_STRIKE_TARGET_NOT_POSTED'],
    ['the underlag of a bank transaction', { txPin: true }, 'DOC_STRIKE_PINNED_TRANSACTION'],
    ['the original underlag of a supplier invoice', { siPin: true }, 'DOC_STRIKE_PINNED_SUPPLIER_INVOICE'],
  ] as const)('refuses %s before anything is written', async (_label, overrides, code) => {
    const { supabase, findCalls } = setup(overrides as Parameters<typeof setup>[0])

    const result = await strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', input)

    expect(result).toEqual({ ok: false, code })
    expect(linkDocumentCopyToVoucher).not.toHaveBeenCalled()
    expect(findCalls('document_attachments', 'update')).toEqual([])
  })

  it('refuses the verifikat the document is already on as the right one', async () => {
    const { supabase } = setup()
    const result = await strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', {
      ...input,
      journal_entry_id: WRONG,
    })
    expect(result).toEqual({ ok: false, code: 'DOC_STRIKE_SAME_VERIFIKAT' })
  })

  it('answers not found for a document or a right verifikat the company does not have', async () => {
    const missingDoc = setup({ doc: null })
    expect(await strikeDocumentLink(missingDoc.supabase as unknown as SupabaseClient, 'company-1', 'user-1', input)).toEqual({
      ok: false,
      code: 'NOT_FOUND',
      resource: 'document',
    })
    const missingEntry = setup({ right: null })
    expect(await strikeDocumentLink(missingEntry.supabase as unknown as SupabaseClient, 'company-1', 'user-1', input)).toEqual({
      ok: false,
      code: 'NOT_FOUND',
      resource: 'journal_entry',
    })
  })

  it('refuses a blank reason', async () => {
    const { supabase } = setup()
    expect(
      await strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', { ...input, reason: '   ' }),
    ).toEqual({ ok: false, code: 'DOC_STRIKE_REASON_REQUIRED' })
  })

  it('refuses outside the window of a rättelse in the same verifikat, before the copy', async () => {
    resolvePeriodStatusForDate.mockResolvedValue({ period_id: 'p1', status: 'locked', lock_date: '2026-09-30' })
    const { supabase, findCalls } = setup()

    const result = await strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', input)

    expect(result).toEqual({ ok: false, code: 'DOC_STRIKE_PERIOD_LOCKED' })
    expect(linkDocumentCopyToVoucher).not.toHaveBeenCalled()
    expect(findCalls('document_attachments', 'update')).toEqual([])
  })

  it('strikes nothing when the right verifikat cannot take the copy', async () => {
    linkDocumentCopyToVoucher.mockResolvedValue({ ok: false, code: 'PERIOD_LOCKED', details: { period: {} } })
    const { supabase, findCalls } = setup()

    const result = await strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', input)

    expect(result).toEqual({ ok: false, code: 'DOC_STRIKE_TARGET_PERIOD_LOCKED' })
    expect(findCalls('document_attachments', 'update')).toEqual([])
  })

  it('reads the trigger\'s refusal back as its code', async () => {
    const { supabase } = setup({
      update: { data: null, error: { code: 'P0001', message: 'DOC_STRIKE_PERIOD_LOCKED: the verifikat of document x is in a closed or locked period' } },
    })
    expect(await strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', input)).toEqual({
      ok: false,
      code: 'DOC_STRIKE_PERIOD_LOCKED',
    })
  })

  it.each([
    ['DOC_STRIKE_PINNED: document x is the original underlag of a supplier invoice', 'DOC_STRIKE_PINNED_SUPPLIER_INVOICE'],
    ['DOC_STRIKE_PINNED: document x is the underlag of a bank transaction', 'DOC_STRIKE_PINNED_TRANSACTION'],
    ['DOC_STRIKE_COPY_INVALID: the copy named for document x is not the same underlag on another posted verifikat', 'DOC_STRIKE_COPY_INVALID'],
    ['DOC_STRIKE_ACTOR_REQUIRED: a strike names a member of the company as the person who made it', 'DOC_STRIKE_ACTOR_REQUIRED'],
  ] as const)('reads a refusal that raced past the checks (%s)', async (message, code) => {
    const { supabase } = setup({ update: { data: null, error: { code: 'P0001', message } } })
    expect(await strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', input)).toEqual({ ok: false, code })
  })

  it('answers already struck when another strike of the same link won', async () => {
    const { supabase } = setup({
      update: { data: null },
      reread: { journal_entry_id: WRONG },
    })
    expect(await strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', input)).toEqual({
      ok: false,
      code: 'DOC_STRIKE_ALREADY_STRUCK',
    })
  })

  it('answers holder changed when a correction carried the document on while the copy was made', async () => {
    const { supabase } = setup({
      update: { data: null },
      reread: { journal_entry_id: '55555555-5555-4555-8555-555555555555' },
    })
    expect(await strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', input)).toEqual({
      ok: false,
      code: 'DOC_STRIKE_HOLDER_CHANGED',
    })
  })

  it('throws a database failure that is no rule', async () => {
    const { supabase } = setup({ update: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } } })
    await expect(strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', input)).rejects.toThrow()
  })
})

describe('previewDocumentStrike', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resolvePeriodStatusForDate.mockResolvedValue({ period_id: 'p1', status: 'open', lock_date: null })
    checkDocumentLink.mockResolvedValue({ ok: true, target: {} })
  })

  function previewSetup(overrides: Parameters<typeof setup>[0] = {}) {
    return setup({
      doc: { id: DOC, file_name: 'kvitto.pdf', journal_entry_id: WRONG, is_current_version: true, link_struck_at: null },
      right: { id: RIGHT, status: 'posted', voucher_series: 'A', voucher_number: 37 },
      ...overrides,
    })
  }

  it('answers what the strike would do from the same rules, and writes nothing', async () => {
    const { supabase, findCalls } = previewSetup()

    const result = await previewDocumentStrike(supabase as unknown as SupabaseClient, 'company-1', input)

    expect(result).toEqual({
      ok: true,
      preview: {
        document_id: DOC,
        file_name: 'kvitto.pdf',
        struck_on: { journal_entry_id: WRONG, voucher_series: null, voucher_number: null },
        copy_to: { journal_entry_id: RIGHT, voucher_series: 'A', voucher_number: 37 },
        reason: 'Hör till A12',
      },
    })
    // The copy's own link rules are asked, as a copy, without storing it.
    expect(checkDocumentLink).toHaveBeenCalledWith(supabase, 'company-1', { document_id: DOC, journal_entry_id: RIGHT }, { asCopy: true })
    expect(linkDocumentCopyToVoucher).not.toHaveBeenCalled()
    expect(findCalls('document_attachments', 'update')).toEqual([])
    expect(resolvePeriodStatusForDate).toHaveBeenCalledWith(supabase, 'company-1', '2026-09-02')
  })

  it('refuses a right verifikat in a locked period, as the strike would', async () => {
    checkDocumentLink.mockResolvedValue({ ok: false, code: 'PERIOD_LOCKED', details: {} })
    const { supabase } = previewSetup()

    const result = await previewDocumentStrike(supabase as unknown as SupabaseClient, 'company-1', input)

    expect(result).toEqual({ ok: false, code: 'DOC_STRIKE_TARGET_PERIOD_LOCKED' })
  })

  it.each([
    ['the underlag of a bank transaction', { txPin: true }, 'DOC_STRIKE_PINNED_TRANSACTION'],
    ['a draft verifikat', { wrongStatus: 'draft' }, 'DOC_STRIKE_NOT_POSTED'],
  ] as const)('refuses %s before the copy is asked about', async (_label, overrides, code) => {
    const { supabase } = previewSetup(overrides as Parameters<typeof setup>[0])

    const result = await previewDocumentStrike(supabase as unknown as SupabaseClient, 'company-1', input)

    expect(result).toEqual({ ok: false, code })
    expect(checkDocumentLink).not.toHaveBeenCalled()
  })

  it('refuses a locked period of the verifikat holding the document', async () => {
    resolvePeriodStatusForDate.mockResolvedValue({ period_id: 'p1', status: 'locked', lock_date: null })
    const { supabase } = previewSetup()

    const result = await previewDocumentStrike(supabase as unknown as SupabaseClient, 'company-1', input)

    expect(result).toEqual({ ok: false, code: 'DOC_STRIKE_PERIOD_LOCKED' })
    expect(checkDocumentLink).not.toHaveBeenCalled()
  })
})

describe('strikeDocumentLink with the verifikat the caller saw', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resolvePeriodStatusForDate.mockResolvedValue({ period_id: 'p1', status: 'open', lock_date: null })
    linkDocumentCopyToVoucher.mockResolvedValue({
      ok: true,
      document: { id: COPY, journal_entry_id: RIGHT },
      source_document_id: DOC,
      target: {},
      reused: false,
    })
  })

  it('refuses a document that is on another verifikat now, before anything is written', async () => {
    const { supabase, findCalls } = setup()

    const result = await strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', {
      ...input,
      holder_journal_entry_id: '55555555-5555-4555-8555-555555555555',
    })

    expect(result).toEqual({ ok: false, code: 'DOC_STRIKE_HOLDER_CHANGED' })
    expect(linkDocumentCopyToVoucher).not.toHaveBeenCalled()
    expect(findCalls('document_attachments', 'update')).toEqual([])
  })

  it('strikes when the document is still on that verifikat', async () => {
    const { supabase } = setup()

    const result = await strikeDocumentLink(supabase as unknown as SupabaseClient, 'company-1', 'user-1', {
      ...input,
      holder_journal_entry_id: WRONG,
    })

    expect(result.ok).toBe(true)
  })

  it('reads a verifikat id the same in either case, as the database does', async () => {
    // The database answers ids in lower case; a caller may send them upper case.
    const holder = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'
    const sameHolder = setup({ doc: { id: DOC, journal_entry_id: holder, is_current_version: true, link_struck_at: null } })
    const struck = await strikeDocumentLink(sameHolder.supabase as unknown as SupabaseClient, 'company-1', 'user-1', {
      ...input,
      holder_journal_entry_id: holder.toUpperCase(),
    })
    expect(struck.ok).toBe(true)

    const onItself = setup({ doc: { id: DOC, journal_entry_id: holder, is_current_version: true, link_struck_at: null } })
    const refused = await strikeDocumentLink(onItself.supabase as unknown as SupabaseClient, 'company-1', 'user-1', {
      ...input,
      journal_entry_id: holder.toUpperCase(),
    })
    expect(refused).toEqual({ ok: false, code: 'DOC_STRIKE_SAME_VERIFIKAT' })
    expect(onItself.findCalls('document_attachments', 'update')).toEqual([])
  })
})
