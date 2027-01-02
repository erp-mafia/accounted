/**
 * gnubok_settle_rot_rut_payout and a payout that looks booked: the refusal an
 * agent reads, the note the approver reads on a proposal that goes past it,
 * and the word the approval books on.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { OPENED, PERSON, TODAY, unopenedYear } from '@/lib/bookkeeping/__tests__/unopened-year'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createGatewaySupabase } from '@/tests/gateway-supabase'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

const matchMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/booking-review/rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/booking-review/rules')>()),
  loadActiveBookingReviewRules: async () => [],
}))
vi.mock('@/lib/invoices/rot-rut-match-transaction', () => ({ matchTransactionToRotRutPayout: (...args: unknown[]) => matchMock(...args) }))
vi.mock('@/lib/invoices/rot-rut-receivable', () => ({ getPayoutOreRounding: async () => ({ rounding: 0, invoiceCount: 1 }) }))
vi.mock('@/lib/invoices/rot-rut-payout-recognition', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/rot-rut-payout-recognition')>()),
  getPayoutRecognition: async () => ({ ok: true, recognition: null }),
}))

import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { tools } from '../server'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const COMPANY = id(1)
const USER = id(2)
const ROW = id(21)
const ENTRY = id(31)
const REQUEST = id(41)
const SEEN = { force: true, expected_duplicate_journal_entry_id: ENTRY }

const row = (rowId: string, over: Record<string, unknown> = {}) => ({
  id: rowId, company_id: COMPANY, date: '2026-11-14', amount: 3000, currency: 'SEK', description: 'SKATTEVERKET', cash_account_id: id(11),
  journal_entry_id: null, is_booked: false, is_ignored: false, import_source: 'manual', transaction_voucher_links: [], ...over,
})
const books = (more: Record<string, Record<string, unknown>[]> = {}) =>
  createGatewaySupabase({
    transactions: [row(ROW), row(id(22), { journal_entry_id: ENTRY, is_booked: true })],
    cash_accounts: [{ id: id(11), company_id: COMPANY, ledger_account: '1930', currency: 'SEK' }],
    journal_entries: [{ id: ENTRY, company_id: COMPANY, entry_date: '2026-11-14', voucher_series: 'A', voucher_number: 153, status: 'posted', source_type: 'bank_transaction' }],
    rot_rut_payout_requests: [{ id: REQUEST, company_id: COMPANY, name: 'ROT 41', deduction_type: 'rot', status: 'submitted', requested_total: 3000, decided_total: null, settlement_journal_entry_id: null }],
    ...more,
  })

const settleTool = tools.find((tool) => tool.name === 'gnubok_settle_rot_rut_payout')!
const stage = (db: ReturnType<typeof books>, args: Record<string, unknown> = {}) =>
  settleTool.execute({ transaction_id: ROW, request_ids: [REQUEST], ...args }, COMPANY, USER, db.supabase as SupabaseClient, { type: 'api_key' })

beforeEach(() => vi.clearAllMocks())

describe('staging a payout that looks booked', () => {
  it('stages nothing, and names the verifikat, the call that links the begäran to it and the word past it', async () => {
    const db = books()
    const refusal = (await stage(db).then(() => null, (err: unknown) => err)) as Error & { code: string }
    expect(refusal.code).toBe('TRANSACTION_BOOK_POSSIBLE_DUPLICATE')
    expect(refusal.message).toContain('A153')
    expect(refusal.message).toContain(`gnubok_link_rot_rut_payout_voucher (journal_entry_id ${ENTRY})`)
    expect(refusal.message).toContain(`expected_duplicate_journal_entry_id ${ENTRY}`)
    expect(refusal.message).toContain('ignore the row once the user agrees that it is a copy (gnubok_ignore_transaction)')
    expect(db.requests.some((r) => r.table === 'pending_operations' && r.method === 'POST')).toBe(false)
  })

  it('sends a key that cannot link the begäran to the user', async () => {
    const refusal = (await stage(books(), { __keyScopes: ['transactions:write'] }).then(() => null, (err: unknown) => err)) as Error
    expect(refusal.message).not.toContain('gnubok_link_rot_rut_payout_voucher')
    expect(refusal.message).toContain('ask the user to link the begäran')
  })

  it('stages it with the word, and tells the approver which verifikat it goes past', async () => {
    const db = books()
    await stage(db, SEEN).catch(() => undefined)
    const staged = db.requests.find((r) => r.table === 'pending_operations' && r.method === 'POST')?.body as { params: unknown; preview_data: Record<string, unknown> }
    expect(staged.params).toEqual({ transaction_id: ROW, request_ids: [REQUEST], ...SEEN })
    expect(staged.preview_data.compliance_warning).toContain('verifikat A153 (2026-11-14)')
  })
})

describe('staging a payout paid in a räkenskapsår nobody has opened', () => {
  it('names the year the approval opens, and opens none', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: TODAY })
    const db = books({ ...unopenedYear(COMPANY), transactions: [row(ROW, { date: '2027-01-04' })] })
    await runWithActor(PERSON, () => stage(db)).catch(() => undefined)
    vi.useRealTimers()
    const staged = db.requests.find((r) => r.table === 'pending_operations' && r.method === 'POST')?.body as { preview_data: Record<string, unknown> }
    expect(staged.preview_data).toMatchObject({ transaction_date: '2027-01-04', opens_fiscal_year: OPENED })
    expect(db.requests.some((r) => r.table === 'fiscal_periods' && r.method === 'POST')).toBe(false)
  })
})

describe('approving a settle_rot_rut_payout', () => {
  const approve = (params: Record<string, unknown> = {}) => {
    const op = { id: id(51), company_id: COMPANY, user_id: USER, operation_type: 'settle_rot_rut_payout', status: 'pending', params: { transaction_id: ROW, request_ids: [REQUEST], ...params } }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: op.id } }) // the claim
    return commitPendingOperation(supabase as unknown as SupabaseClient, USER, COMPANY, op as unknown as PendingOperation, { commitMethod: 'user_accept' })
  }

  it('books on the word the proposal carries', async () => {
    matchMock.mockResolvedValue({ ok: true, journalEntryId: id(33), amount: 3000, fullyPaid: true, requests: [{ id: REQUEST, status: 'paid' }], duplicateCheckUnread: false })
    await approve(SEEN)
    expect(matchMock.mock.calls[0]![3]).toMatchObject({ transactionId: ROW, requestIds: [REQUEST], duplicateOverride: SEEN })
  })

  it('takes no word from a proposal without one, and answers with the verifikat', async () => {
    matchMock.mockResolvedValue({
      ok: false, kind: 'code', code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE', messageSv: 'Utbetalningen ser redan ut att vara bokförd på verifikat A153.', messageEn: 'The payout already appears to be booked on A153.', details: { candidate: { journal_entry_id: ENTRY } },
    })
    const result = await approve()
    expect(matchMock.mock.calls[0]![3]).toMatchObject({ duplicateOverride: { force: false } })
    expect(result).toMatchObject({ status: 'rejected', code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE', error: expect.stringContaining('A153'), data: { message_en: expect.stringContaining('A153'), candidate: { journal_entry_id: ENTRY } } })
  })

  it('says it when the duplicate check could not be made', async () => {
    matchMock.mockResolvedValue({ ok: true, journalEntryId: id(33), amount: 3000, fullyPaid: true, requests: [{ id: REQUEST, status: 'paid' }], duplicateCheckUnread: true })
    expect(await approve()).toMatchObject({ data: { warnings: [{ code: 'DUPLICATE_CHECK_FAILED' }] } })
  })
})
