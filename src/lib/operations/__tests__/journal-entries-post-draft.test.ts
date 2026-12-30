/**
 * journal-entries.post-draft: an agent posts a verifikat that already exists
 * as a draft, in the series and on the date it was saved with, instead of
 * copying it. The sequence is the app's own "Bokför" on a draft
 * (lib/operations/draft-posting.ts); these tests pin it through the
 * operation: only drafts, never past a lock, the booking-time warnings at
 * staging and again at approval, the draft the approver saw or nothing, and
 * the engine's commitEntry as the only writer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeJournalEntry } from '@/tests/helpers'

vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/bookkeeping/engine')>()
  return { ...actual, commitEntry: vi.fn() }
})
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOpenBankRowsToVoucher: vi.fn(),
}))
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: vi.fn().mockResolvedValue('event-1'),
}))
vi.mock('@/lib/skatteverket/skattekonto-draft-release', () => ({
  releaseSkattekontoRowsTheDraftNoLongerBooks: vi.fn(),
}))

import { commitEntry } from '@/lib/bookkeeping/engine'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { createLogger } from '@/lib/logger'
import { planStagedOperation } from '@/lib/operations/stage'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { linkOpenBankRowsToVoucher } from '@/lib/reconciliation/voucher-bank-link'
import { releaseSkattekontoRowsTheDraftNoLongerBooks } from '@/lib/skatteverket/skattekonto-draft-release'
import { journalEntriesPostDraft } from '../journal-entries'
import type { OperationContext } from '../types'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ENTRY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const PERIOD_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const DOCUMENT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const line = (account_number: string, debit_amount: number, credit_amount: number, sort_order: number) => ({
  account_number,
  debit_amount,
  credit_amount,
  line_description: null,
  currency: 'SEK',
  amount_in_currency: null,
  exchange_rate: null,
  dimensions: {},
  sort_order,
})

/** A bank fee saved as a draft in series B. Its lines come back in no order. */
const DRAFT = {
  id: ENTRY_ID,
  status: 'draft',
  entry_date: '2026-05-12',
  description: 'Bankavgift maj',
  voucher_series: 'B',
  fiscal_period_id: PERIOD_ID,
  source_type: 'manual',
  notes: null,
  lines: [line('1930', 0, 61.25, 1), line('6570', 61.25, 0, 0)],
}

/** VAT above 25 % of what it applies to: INPUT_VAT_ABOVE_RATE. */
const VAT_TOO_HIGH = [line('5460', 195.7, 0, 0), line('2641', 135.3, 0, 1), line('1930', 0, 331, 2)]

const OPEN_YEAR = {
  id: PERIOD_ID,
  name: '2026',
  period_start: '2026-01-01',
  period_end: '2026-12-31',
  is_closed: false,
  locked_at: null,
}

function setup(draft: unknown = DRAFT, tables: Record<string, { data: unknown }> = {}) {
  const mock = createTableMockSupabase({
    journal_entries: { data: draft },
    fiscal_periods: { data: OPEN_YEAR },
    company_settings: { data: { bookkeeping_locked_through: null, vat_registered: false } },
    chart_of_accounts: {
      data: [
        { account_number: '1930', account_name: 'Företagskonto' },
        { account_number: '6570', account_name: 'Bankkostnader' },
      ],
    },
    document_attachments: { data: [] },
    ...tables,
  })
  const ctx: OperationContext = {
    supabase: mock.supabase as never,
    companyId: COMPANY_ID,
    userId: 'user-1',
    log: createLogger('test'),
  }
  return { ...mock, ctx }
}

const input = { journal_entry_id: ENTRY_ID }
const stage = journalEntriesPostDraft.mcp!.stage!

/** Stage the draft as the MCP door does: the dry run, then the plan's params and preview. */
async function staged(ctx: OperationContext, args: Record<string, unknown> = input) {
  const outcome = await journalEntriesPostDraft.run(ctx, args as never, { dryRun: true })
  if (!outcome.ok || !outcome.dryRun) throw new Error(`not staged: ${JSON.stringify(outcome)}`)
  return planStagedOperation(stage as never, args, outcome.preview)
}

const approve = (ctx: OperationContext, params: Record<string, unknown>) =>
  journalEntriesPostDraft.run(ctx, params as never, { dryRun: false })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(commitEntry).mockResolvedValue(
    makeJournalEntry({
      id: ENTRY_ID,
      status: 'posted',
      voucher_series: 'B',
      voucher_number: 12,
      entry_date: DRAFT.entry_date,
      fiscal_period_id: PERIOD_ID,
    }),
  )
  vi.mocked(linkOpenBankRowsToVoucher).mockResolvedValue({ linked: 0, suggested: 0 })
  vi.mocked(releaseSkattekontoRowsTheDraftNoLongerBooks).mockResolvedValue(null)
})

describe('journal-entries.post-draft: contract', () => {
  it('is a high-risk bookkeeping:write that stages over MCP as post_draft_entry', () => {
    expect(journalEntriesPostDraft.kind).toBe('write')
    expect(journalEntriesPostDraft.scope).toBe('bookkeeping:write')
    expect(journalEntriesPostDraft.risk).toBe('high')
    expect(journalEntriesPostDraft.mcp?.name).toBe('gnubok_post_draft_entry')
    expect(stage.pendingType).toBe('post_draft_entry')
    // Never a direct write, and no v1 door beside the hand-written commit route.
    expect(journalEntriesPostDraft.mcp?.direct).toBeUndefined()
    expect(journalEntriesPostDraft.http).toBeUndefined()
  })

  it('refuses an id that is not a UUID and a warning code that does not exist (validation, 400)', () => {
    expect(journalEntriesPostDraft.input.safeParse({ journal_entry_id: 'B-12' }).success).toBe(false)
    expect(
      journalEntriesPostDraft.input.safeParse({ ...input, acknowledged_warnings: ['ANYTHING'] }).success,
    ).toBe(false)
  })
})

describe('journal-entries.post-draft: staging', () => {
  it('shows the draft as it stands, in its own series and on its own date, and posts nothing', async () => {
    const { ctx } = setup()

    const plan = await staged(ctx)

    expect(plan.pendingType).toBe('post_draft_entry')
    expect(String(plan.title)).toBe('Bokför utkast: Bankavgift maj')
    expect(plan.preview).toMatchObject({
      journal_entry_id: ENTRY_ID,
      entry_date: '2026-05-12',
      description: 'Bankavgift maj',
      voucher_series: 'B',
      total_debit: 61.25,
      total_credit: 61.25,
      line_count: 2,
      document_attached: false,
    })
    // In the order the draft holds them, with their accounts named.
    expect((plan.preview.lines as Array<Record<string, unknown>>).map((l) => [l.account_number, l.account_name, l.debit_amount, l.credit_amount])).toEqual([
      ['6570', 'Bankkostnader', 61.25, 0],
      ['1930', 'Företagskonto', 0, 61.25],
    ])
    // Pinned for the approval, not shown.
    expect(plan.params).toEqual({ journal_entry_id: ENTRY_ID, draft_fingerprint: expect.any(String) })
    expect(plan.preview).not.toHaveProperty('draft_fingerprint')
    expect(journalEntriesPostDraft.input.safeParse(plan.params).success).toBe(true)
    expect(commitEntry).not.toHaveBeenCalled()
  })

  it('reads the draft in this company only', async () => {
    const { ctx, findCalls } = setup()

    await staged(ctx)

    expect(findCalls('journal_entries', 'eq')).toEqual(
      expect.arrayContaining([
        ['company_id', COMPANY_ID],
        ['id', ENTRY_ID],
      ]),
    )
  })

  it('notes a typed draft without underlag, and shows the document of one that has it', async () => {
    const without = await staged(setup().ctx)
    expect(without.extras.complianceNote).toMatch(/BFL 5 kap 6§/)

    const withDocument = await staged(setup(DRAFT, { document_attachments: { data: [{ id: DOCUMENT_ID }] } }).ctx)
    expect(withDocument.preview).toMatchObject({ document_id: DOCUMENT_ID, document_attached: true })
    expect(withDocument.extras.complianceNote).toBeUndefined()
  })

  it('says nothing of a missing underlag for the payment of an invoice that holds its file', async () => {
    const payment = { ...DRAFT, lines: [line('2440', 480, 0, 0), line('2893', 0, 480, 1)] }
    const invoice = { id: 'si-1', supplier_invoice_number: 'F-77', arrival_number: 1, currency: 'SEK', registration_journal_entry_id: null }
    const args = { ...input, acknowledged_warnings: ['OPEN_INVOICE_COVERS_POSTING'] }

    const backed = await staged(
      setup(payment, {
        supplier_invoices: { data: [{ ...invoice, document_id: DOCUMENT_ID, document: { journal_entry_id: 'je-registration' } }] },
      }).ctx,
      args,
    )
    expect(backed.extras.complianceNote).toBeUndefined()
    expect(backed.preview.underlag_on_invoices).toEqual({ kind: 'supplier', invoice_ids: ['si-1'] })
    expect(backed.extras.next).toMatchObject({ tool: 'gnubok_link_supplier_invoice_to_voucher' })

    const unbacked = await staged(
      setup(payment, { supplier_invoices: { data: [{ ...invoice, document_id: null, document: null }] } }).ctx,
      args,
    )
    expect(unbacked.extras.complianceNote).toMatch(/BFL 5 kap 6§/)
  })

  it('answers JOURNAL_ENTRY_NOT_FOUND for an entry outside this company (404)', async () => {
    const { ctx } = setup(null)

    const outcome = await journalEntriesPostDraft.run(ctx, input, { dryRun: true })

    expect(outcome).toMatchObject({ ok: false, code: 'JOURNAL_ENTRY_NOT_FOUND' })
  })

  it.each(['posted', 'reversed', 'cancelled'])('refuses a %s entry: it is not a draft', async (status) => {
    const { ctx } = setup({ ...DRAFT, status })

    const outcome = await journalEntriesPostDraft.run(ctx, input, { dryRun: true })

    expect(outcome).toMatchObject({ ok: false, code: 'CANNOT_POST_NON_DRAFT', details: { currentStatus: status } })
  })

  it('refuses a draft that does not balance', async () => {
    const { ctx } = setup({ ...DRAFT, lines: [line('6570', 61.25, 0, 0), line('1930', 0, 60, 1)] })

    const outcome = await journalEntriesPostDraft.run(ctx, input, { dryRun: true })

    expect(outcome).toMatchObject({ ok: false, code: 'JOURNAL_ENTRY_NOT_BALANCED' })
  })

  it('answers PERIOD_LOCKED for a draft in a locked period and behind the company lock date', async () => {
    const locked = setup(DRAFT, { fiscal_periods: { data: { ...OPEN_YEAR, locked_at: '2026-06-01T00:00:00Z' } } })
    expect(await journalEntriesPostDraft.run(locked.ctx, input, { dryRun: true })).toMatchObject({
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { reason: 'period_locked_at_set', entry_date: DRAFT.entry_date },
    })

    const behind = setup(DRAFT, { company_settings: { data: { bookkeeping_locked_through: '2026-06-30' } } })
    expect(await journalEntriesPostDraft.run(behind.ctx, input, { dryRun: true })).toMatchObject({
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { reason: 'company_lock_date_covers' },
    })
  })

  // Posted from here, the row the flow books (a month, a depreciation, a
  // skattekonto row) would stay open and be booked again.
  it.each(['accrual', 'currency_revaluation', 'year_end', 'system', 'tax_account', 'bank_transaction'])(
    'refuses a draft another flow left behind (%s)',
    async (source_type) => {
      const { ctx } = setup({ ...DRAFT, source_type })

      const outcome = await journalEntriesPostDraft.run(ctx, input, { dryRun: true })

      expect(outcome).toMatchObject({ ok: false, code: 'DRAFT_BELONGS_TO_FLOW', details: { source_type } })
    },
  )

  it('pins only the warnings the person was shown, never a code the agent sent beside them', async () => {
    const plan = await staged(setup().ctx, { ...input, acknowledged_warnings: ['POSSIBLE_DUPLICATE_VOUCHER'] })

    expect(plan.params).not.toHaveProperty('acknowledged_warnings')
    expect(plan.preview).not.toHaveProperty('voucher_warnings')
  })

  it('asks for the booking-time warnings, and stages with the codes the person confirmed', async () => {
    const { ctx } = setup({ ...DRAFT, lines: VAT_TOO_HIGH })

    const refused = await journalEntriesPostDraft.run(ctx, input, { dryRun: true })
    expect(refused).toMatchObject({
      ok: false,
      code: 'VOUCHER_NEEDS_CONFIRMATION',
      details: { warnings: [expect.objectContaining({ code: 'INPUT_VAT_ABOVE_RATE' })] },
    })

    const plan = await staged(ctx, { ...input, acknowledged_warnings: ['INPUT_VAT_ABOVE_RATE'] })
    expect(plan.params.acknowledged_warnings).toEqual(['INPUT_VAT_ABOVE_RATE'])
    // The approver reads what was confirmed.
    expect(plan.preview.voucher_warnings).toEqual([expect.objectContaining({ code: 'INPUT_VAT_ABOVE_RATE' })])
  })
})

describe('journal-entries.post-draft: approval', () => {
  it('posts the draft itself through the engine, and answers its number and series', async () => {
    const { ctx, supabase } = setup()
    const { params } = await staged(ctx)

    const outcome = await approve(ctx, params)

    // No commit method of its own: the engine stamps the approver's.
    expect(commitEntry).toHaveBeenCalledTimes(1)
    expect(commitEntry).toHaveBeenCalledWith(supabase, COMPANY_ID, 'user-1', ENTRY_ID)
    expect(outcome).toEqual({
      ok: true,
      data: {
        journal_entry_id: ENTRY_ID,
        voucher_series: 'B',
        voucher_number: 12,
        entry_date: '2026-05-12',
        fiscal_period_id: PERIOD_ID,
      },
    })
  })

  it('releases the skattekonto rows the draft no longer books before posting it, and says so', async () => {
    const { ctx, supabase } = setup()
    const { params } = await staged(ctx)
    const released = { skattekonto_transaction_ids: ['eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'], message: 'Händelsen ligger åter under Att bokföra.' }
    vi.mocked(releaseSkattekontoRowsTheDraftNoLongerBooks).mockResolvedValue(released)

    const outcome = await approve(ctx, params)

    expect(releaseSkattekontoRowsTheDraftNoLongerBooks).toHaveBeenCalledWith(supabase, COMPANY_ID, ENTRY_ID)
    expect(vi.mocked(releaseSkattekontoRowsTheDraftNoLongerBooks).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(commitEntry).mock.invocationCallOrder[0],
    )
    expect(outcome).toMatchObject({ ok: true, data: { voucher_number: 12, skattekonto_rows_released: released } })
  })

  it('meets the open bank row the verifikat books, and says how many it linked', async () => {
    const { ctx } = setup()
    const { params } = await staged(ctx)
    vi.mocked(linkOpenBankRowsToVoucher).mockResolvedValue({ linked: 1, suggested: 0 })

    const outcome = await approve(ctx, params)

    expect(linkOpenBankRowsToVoucher).toHaveBeenCalledTimes(1)
    expect(vi.mocked(linkOpenBankRowsToVoucher).mock.calls[0][3]).toMatchObject({
      journalEntryId: ENTRY_ID,
      entryDate: '2026-05-12',
    })
    expect(outcome).toMatchObject({ ok: true, data: { bank_rows_linked: 1 } })
  })

  it.each([
    ['date', { entry_date: '2026-05-13' }],
    ['series', { voucher_series: 'A' }],
    ['text', { description: 'Något annat' }],
    ['amount', { lines: [line('6570', 161.25, 0, 0), line('1930', 0, 161.25, 1)] }],
    ['account', { lines: [line('6990', 61.25, 0, 0), line('1930', 0, 61.25, 1)] }],
    ['kostnadsställe', { lines: [{ ...line('6570', 61.25, 0, 0), dimensions: { '1': 'KS1' } }, line('1930', 0, 61.25, 1)] }],
  ])('refuses and posts nothing when the draft got another %s after it was staged', async (_what, change) => {
    const { ctx, setTable } = setup()
    const { params } = await staged(ctx)
    setTable('journal_entries', { data: { ...DRAFT, ...change } })

    const outcome = await approve(ctx, params)

    expect(outcome).toMatchObject({ ok: false, code: 'DRAFT_CHANGED_SINCE_STAGED' })
    expect(commitEntry).not.toHaveBeenCalled()
  })

  it('posts a draft that was saved again unchanged: new line rows, same content', async () => {
    const { ctx, setTable } = setup()
    const { params } = await staged(ctx)
    setTable('journal_entries', { data: { ...DRAFT, lines: [...DRAFT.lines].reverse() } })

    expect(await approve(ctx, params)).toMatchObject({ ok: true })
    expect(commitEntry).toHaveBeenCalledTimes(1)
  })

  it('refuses when the period was locked, or the lock date moved, after it was staged', async () => {
    for (const [table, data] of [
      ['fiscal_periods', { ...OPEN_YEAR, locked_at: '2026-06-01T00:00:00Z' }],
      ['company_settings', { bookkeeping_locked_through: '2026-06-30' }],
    ] as const) {
      const { ctx, setTable } = setup()
      const { params } = await staged(ctx)
      setTable(table, { data })

      expect(await approve(ctx, params)).toMatchObject({ ok: false, code: 'PERIOD_LOCKED' })
    }
    expect(commitEntry).not.toHaveBeenCalled()
  })

  it('keeps the proposal for another try when the lock could not be read', async () => {
    const { ctx, setTable } = setup()
    const { params } = await staged(ctx)
    setTable('company_settings', { data: null, error: { message: 'timeout' } } as never)

    expect(await approve(ctx, params)).toMatchObject({ ok: false, code: 'BOOKKEEPING_DATABASE_ERROR', returnToPending: true })
    expect(commitEntry).not.toHaveBeenCalled()
  })

  it('refuses a proposal without its pinned draft (a tampered row)', async () => {
    const { ctx } = setup()

    const outcome = await approve(ctx, input)

    expect(outcome).toMatchObject({ ok: false, code: 'DRAFT_CHANGED_SINCE_STAGED' })
    expect(commitEntry).not.toHaveBeenCalled()
  })

  it('refuses the second of two proposals on one draft: it is posted already', async () => {
    const { ctx, setTable } = setup()
    const first = await staged(ctx)
    const second = await staged(ctx)
    expect(await approve(ctx, first.params)).toMatchObject({ ok: true })
    setTable('journal_entries', { data: { ...DRAFT, status: 'posted' } })

    const outcome = await approve(ctx, second.params)

    expect(outcome).toMatchObject({ ok: false, code: 'CANNOT_POST_NON_DRAFT', details: { currentStatus: 'posted' } })
    expect(commitEntry).toHaveBeenCalledTimes(1)
  })

  it('asks a warning again at approval, and posts once the approver confirms it, on record', async () => {
    const { ctx } = setup({ ...DRAFT, lines: VAT_TOO_HIGH })
    const { params } = await staged(ctx, { ...input, acknowledged_warnings: ['INPUT_VAT_ABOVE_RATE'] })

    // Staged without the code: the approval asks the person instead.
    const unconfirmed = await approve(ctx, { ...params, acknowledged_warnings: undefined })
    expect(unconfirmed).toMatchObject({ ok: false, code: 'VOUCHER_NEEDS_CONFIRMATION' })
    expect(commitEntry).not.toHaveBeenCalled()

    const confirmed = await approve(
      { ...ctx, acknowledgedWarnings: ['INPUT_VAT_ABOVE_RATE'] },
      { ...params, acknowledged_warnings: undefined },
    )
    expect(confirmed).toMatchObject({ ok: true })
    expect(appendProcessingHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'VoucherWarningsAcknowledged',
        aggregateId: ENTRY_ID,
        payload: expect.objectContaining({ door: 'pending_approval', codes: ['INPUT_VAT_ABOVE_RATE'] }),
      }),
    )
  })

  it('hands the engine\'s refusal on as it is, and links nothing', async () => {
    const { ctx } = setup()
    const { params } = await staged(ctx)
    const refusal = new BookkeepingDatabaseError('commit_entry', 'the period was locked meanwhile')
    vi.mocked(commitEntry).mockRejectedValue(refusal)

    const outcome = await approve(ctx, params)

    expect(outcome).toMatchObject({ ok: false, error: refusal })
    expect(linkOpenBankRowsToVoucher).not.toHaveBeenCalled()
  })
})
