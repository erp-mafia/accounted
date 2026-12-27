import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/company-features/rollout', () => ({ companyFeatureRollout: vi.fn() }))
vi.mock('@/lib/env/inbox-one-question-switch', () => ({ isInboxOneQuestionEnabled: vi.fn() }))
vi.mock('@/lib/operations/inbox-question', () => ({ answerInboxDocument: vi.fn() }))
vi.mock('../lib/place-mailbox-item', () => ({ placeMailboxItem: vi.fn(), fileInOtherCompany: vi.fn() }))

import { companyFeatureRollout } from '@/lib/company-features/rollout'
import { isInboxOneQuestionEnabled } from '@/lib/env/inbox-one-question-switch'
import { answerInboxDocument } from '@/lib/operations/inbox-question'
import { fileInOtherCompany, placeMailboxItem } from '../lib/place-mailbox-item'
import { NUMBER_BATCH, QUESTION_BATCH, RECHECK_MIN_AGE_MS, recheckOpenMail } from '../lib/recheck-open-mail'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const OTHER = 'c0000000-0000-4000-8000-000000000002'
const OWNER = '60000000-0000-4000-8000-000000000001'
const NOW = Date.parse('2026-12-27T12:00:00Z')
const fileInto = vi.fn()
const log = { warn: vi.fn(), info: vi.fn() }

const itemId = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ id: itemId(i + 1), channel_context: { intake_source: 'mailbox', mail_mailbox: 'agaren@foretaget.example' } }))

type Chain = Array<{ method: string; args: unknown[] }>
const idOf = (chain: Chain) => chain.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1] as string

function setup(candidates: unknown[], opts: { proposed?: string[]; lost?: string[] } = {}) {
  const mock = createTableMockSupabase()
  mock.setTable('pending_operations', { data: (opts.proposed ?? []).map((id, i) => ({ id: `op-${i}`, inbox_item_id: id })) })
  mock.setTable('invoice_inbox_items', (chain) => {
    if (chain.some((c) => c.method === 'update')) return { data: opts.lost?.includes(idOf(chain)) ? [] : [{ id: idOf(chain) }] }
    return { data: candidates }
  })
  return { mock, supabase: mock.supabase as unknown as SupabaseClient }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(companyFeatureRollout).mockReturnValue([COMPANY])
  vi.mocked(isInboxOneQuestionEnabled).mockReturnValue(true)
  vi.mocked(answerInboxDocument).mockResolvedValue(null)
  vi.mocked(placeMailboxItem).mockResolvedValue(null)
})

describe('recheckOpenMail', () => {
  it('checks nothing when the switch names every company', async () => {
    vi.mocked(companyFeatureRollout).mockReturnValue('all')
    const { mock, supabase } = setup(rows(3))
    expect(await recheckOpenMail(supabase, fileInto, log, NOW)).toEqual({ companies: [], refused: 'every_company' })
    expect(mock.calls).toEqual([])
    expect(log.warn).toHaveBeenCalled()
  })

  it('reads nothing when no company is switched on', async () => {
    vi.mocked(companyFeatureRollout).mockReturnValue([])
    const { mock, supabase } = setup(rows(3))
    expect(await recheckOpenMail(supabase, fileInto, log, NOW)).toEqual({ companies: [] })
    expect(mock.calls).toEqual([])
  })

  it('asks the question about a batch of items older than a day, leaving the items a proposal names', async () => {
    const { mock, supabase } = setup(rows(QUESTION_BATCH + 2), { proposed: [itemId(2)] })
    vi.mocked(answerInboxDocument).mockImplementation(async (_s, _c, id) => (id === itemId(3) ? { left: true, action: 'copy', why: 'Samma kvitto igen' } : null))

    const summary = await recheckOpenMail(supabase, fileInto, log, NOW)

    expect(summary.companies).toEqual([{ companyId: COMPANY, mode: 'question', checked: QUESTION_BATCH, left: 1, remaining: 1 }])
    const asked = vi.mocked(answerInboxDocument).mock.calls.map((call) => call[2])
    expect(asked).toHaveLength(QUESTION_BATCH)
    expect(asked).not.toContain(itemId(2))
    expect(placeMailboxItem).not.toHaveBeenCalled()
    // Only items that arrived before the last day.
    expect(mock.findCall('invoice_inbox_items', 'lt')).toEqual(['created_at', new Date(NOW - RECHECK_MIN_AGE_MS).toISOString()])
    // Each claimed before it is asked: its door context kept, the stamp added, only where no pass stamped it.
    expect(mock.findCalls('invoice_inbox_items', 'update').map((a) => a[0])).toContainEqual({
      channel_context: { intake_source: 'mailbox', mail_mailbox: 'agaren@foretaget.example', rechecked_at: new Date(NOW).toISOString() },
    })
    expect(mock.findCalls('invoice_inbox_items', 'is')).toContainEqual(['channel_context->>rechecked_at', null])
  })

  it("files another company's document through the mailbox door the route hands it", async () => {
    const { supabase } = setup(rows(1))
    vi.mocked(answerInboxDocument).mockImplementation(async (_s, _c, _id, options) => {
      await options?.fileElsewhere?.({ companyId: OTHER, ownerUserId: OWNER })
      return { left: true, action: 'other_company', why: null }
    })
    await recheckOpenMail(supabase, fileInto, log, NOW)
    expect(fileInOtherCompany).toHaveBeenCalledWith(supabase, COMPANY, itemId(1), { companyId: OTHER, ownerUserId: OWNER }, fileInto)
  })

  it('without the one question, moves only on the buyer number and reads only mailbox purchases naming one by either number', async () => {
    vi.mocked(isInboxOneQuestionEnabled).mockReturnValue(false)
    vi.mocked(placeMailboxItem).mockImplementation(async (_s, _c, id) => (id === itemId(1) ? { to: 'other_company', companyId: OTHER } : null))
    const { mock, supabase } = setup(rows(NUMBER_BATCH + 5))

    const summary = await recheckOpenMail(supabase, fileInto, log, NOW)

    expect(summary.companies).toEqual([{ companyId: COMPANY, mode: 'number', checked: NUMBER_BATCH, left: 1, remaining: 5 }])
    expect(answerInboxDocument).not.toHaveBeenCalled()
    for (const call of vi.mocked(placeMailboxItem).mock.calls) expect(call[5]).toEqual({ numberOnly: true })
    expect(mock.findCalls('invoice_inbox_items', 'not')).toContainEqual(['channel_context->>mail_mailbox', 'is', null])
    // A buyer named by its VAT number alone counts too.
    expect(mock.findCall('invoice_inbox_items', 'or')).toEqual(['extracted_data->buyer->>orgNumber.not.is.null,extracted_data->buyer->>vatNumber.not.is.null'])
  })

  it('never asks about an item another pass claimed, and a failing item leaves the rest', async () => {
    const { supabase } = setup(rows(3), { lost: [itemId(1)] })
    vi.mocked(answerInboxDocument).mockImplementation(async (_s, _c, id) => {
      if (id === itemId(2)) throw new Error('boom')
      return null
    })
    const summary = await recheckOpenMail(supabase, fileInto, log, NOW)
    expect(vi.mocked(answerInboxDocument).mock.calls.map((call) => call[2])).toEqual([itemId(2), itemId(3)])
    expect(summary.companies[0]).toMatchObject({ checked: 1, left: 0, remaining: 0 })
    expect(log.info).toHaveBeenCalledWith('recheck done', { companyId: COMPANY, mode: 'question' })
  })

  it('skips a company whose items cannot be read this pass, and goes on to the next', async () => {
    vi.mocked(companyFeatureRollout).mockReturnValue([COMPANY, OTHER])
    const mock = createTableMockSupabase()
    mock.setTable('pending_operations', { data: [] })
    mock.setTable('invoice_inbox_items', (chain) => {
      const company = chain.find((c) => c.method === 'eq' && c.args[0] === 'company_id')?.args[1]
      if (chain.some((c) => c.method === 'update')) return { data: [{ id: idOf(chain) }] }
      return company === COMPANY ? { data: null, error: { message: 'timeout' } } : { data: rows(1) }
    })
    const summary = await recheckOpenMail(mock.supabase as unknown as SupabaseClient, fileInto, log, NOW)
    expect(summary.companies.map((c) => c.companyId)).toEqual([OTHER])
    expect(log.warn).toHaveBeenCalledWith('recheck: company skipped this pass', expect.objectContaining({ companyId: COMPANY }))
  })
})
