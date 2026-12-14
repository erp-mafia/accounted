import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, type FakeDb, type FakeRpc } from './fake-db'
import { eventBus } from '@/lib/events'

/**
 * The link of a card expense to a verifikat booked by hand: the rules are
 * the database's (spend_item_link_verdict, link_spend_item_to_entry, covered
 * by tests/pg/spend-link-hand-booked.pg.test.ts); here what the application
 * does around them: the pins, the mapping of each refusal, the receipts and
 * the dry run that writes nothing.
 */
const h = vi.hoisted(() => {
  const state = {
    db: null as unknown as FakeDb,
    admin: vi.fn(),
    adminRpc: vi.fn(),
    checkDocumentLink: vi.fn(),
    linkDocumentToVoucher: vi.fn(),
  }
  state.admin.mockImplementation(() => ({ rpc: state.adminRpc }))
  return state
})

vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: h.admin }))
vi.mock('@/lib/documents/link-document', () => ({
  checkDocumentLink: h.checkDocumentLink,
  linkDocumentToVoucher: h.linkDocumentToVoucher,
}))

import { linkLateSpendReceipts, linkSpendItemToVoucher, listSpendVoucherCandidates, readSpendItemLinkState, spendItemTakesLink } from '../link-entry'

const COMPANY = 'company-1'
const SHA = 'a'.repeat(64)
const ENTRY = 'je-hand'
const RELEASED = 'je-kortkop'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never

function ctx() {
  return { supabase: h.db.client as never, companyId: COMPANY, userId: 'user-1', log }
}

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 'item-1',
    company_id: COMPANY,
    raw_sha256: SHA,
    journal_entry_id: null,
    document_ids: ['doc-1'],
    amount: '625.00',
    currency: 'SEK',
    ...overrides,
  }
}

function verdict(
  answer: Partial<{
    verdict: string
    current_entry_id: string | null
    released_entry_id: string | null
    storno_entry_id: string | null
    released_entry_ids: string[] | null
    amount_matches: boolean | null
  }>,
): FakeRpc {
  return () => ({
    data: [{ verdict: 'ok', current_entry_id: null, released_entry_id: null, storno_entry_id: null, released_entry_ids: [], amount_matches: true, ...answer }],
    error: null,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  h.db = createFakeDb({
    spend_items: [item()],
    journal_entries: [{ id: ENTRY, company_id: COMPANY, voucher_series: 'A', voucher_number: 43, entry_date: '2026-10-06', description: 'Kundlunch' }],
    document_attachments: [{ id: 'doc-1', company_id: COMPANY, journal_entry_id: null, sha256_hash: 'f'.repeat(64), link_struck_at: null, is_current_version: true }],
  })
  h.db.rpcs.spend_item_link_verdict = verdict({})
  h.checkDocumentLink.mockResolvedValue({ ok: true, target: {} })
  h.linkDocumentToVoucher.mockResolvedValue({ ok: true, dryRun: false, copy_of_document_id: null })
  h.adminRpc.mockResolvedValue({ data: [{ outcome: 'linked', released_entry_id: null, storno_entry_id: null }], error: null })
})

describe('linkSpendItemToVoucher', () => {
  it('previews the link and the receipts without writing anything, and names what the approval pins', async () => {
    const outcome = await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY }, { dryRun: true })
    expect(outcome).toEqual({
      ok: true,
      dryRun: true,
      preview: {
        item_id: 'item-1',
        raw_sha256: SHA,
        current_entry_id: null,
        released_entry_id: null,
        storno_entry_id: null,
        amount: 625,
        currency: 'SEK',
        amount_matches: true,
        journal_entry: { id: ENTRY, voucher_series: 'A', voucher_number: 43, entry_date: '2026-10-06', description: 'Kundlunch' },
        receipts: { link: 1, copy: 0, already_underlag: 0, missing: 0 },
      },
    })
    expect(h.db.rpcCalls).toEqual([{ fn: 'spend_item_link_verdict', args: { p_company_id: COMPANY, p_item_id: 'item-1', p_entry_id: ENTRY } }])
    expect(h.checkDocumentLink).toHaveBeenCalledWith(h.db.client, COMPANY, { document_id: 'doc-1', journal_entry_id: ENTRY }, { asCopy: false })
    expect(h.admin).not.toHaveBeenCalled()
    expect(h.linkDocumentToVoucher).not.toHaveBeenCalled()
    expect(h.db.updates).toEqual([])
  })

  it('links through the write, then makes the receipt the verifikat’s underlag', async () => {
    const outcome = await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })
    expect(outcome).toEqual({
      ok: true,
      data: {
        item_id: 'item-1',
        journal_entry_id: ENTRY,
        voucher_series: 'A',
        voucher_number: 43,
        entry_date: '2026-10-06',
        linked_documents: 1,
        copied_documents: 0,
        released_entry_id: null,
      },
    })
    expect(h.adminRpc).toHaveBeenCalledWith('link_spend_item_to_entry', {
      p_company_id: COMPANY,
      p_item_id: 'item-1',
      p_entry_id: ENTRY,
      p_user_id: 'user-1',
      p_expected_raw_sha256: SHA,
      p_current_entry_id: null,
      p_link_basis: 'user_confirmed',
      p_link_evidence: null,
    })
    expect(h.linkDocumentToVoucher).toHaveBeenCalledWith(
      expect.anything(),
      COMPANY,
      { document_id: 'doc-1', journal_entry_id: ENTRY, copy: false },
      { userId: 'user-1' },
    )
    // The expense row itself is written only by the RPC.
    expect(h.db.updates).toEqual([])
  })

  it('copies a receipt the reversed verifikat keeps, after a plain storno released the expense', async () => {
    h.db.tables.spend_items[0] = item({ journal_entry_id: RELEASED })
    h.db.tables.document_attachments[0].journal_entry_id = RELEASED
    h.db.rpcs.spend_item_link_verdict = verdict({ current_entry_id: RELEASED, released_entry_id: RELEASED, storno_entry_id: 'je-storno', released_entry_ids: [RELEASED] })
    h.adminRpc.mockResolvedValue({ data: [{ outcome: 'linked', released_entry_id: RELEASED, storno_entry_id: 'je-storno' }], error: null })
    h.linkDocumentToVoucher.mockResolvedValue({ ok: true, dryRun: false, copy_of_document_id: 'doc-1' })

    const preview = await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY }, { dryRun: true })
    expect(preview).toMatchObject({ ok: true, preview: { current_entry_id: RELEASED, released_entry_id: RELEASED, receipts: { link: 0, copy: 1 } } })
    expect(h.checkDocumentLink).toHaveBeenCalledWith(h.db.client, COMPANY, { document_id: 'doc-1', journal_entry_id: ENTRY }, { asCopy: true })

    const outcome = await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY, expected_current_entry_id: RELEASED })
    expect(outcome).toMatchObject({ ok: true, data: { copied_documents: 1, linked_documents: 0, released_entry_id: RELEASED } })
    expect(h.adminRpc.mock.calls[0][1]).toMatchObject({ p_current_entry_id: RELEASED })
    expect(h.linkDocumentToVoucher.mock.calls[0][2]).toEqual({ document_id: 'doc-1', journal_entry_id: ENTRY, copy: true })
  })

  it('copies a receipt off the Kortköp verifikat when the link names a later hand booking a storno released too', async () => {
    // Kortköp verifikat RELEASED, reversed; hand booking je-hand linked, then reversed as well.
    h.db.tables.spend_items[0] = item({ journal_entry_id: 'je-hand' })
    h.db.tables.document_attachments[0].journal_entry_id = RELEASED
    h.db.rpcs.spend_item_link_verdict = verdict({
      current_entry_id: 'je-hand',
      released_entry_id: 'je-hand',
      storno_entry_id: 'je-storno-2',
      released_entry_ids: [RELEASED, 'je-hand'],
    })
    const preview = await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY }, { dryRun: true })
    expect(preview).toMatchObject({ ok: true, preview: { current_entry_id: 'je-hand', released_entry_id: 'je-hand', receipts: { copy: 1 } } })
  })

  it('reads the release from the verifikat the rules name, also when a deleted link left the expense without one', async () => {
    h.db.tables.spend_items[0] = item({ journal_entry_id: null })
    h.db.tables.document_attachments[0].journal_entry_id = RELEASED
    h.db.rpcs.spend_item_link_verdict = verdict({ released_entry_id: RELEASED, storno_entry_id: 'je-storno', released_entry_ids: [RELEASED] })
    const preview = await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY }, { dryRun: true })
    expect(preview).toMatchObject({ ok: true, preview: { current_entry_id: null, released_entry_id: RELEASED, receipts: { copy: 1 } } })
  })

  it('leaves a receipt the verifikat already holds, by row or by bytes', async () => {
    h.db.tables.document_attachments.push({ id: 'doc-own', company_id: COMPANY, journal_entry_id: ENTRY, sha256_hash: 'f'.repeat(64), link_struck_at: null, is_current_version: true })
    const outcome = await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY }, { dryRun: true })
    expect(outcome).toMatchObject({ ok: true, preview: { receipts: { link: 0, copy: 0, already_underlag: 1 } } })
    expect(h.checkDocumentLink).not.toHaveBeenCalled()
  })

  it('refuses a receipt that is another verifikat’s underlag, or one struck from this verifikat', async () => {
    h.db.tables.document_attachments[0].journal_entry_id = 'je-other'
    expect(await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })).toEqual({
      ok: false,
      code: 'SPEND_LINK_RECEIPT_CONFLICT',
      details: { document_id: 'doc-1', journal_entry_id: 'je-other', struck: false },
    })
    h.db.tables.document_attachments[0].journal_entry_id = ENTRY
    h.db.tables.document_attachments[0].link_struck_at = '2026-11-01T10:00:00Z'
    expect(await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })).toMatchObject({
      ok: false,
      code: 'SPEND_LINK_RECEIPT_CONFLICT',
      details: { struck: true },
    })
    expect(h.adminRpc).not.toHaveBeenCalled()
  })

  it('waits while the verifikat’s period takes no underlag, rather than leave it without the receipt', async () => {
    h.checkDocumentLink.mockResolvedValue({ ok: false, code: 'PERIOD_LOCKED', details: { period: { period_start: '2026-01-01' } } })
    expect(await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })).toEqual({
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { journal_entry_id: ENTRY, period_start: '2026-01-01' },
    })
    expect(h.adminRpc).not.toHaveBeenCalled()
  })

  it('asks the person to confirm a verifikat that books no line of the expense amount', async () => {
    h.db.rpcs.spend_item_link_verdict = verdict({ amount_matches: false })
    expect(await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })).toEqual({
      ok: false,
      code: 'SPEND_LINK_AMOUNT_DIFFERS',
      details: { item_id: 'item-1', journal_entry_id: ENTRY, amount: 625, currency: 'SEK' },
    })
    expect(await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY, confirm_amount_difference: true })).toMatchObject({ ok: true })
  })

  it('maps every refusal of the rules to its error', async () => {
    const cases: Array<[string, string]> = [
      ['already_booked', 'SPEND_ITEM_ALREADY_BOOKED'],
      ['not_bookable', 'SPEND_ITEM_NOT_BOOKABLE'],
      ['not_received', 'SPEND_ITEM_NOT_RECEIVED'],
      ['entry_not_found', 'SPEND_LINK_ENTRY_NOT_FOUND'],
      ['entry_not_posted', 'SPEND_LINK_ENTRY_NOT_POSTED'],
      ['entry_not_hand_booked', 'SPEND_LINK_ENTRY_NOT_HAND_BOOKED'],
      ['entry_corrected', 'SPEND_LINK_ENTRY_CORRECTED'],
      ['entry_taken', 'SPEND_LINK_ENTRY_TAKEN'],
      ['entry_before_storno', 'SPEND_LINK_ENTRY_BEFORE_STORNO'],
    ]
    for (const [answer, code] of cases) {
      h.db.rpcs.spend_item_link_verdict = verdict({ verdict: answer })
      expect(await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })).toMatchObject({ ok: false, code })
    }
    expect(h.adminRpc).not.toHaveBeenCalled()
  })

  it('answers what the write found when it differs from the read: another link, a newer export', async () => {
    h.adminRpc.mockResolvedValue({ data: [{ outcome: 'entry_taken', released_entry_id: null, storno_entry_id: null }], error: null })
    expect(await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })).toMatchObject({ ok: false, code: 'SPEND_LINK_ENTRY_TAKEN' })
    h.adminRpc.mockResolvedValue({ data: [{ outcome: 'changed', released_entry_id: null, storno_entry_id: null }], error: null })
    expect(await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })).toMatchObject({ ok: false, code: 'SPEND_ITEM_CHANGED' })
    h.adminRpc.mockResolvedValue({ data: null, error: { code: '57014', message: 'timeout' } })
    expect(await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })).toEqual({ ok: false, code: 'SPEND_LINK_FAILED' })
    expect(h.linkDocumentToVoucher).not.toHaveBeenCalled()
  })

  it('refuses a version or a link the person did not see, before any rule is read', async () => {
    expect(await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY, expected_raw_sha256: 'b'.repeat(64) })).toEqual({
      ok: false,
      code: 'SPEND_ITEM_CHANGED',
      details: { raw_sha256: SHA },
    })
    expect(await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY, expected_current_entry_id: RELEASED })).toMatchObject({
      ok: false,
      code: 'SPEND_ITEM_CHANGED',
    })
    expect(h.db.rpcCalls).toEqual([])
  })

  it('answers an unknown expense as not found and an unread rule as a read failure', async () => {
    expect(await linkSpendItemToVoucher(ctx(), { item_id: 'nope', journal_entry_id: ENTRY })).toEqual({
      ok: false,
      code: 'SPEND_ITEM_NOT_FOUND',
      details: { item_id: 'nope' },
    })
    h.db.rpcs.spend_item_link_verdict = () => ({ data: null, error: { code: '57014', message: 'timeout' } })
    expect(await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })).toEqual({ ok: false, code: 'SPEND_READ_FAILED' })
  })

  it('makes a receipt a later export brought while the link was written underlag too', async () => {
    h.adminRpc.mockImplementation(async () => {
      // The sync stores the receipt on the released expense just before the write commits.
      h.db.tables.spend_items[0].document_ids = ['doc-1', 'doc-late']
      h.db.tables.document_attachments.push({ id: 'doc-late', company_id: COMPANY, journal_entry_id: null, sha256_hash: 'e'.repeat(64), link_struck_at: null, is_current_version: true })
      return { data: [{ outcome: 'linked', released_entry_id: null, storno_entry_id: null }], error: null }
    })
    const outcome = await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })
    expect(outcome).toMatchObject({ ok: true, data: { linked_documents: 2 } })
    expect(outcome).not.toHaveProperty('warnings')
    expect(h.linkDocumentToVoucher.mock.calls.map((call) => call[2])).toEqual([
      { document_id: 'doc-1', journal_entry_id: ENTRY, copy: false },
      { document_id: 'doc-late', journal_entry_id: ENTRY, copy: false },
    ])
  })

  it('says so when a receipt a later export brought during the write cannot become underlag', async () => {
    h.adminRpc.mockImplementation(async () => {
      h.db.tables.spend_items[0].document_ids = ['doc-1', 'doc-held']
      h.db.tables.document_attachments.push({ id: 'doc-held', company_id: COMPANY, journal_entry_id: 'je-other', sha256_hash: 'e'.repeat(64), link_struck_at: null, is_current_version: true })
      return { data: [{ outcome: 'linked', released_entry_id: null, storno_entry_id: null }], error: null }
    })
    const outcome = await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })
    expect(outcome).toMatchObject({ ok: true, data: { linked_documents: 1 }, warnings: [{ code: 'SPEND_ITEM_RECEIPT_NOT_LINKED' }] })
    expect(h.linkDocumentToVoucher).toHaveBeenCalledTimes(1)
  })

  it('keeps the link and says so when a receipt cannot become underlag after it', async () => {
    h.db.tables.spend_items[0] = item({ document_ids: ['doc-1', 'doc-gone'] })
    h.linkDocumentToVoucher.mockRejectedValue(new Error('trigger refused'))
    const outcome = await linkSpendItemToVoucher(ctx(), { item_id: 'item-1', journal_entry_id: ENTRY })
    expect(outcome).toMatchObject({
      ok: true,
      data: { linked_documents: 0 },
      warnings: [{ code: 'SPEND_ITEM_RECEIPT_NOT_LINKED' }],
    })
  })
})

describe('linkLateSpendReceipts', () => {
  const late = (documentIds: string[]) =>
    linkLateSpendReceipts(h.db.client as never, COMPANY, { itemId: 'item-1', entryId: ENTRY, documentIds, userId: 'user-owner' }, log)

  it('makes the receipts the verifikat’s underlag as the system derived them, not as a person named it', async () => {
    expect(await late(['doc-1'])).toBe('taken')
    expect(h.linkDocumentToVoucher).toHaveBeenCalledWith(
      h.db.client,
      COMPANY,
      { document_id: 'doc-1', journal_entry_id: ENTRY, copy: false },
      { userId: 'user-owner', linkBasis: expect.objectContaining({ link_basis: 'system_derived' }) },
    )
  })

  it('leaves a receipt the verifikat already holds as it is', async () => {
    h.db.tables.document_attachments[0].journal_entry_id = ENTRY
    expect(await late(['doc-1'])).toBe('taken')
    expect(h.linkDocumentToVoucher).not.toHaveBeenCalled()
  })

  it('answers refused, linking nothing, when a receipt is another verifikat’s or the period takes no underlag', async () => {
    h.db.tables.document_attachments[0].journal_entry_id = 'je-other'
    expect(await late(['doc-1'])).toBe('refused')
    h.db.tables.document_attachments[0].journal_entry_id = null
    h.checkDocumentLink.mockResolvedValue({ ok: false, code: 'PERIOD_LOCKED', details: { period: { period_start: '2026-01-01' } } })
    expect(await late(['doc-1'])).toBe('refused')
    expect(h.linkDocumentToVoucher).not.toHaveBeenCalled()
  })

  it('answers refused when the link path refuses the receipt', async () => {
    h.linkDocumentToVoucher.mockResolvedValue({ ok: false, code: 'DOC_LINK_ALREADY_LINKED' })
    expect(await late(['doc-1'])).toBe('refused')
  })

  // A failure decides nothing: the sync leaves the export unanswered and links on the next delivery.
  it('answers failed, not refused, when a read or the link write fails', async () => {
    h.linkDocumentToVoucher.mockRejectedValue(new Error('connection reset'))
    expect(await late(['doc-1'])).toBe('failed')
    h.checkDocumentLink.mockRejectedValue(new Error('connection reset'))
    expect(await late(['doc-1'])).toBe('failed')
  })
})

describe('spendItemTakesLink', () => {
  it('says whether the rules let the expense take a link now, and that nothing is decided when they cannot be read', async () => {
    expect(await spendItemTakesLink(h.db.client as never, COMPANY, 'item-1', log)).toBe('taken')
    h.db.rpcs.spend_item_link_verdict = verdict({ verdict: 'already_booked' })
    expect(await spendItemTakesLink(h.db.client as never, COMPANY, 'item-1', log)).toBe('refused')
    h.db.rpcs.spend_item_link_verdict = () => ({ data: null, error: { code: '57014', message: 'timeout' } })
    expect(await spendItemTakesLink(h.db.client as never, COMPANY, 'item-1', log)).toBe('failed')
    expect(h.db.rpcCalls.at(-1)).toEqual({ fn: 'spend_item_link_verdict', args: { p_company_id: COMPANY, p_item_id: 'item-1', p_entry_id: null } })
  })
})

describe('listSpendVoucherCandidates', () => {
  it('offers the candidates the rules allow, the amount first', async () => {
    h.db.rpcs.spend_item_link_candidates = () => ({
      data: [{ journal_entry_id: ENTRY, entry_date: '2026-10-06', voucher_series: 'A', voucher_number: 43, description: 'Kundlunch', source_type: 'manual', amount_matches: true }],
      error: null,
    })
    expect(await listSpendVoucherCandidates(ctx(), { item_id: 'item-1' })).toEqual({
      ok: true,
      data: {
        linkable: true,
        candidates: [{ journal_entry_id: ENTRY, entry_date: '2026-10-06', voucher_series: 'A', voucher_number: 43, description: 'Kundlunch', source_type: 'manual', amount_matches: true }],
      },
    })
    expect(h.db.rpcCalls.at(-1)).toEqual({
      fn: 'spend_item_link_candidates',
      args: { p_company_id: COMPANY, p_item_id: 'item-1', p_days: 60, p_limit: 50, p_voucher_series: null, p_voucher_number: null },
    })
  })

  it('looks a typed voucher number up through the rules, at any date; text that names none, or a number no verifikat carries, finds nothing', async () => {
    h.db.rpcs.spend_item_link_candidates = () => ({
      data: [{ journal_entry_id: 'je-a43', entry_date: '2026-03-02', voucher_series: 'A', voucher_number: 43, description: 'A', source_type: 'manual', amount_matches: false }],
      error: null,
    })
    const outcome = await listSpendVoucherCandidates(ctx(), { item_id: 'item-1', voucher: { series: 'A', number: 43 } })
    expect(outcome).toMatchObject({ ok: true, data: { candidates: [{ journal_entry_id: 'je-a43', amount_matches: false }] } })
    expect(h.db.rpcCalls.at(-1)).toMatchObject({ fn: 'spend_item_link_candidates', args: { p_voucher_series: 'A', p_voucher_number: 43 } })
    expect(await listSpendVoucherCandidates(ctx(), { item_id: 'item-1', voucher: { series: null, number: 7 } })).toMatchObject({ ok: true })
    expect(h.db.rpcCalls.at(-1)).toMatchObject({ args: { p_voucher_series: null, p_voucher_number: 7 } })

    const calls = h.db.rpcCalls.length
    expect(await listSpendVoucherCandidates(ctx(), { item_id: 'item-1', voucher: null })).toEqual({ ok: true, data: { candidates: [], linkable: true } })
    expect(await listSpendVoucherCandidates(ctx(), { item_id: 'item-1', voucher: { series: 'A', number: 3_000_000_000 } })).toEqual({
      ok: true,
      data: { candidates: [], linkable: true },
    })
    // Only the rules were read, never the candidate list.
    expect(h.db.rpcCalls.slice(calls).map((call) => call.fn)).toEqual(['spend_item_link_verdict', 'spend_item_link_verdict'])
  })

  it('offers nothing for an expense that may take no link, and answers an unknown one as not found', async () => {
    h.db.rpcs.spend_item_link_verdict = verdict({ verdict: 'already_booked' })
    expect(await listSpendVoucherCandidates(ctx(), { item_id: 'item-1' })).toEqual({ ok: true, data: { candidates: [], linkable: false } })
    h.db.rpcs.spend_item_link_verdict = verdict({ verdict: 'item_not_found' })
    expect(await listSpendVoucherCandidates(ctx(), { item_id: 'nope' })).toMatchObject({ ok: false, code: 'SPEND_ITEM_NOT_FOUND' })
  })
})

describe('readSpendItemLinkState', () => {
  it('says whether the expense may take a link, and which reversed verifikat released it', async () => {
    h.db.tables.journal_entries.push({ id: RELEASED, company_id: COMPANY, status: 'reversed', voucher_series: 'A', voucher_number: 12, source_type: 'spend_item' })
    h.db.rpcs.spend_item_link_verdict = verdict({ current_entry_id: RELEASED, released_entry_id: RELEASED, storno_entry_id: 'je-storno', released_entry_ids: [RELEASED], amount_matches: null })
    expect(await readSpendItemLinkState(h.db.client as never, COMPANY, { id: 'item-1', journal_entry_id: RELEASED })).toEqual({
      linkable: true,
      released_entry_id: RELEASED,
      storno_entry_id: 'je-storno',
      entry: { id: RELEASED, status: 'reversed', voucher_series: 'A', voucher_number: 12, source_type: 'spend_item' },
    })
    // No link: the release is shown from the Kortköp verifikat.
    expect(await readSpendItemLinkState(h.db.client as never, COMPANY, { id: 'item-1', journal_entry_id: null })).toMatchObject({
      released_entry_id: RELEASED,
      entry: { id: RELEASED, status: 'reversed' },
    })
    h.db.rpcs.spend_item_link_verdict = () => ({ data: null, error: { code: 'PGRST202', message: 'missing' } })
    expect(await readSpendItemLinkState(h.db.client as never, COMPANY, { id: 'item-1', journal_entry_id: null })).toBeNull()
  })
})
