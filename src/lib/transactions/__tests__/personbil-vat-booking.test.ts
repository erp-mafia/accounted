/**
 * The question about the moms on leasing or hiring a personbil before bank
 * rows are booked without typed lines (../personbil-vat-booking.ts), through
 * each booking's real dry run and the one rule (personbilVatAboveHalf): only
 * the database is faked, and every call to it is recorded.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import type { BookingTemplateLibraryLine } from '@/types'
import { createRowsMockSupabase, makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import { bulkBookLines } from '../bulk-book-lines'
import { categorizeBookingLines } from '../categorize-booking-lines'
import { personbilVatBulkBookWarning, personbilVatCategorizeWarning } from '../personbil-vat-booking'

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn(), child() { return this } } as unknown as Logger
beforeEach(() => vi.clearAllMocks())

const RULE = { id: 'rule-1', company_id: 'c-1', counterparty_name: 'billeasing ab', credit_account: '1930' }

/** A company with two unbooked bank rows of `amount` on one day, and the learned rule and the saved template when given. */
function company({
  amount = -1250,
  rule,
  template,
}: { amount?: number; rule?: Parameters<typeof makeCategorizationTemplate>[0]; template?: BookingTemplateLibraryLine[] } = {}) {
  const row = (id: string) => ({
    ...makeTransaction({ id, company_id: 'c-1', date: '2026-11-02', amount, currency: 'SEK', journal_entry_id: null }),
    transaction_voucher_links: [],
  })
  const db = createRowsMockSupabase({
    transactions: [row('tx-1'), row('tx-2')],
    company_settings: [{ company_id: 'c-1', entity_type: 'aktiebolag', fiscal_year_start_month: 1, vat_registered: true }],
    fiscal_periods: [{ id: 'fp', company_id: 'c-1', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }],
    chart_of_accounts: ['5615', '5820', '6540', '2641', '1930'].map((account_number) => ({
      company_id: 'c-1',
      account_number,
      account_class: Number(account_number[0]),
      is_active: true,
    })),
    categorization_templates: rule ? [{ ...makeCategorizationTemplate({ ...RULE, ...rule }) }] : [],
    booking_template_library: template
      ? [{ id: 'tpl-1', name: 'Hyrbil', lines: template, amount_mode: 'ratio', is_active: true, is_system: false, company_id: 'c-1', team_id: null }]
      : [],
  })
  const supabase = db.supabase as unknown as SupabaseClient
  const options = { onBooked: 'update_flags' as const, log }
  const ctx = { supabase, companyId: 'c-1', userId: 'user-1', log }
  return {
    ask: (booking: Record<string, unknown>) => personbilVatCategorizeWarning(supabase, 'user-1', 'c-1', 'tx-1', booking as never, options),
    /** What the booking would post: a question left out says nothing unless the booking stands. */
    posts: (booking: Record<string, unknown>) => categorizeBookingLines(supabase, 'user-1', 'c-1', 'tx-1', booking as never, options),
    askBatch: (body: Record<string, unknown>) => personbilVatBulkBookWarning(ctx, { ...BATCH, ...body } as never),
    batchPosts: (body: Record<string, unknown>) => bulkBookLines(ctx, { ...BATCH, ...body } as never),
    /** Every write and every RPC the question made. */
    wrote: () => db.calls.filter(({ method }) => ['insert', 'update', 'upsert', 'delete', 'rpc'].includes(method)),
    tables: db.tables,
  }
}
/** The booking the review sends for an account the person or the assistant chose. */
const chosen = (account: string, moms: Record<string, unknown> = { vat_treatment: 'standard_25' }) => ({
  is_business: true,
  category: 'expense_vehicle',
  account_override: account,
  ...moms,
})
const line = (account_number: string, debit_amount: number, credit_amount = 0) => ({ account_number, debit_amount, credit_amount })

describe('personbilVatCategorizeWarning', () => {
  it.each(['5615', '5820'])('asks about a row booked straight on %s with all its moms, and writes nothing', async (account) => {
    const { ask, wrote } = company()

    expect(await ask(chosen(account))).toMatchObject({
      code: 'PERSONBIL_VAT_ABOVE_HALF',
      details: { accounts: [account], input_vat: 250, personbil_base: 1000 },
    })
    expect(wrote()).toEqual([])
  })

  it('asks about a refund booked straight on the account, which takes back all its moms', async () => {
    const { ask, posts } = company({ amount: 1250 })

    expect(await ask(chosen('5820'))).toMatchObject({
      code: 'PERSONBIL_VAT_ABOVE_HALF',
      message_sv: expect.stringContaining('tar tillbaka mer än hälften av momsen'),
      details: { accounts: ['5820'], input_vat: 250, personbil_base: 1000, refund: true },
    })
    // The amounts are the person's: it is asked, and posted as chosen.
    expect(await posts(chosen('5820'))).toEqual(expect.arrayContaining([line('1930', 1250), line('5820', 0, 1000), line('2641', 0, 250)]))
  })

  it.each([
    ['half the moms', -1250, { vat_treatment: 'standard_25', vat_amount: 125 }, [line('5615', 1125), line('2641', 125), line('1930', 0, 1250)]],
    ['no moms', -1250, {}, [line('5615', 1250), line('1930', 0, 1250)]],
    ['a refund of half the moms', 1250, { vat_treatment: 'standard_25', vat_amount: 125 }, [line('1930', 1250), line('5615', 0, 1125), line('2641', 0, 125)]],
  ])('asks nothing about %s', async (_name, amount, moms, lines) => {
    const { ask, posts } = company({ amount })
    const booking = chosen('5615', moms)

    expect(await ask(booking)).toBeNull()
    const posted = await posts(booking)
    expect(posted).toHaveLength(lines.length)
    expect(posted).toEqual(expect.arrayContaining(lines))
  })

  it('asks about a learned rule that deducts all the moms, on its one account or in its lines', async () => {
    const learned = { is_business: true, counterparty_template_id: 'rule-1' }

    expect(await company({ rule: { debit_account: '5820' } }).ask(learned)).toMatchObject({ details: { accounts: ['5820'], input_vat: 250 } })
    expect(
      await company({
        rule: {
          debit_account: '6540',
          line_pattern: [
            { account: '5615', type: 'business', side: 'debit', ratio: 1 },
            { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
          ],
        },
      }).ask(learned),
    ).toMatchObject({ details: { accounts: ['5615'], input_vat: 250 } })
  })

  it('pays for no dry run when the booking names no personbil account', async () => {
    const other = company()
    expect(await other.ask(chosen('6540'))).toBeNull()
    expect(other.tables()).toEqual([])

    const rule = company({ rule: { debit_account: '6540' } })
    expect(await rule.ask({ is_business: true, counterparty_template_id: 'rule-1' })).toBeNull()
    expect(rule.tables()).toEqual(['categorization_templates'])
  })

  it('lets the booking through, logged, when the question cannot be asked', async () => {
    const unreadable = { from: () => { throw new Error('connection reset') } } as unknown as SupabaseClient

    expect(
      await personbilVatCategorizeWarning(unreadable, 'user-1', 'c-1', 'tx-1', chosen('5615') as never, { onBooked: 'update_flags', log }),
    ).toBeNull()
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('personbil VAT check failed'), expect.objectContaining({ transactionId: 'tx-1' }))
  })
})

const BATCH = { tx_ids: ['tx-1', 'tx-2'], entry_description: 'Hyrbilar 2 november' }
const TEMPLATE = { template_id: 'tpl-1', mode: 'sum_per_account' }
const BANK: BookingTemplateLibraryLine = { account: '1930', label: 'Bank', side: 'credit', type: 'settlement' }
const ALL_THE_MOMS: BookingTemplateLibraryLine[] = [
  { account: '5820', label: 'Hyrbil', side: 'debit', type: 'business' },
  { account: '2641', label: 'Moms', side: 'debit', type: 'vat', vat_rate: 0.25 },
  BANK,
]

describe('personbilVatBulkBookWarning', () => {
  it("asks about the company's own template that deducts all the moms, and writes nothing", async () => {
    const { askBatch, wrote } = company({ template: ALL_THE_MOMS })

    expect(await askBatch(TEMPLATE)).toMatchObject({
      code: 'PERSONBIL_VAT_ABOVE_HALF',
      details: { accounts: ['5820'], input_vat: 500, personbil_base: 2000 },
    })
    expect(wrote()).toEqual([])
  })

  it('asks nothing about a template that deducts half', async () => {
    const { askBatch, batchPosts } = company({
      template: [
        { account: '5820', label: 'Hyrbil', side: 'debit', type: 'business', ratio: 0.9 },
        { account: '2641', label: 'Halva momsen', side: 'debit', type: 'business', ratio: 0.1 },
        BANK,
      ],
    })

    expect(await askBatch(TEMPLATE)).toBeNull()
    expect(await batchPosts(TEMPLATE)).toEqual([line('5820', 2250), line('2641', 250), line('1930', 0, 2500)])
  })

  it('asks about typed lines as they are, with nothing read', async () => {
    const { askBatch, tables } = company()

    expect(await askBatch({ manual_lines: [line('5820', 2000), line('2641', 500), line('1930', 0, 2500)] })).toMatchObject({
      code: 'PERSONBIL_VAT_ABOVE_HALF',
    })
    expect(await askBatch({ manual_lines: [line('5820', 2250), line('2641', 250), line('1930', 0, 2500)] })).toBeNull()
    expect(tables()).toEqual([])
  })

  it('pays for no dry run when the template names no personbil account, nor for a link to a posted verifikat', async () => {
    const other = company({ template: [{ ...ALL_THE_MOMS[0]!, account: '6540' }, ALL_THE_MOMS[1]!, BANK] })
    expect(await other.askBatch(TEMPLATE)).toBeNull()
    expect(other.tables()).toEqual(['booking_template_library'])

    const link = company()
    expect(await link.askBatch({ existing_journal_entry_id: 'je-1' })).toBeNull()
    expect(link.tables()).toEqual([])
  })

  it('lets the booking through, logged, when the question cannot be asked', async () => {
    const unreadable = { from: () => { throw new Error('connection reset') } } as unknown as SupabaseClient

    expect(
      await personbilVatBulkBookWarning({ supabase: unreadable, companyId: 'c-1', userId: 'user-1', log }, { ...BATCH, ...TEMPLATE } as never),
    ).toBeNull()
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('personbil VAT check failed'), expect.objectContaining({ txCount: 2 }))
  })
})
