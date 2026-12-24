/**
 * What a person put back in the Inkorg stays there: an item the inflow sorter
 * took out (a mail read as no document, a copy, a private purchase) and a
 * person put back from Senast borttagna is not taken out again when its
 * reading is corrected or read again, and neither is an item the person
 * placed in any other way. The sorter's own steps run as they are; only the
 * two removals themselves are stand-ins.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, createRowsMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/env/inflow-sorter-switch', () => ({ isInflowSorterEnabled: () => true }))
vi.mock('../inbox-bank-match', () => ({ proposeBankMatchForInboxItem: vi.fn(async () => undefined) }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn().mockResolvedValue('event-1') }))
vi.mock('@/lib/documents/inbox-item-actions', async (original) => ({ ...(await original<object>()), deleteInboxItem: vi.fn() }))
vi.mock('@/lib/documents/document-actions', () => ({ removeDocument: vi.fn() }))
vi.mock('../inbox-copy', async (original) => {
  const actual = await original<typeof import('../inbox-copy')>()
  return { ...actual, removeCopyOfBookedPurchase: vi.fn(actual.removeCopyOfBookedPurchase) }
})
vi.mock('../inbox-private', async (original) => {
  const actual = await original<typeof import('../inbox-private')>()
  return { ...actual, takeOutPrivatePurchase: vi.fn(actual.takeOutPrivatePurchase) }
})

import { removeDocument } from '@/lib/documents/document-actions'
import { deleteInboxItem } from '@/lib/documents/inbox-item-actions'
import { removeCopyOfBookedPurchase } from '../inbox-copy'
import { takeOutPrivatePurchase } from '../inbox-private'
import { restoreInboxItem } from '../inbox-restore'
import { sortInboxItem } from '../inbox-sort'
import type { OperationContext } from '../types'

type Row = Record<string, unknown>
type Write = { table: string; method: string; row: unknown }

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const ITEM = '10000000-0000-4000-8000-000000000001'
const DOC = '20000000-0000-4000-8000-000000000001'
const USER = '60000000-0000-4000-8000-000000000001'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }

/** A receipt from the connected mailbox that was read as no business document: the sorter takes it out. */
const taken: Row = {
  id: ITEM,
  company_id: COMPANY,
  user_id: USER,
  document_id: DOC,
  status: 'received',
  source: 'mail_hunt',
  channel_context: { intake_source: 'mailbox', mail_mailbox: 'anna@example.se' },
  kind_hint: null,
  extracted_data: { documentKind: 'other', supplier: { name: null }, totals: { total: null } },
  email_body_text: 'Tack för besöket!',
  created_at: '2026-12-22T08:15:00.000Z',
}

/** The columns the table fills in itself. */
const OPEN: Row = {
  matched_transaction_id: null,
  created_supplier_invoice_id: null,
  created_journal_entry_id: null,
  routed_to_arkiv_at: null,
  document_hold: null,
  sorted_as: null,
  sort_reason: null,
  handled_at: null,
}

/** The document's file name: a file that came with the mail, or the mail's own text (its body rendering). */
const ATTACHED = 'kvitto.pdf'
const MAIL_TEXT = 'mail-Tack_for_besoket.pdf'

function company(items: Row[], fileName: string, writes: Write[] = []) {
  const { supabase } = createRowsMockSupabase(
    {
      suggestion_log: [{ company_id: COMPANY, created_at: '2026-12-22T09:00:00.000Z', actor_type: 'system', document_id: DOC, removed_item: taken, 'removed_item->>id': ITEM }],
      document_attachments: [{ id: DOC, company_id: COMPANY, file_name: fileName, sha256_hash: 'hash', journal_entry_id: null, entry: null }],
      invoice_inbox_items: items,
      supplier_invoices: [],
      expense_claims: [],
      transactions: [],
      suppliers: [],
    },
    writes,
  )
  return { supabase, companyId: COMPANY, userId: USER, log } as unknown as OperationContext
}

const sort = (item: Row, fileName = ATTACHED) => {
  const ctx = company([{ ...OPEN, ...item }], fileName)
  return sortInboxItem(ctx.supabase, COMPANY, ITEM, log)
}

/** The row a person's "put back" writes. */
async function putBack(fileName: string): Promise<Row> {
  const writes: Write[] = []
  expect(await restoreInboxItem(company([], fileName, writes), ITEM)).toMatchObject({ ok: true })
  return writes.find((w) => w.table === 'invoice_inbox_items' && w.method === 'insert')?.row as Row
}

function expectLeftAlone() {
  expect(deleteInboxItem).not.toHaveBeenCalled()
  expect(removeDocument).not.toHaveBeenCalled()
  expect(removeCopyOfBookedPurchase).not.toHaveBeenCalled()
  expect(takeOutPrivatePurchase).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(deleteInboxItem).mockResolvedValue({ ok: true, data: { id: ITEM, deleted: true } })
  vi.mocked(removeDocument).mockResolvedValue({ ok: true, data: { id: DOC, file_name: MAIL_TEXT, deleted: true } })
})

describe('an item a person put back', () => {
  it('stays when its amount is then corrected, though it still reads as no business document', async () => {
    await sort(taken)
    expect(deleteInboxItem).toHaveBeenCalledTimes(1)
    vi.mocked(deleteInboxItem).mockClear()

    const corrected = { ...(await putBack(ATTACHED)), extracted_data: { ...(taken.extracted_data as Row), totals: { total: 499 } } }

    expect(await sort(corrected)).toBeNull()
    expectLeftAlone()
  })

  it("stays when it is the mail's own text and is read again: that would be deleted for good", async () => {
    expect(await sort(await putBack(MAIL_TEXT), MAIL_TEXT)).toBeNull()
    expectLeftAlone()
  })

  it.each([
    ['put back in Inkommande', { sorted_as: 'inkommande', sort_reason: 'person_returned' }],
    ['marked Klar', { sorted_as: 'task', sort_reason: 'authority_letter', handled_at: '2026-12-22T10:00:00.000Z' }],
  ])('is not taken out when it was %s', async (_how, place) => {
    expect(await sort({ ...taken, ...place })).toBeNull()
    expectLeftAlone()
  })

  it('is not taken out while what the person decided cannot be read', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ error: { message: 'statement timeout' } })
    expect(await sortInboxItem(supabase as never, COMPANY, ITEM, log)).toBeNull()
    expect(findCall('invoice_inbox_items', 'select')).toEqual(['sort_reason, handled_at'])
    expectLeftAlone()
  })
})
