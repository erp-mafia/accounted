/**
 * A new samlingsverifikat that deducts more than half the moms on leasing or
 * hiring a personbil, booked by an agent or an integration
 * (transactions.bulk-book): the dashboard asks the person first
 * (api/transactions/bulk-book), here the dry run and the booking say it, and
 * a staged proposal says it to the one who approves. Never a refusal. The
 * rule is lib/bookkeeping/voucher-plausibility.ts's own; only the booking
 * service is faked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OperationContext } from '../types'

const { bulkBook } = vi.hoisted(() => ({ bulkBook: vi.fn() }))
vi.mock('@/lib/transactions/bulk-book', () => ({ bulkBookTransactions: bulkBook }))

import { transactionsBulkBook } from '../transactions'

const line = (account_number: string, debit_amount: number, credit_amount = 0) => ({ account_number, debit_amount, credit_amount })
const ALL_THE_MOMS = [line('5820', 2000), line('2641', 500), line('1930', 0, 2500)]
const HALF_THE_MOMS = [line('5820', 2250), line('2641', 250), line('1930', 0, 2500)]

const ctx = { supabase: {}, companyId: 'c-1', userId: 'user-1', log: { warn: vi.fn() } } as unknown as OperationContext
const input = (manual_lines: ReturnType<typeof line>[]) =>
  ({ tx_ids: ['tx-1', 'tx-2'], entry_description: 'Hyrbilar 2 november', manual_lines }) as never
const PERSONBIL = expect.objectContaining({ code: 'PERSONBIL_VAT_ABOVE_HALF', message_sv: expect.stringContaining('hälften'), message_en: expect.stringContaining('half') })

/** The booking service: its dry run previews the typed lines, the booking posts them. */
beforeEach(() => {
  vi.clearAllMocks()
  bulkBook.mockImplementation(async (_ctx: unknown, body: { manual_lines?: unknown[] }, options: { dryRun?: boolean }) =>
    options.dryRun
      ? { ok: true, dryRun: true, preview: { mode: 'create_new', tx_date: '2026-11-02', tx_sum: -2500, lines: body.manual_lines } }
      : { ok: true, data: { mode: 'create_new', journal_entry_id: 'je-1' } },
  )
})

describe('transactions.bulk-book: the moms on leasing or hiring a personbil', () => {
  it('is booked, and the booking and its dry run say it', async () => {
    expect(await transactionsBulkBook.run(ctx, input(ALL_THE_MOMS), { dryRun: false })).toEqual({
      ok: true,
      data: { mode: 'create_new', journal_entry_id: 'je-1' },
      warnings: [PERSONBIL],
    })
    expect(await transactionsBulkBook.run(ctx, input(ALL_THE_MOMS), { dryRun: true })).toMatchObject({ ok: true, preview: { warnings: [PERSONBIL] } })
  })

  it('is a note on the staged proposal, beside a date after today', async () => {
    const extras = transactionsBulkBook.mcp!.stage!.extras!
    const dry = await transactionsBulkBook.run(ctx, input(ALL_THE_MOMS), { dryRun: true })
    const preview = (dry as { preview: Record<string, unknown> }).preview

    expect(extras({} as never, preview)).toMatchObject({ complianceNote: expect.stringMatching(/^Verifikationen drar av mer än hälften av momsen på leasing eller hyra av personbil på 5820/) })
    const ahead = extras({} as never, { ...preview, tx_date: '2099-01-31' }) as { complianceNote: string }
    expect(ahead.complianceNote).toContain('2099-01-31')
    expect(ahead.complianceNote).toContain('hälften')
  })

  it('says nothing about half of it, a link to a posted verifikat or a booking that is refused', async () => {
    expect(await transactionsBulkBook.run(ctx, input(HALF_THE_MOMS), { dryRun: false })).not.toHaveProperty('warnings')
    const dry = (await transactionsBulkBook.run(ctx, input(HALF_THE_MOMS), { dryRun: true })) as { preview: Record<string, unknown> }
    expect(dry.preview).not.toHaveProperty('warnings')

    bulkBook.mockResolvedValue({ ok: true, dryRun: true, preview: { mode: 'link_existing', lines: ALL_THE_MOMS } })
    const link = (await transactionsBulkBook.run(ctx, { tx_ids: ['tx-1'], existing_journal_entry_id: 'je-9' } as never, { dryRun: true })) as { preview: Record<string, unknown> }
    expect(link.preview).not.toHaveProperty('warnings')

    bulkBook.mockResolvedValue({ ok: false, code: 'BULK_BOOK_UNBALANCED' })
    expect(await transactionsBulkBook.run(ctx, input(ALL_THE_MOMS), { dryRun: false })).toEqual({ ok: false, code: 'BULK_BOOK_UNBALANCED' })
  })
})
