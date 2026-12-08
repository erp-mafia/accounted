import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { supabase, enqueue, enqueueMany, reset, findCall, findCalls } = createQueuedMockSupabase()

const chainRoot = vi.hoisted(() => vi.fn())
vi.mock('@/lib/core/bookkeeping/correction-chain', async (orig) => ({
  ...(await orig<typeof import('@/lib/core/bookkeeping/correction-chain')>()),
  correctionChainRoot: chainRoot,
}))

const invoicesExplaining = vi.hoisted(() => vi.fn())
vi.mock('@/lib/core/bookkeeping/journal-entry-references', async (orig) => ({
  ...(await orig<typeof import('@/lib/core/bookkeeping/journal-entry-references')>()),
  getInvoicesExplainingJournalEntries: invoicesExplaining,
}))

const psBuckets = vi.hoisted(() => vi.fn())
const declarationCounts = vi.hoisted(() => vi.fn())
vi.mock('../periodisk-sammanstallning', async (orig) => ({
  ...(await orig<typeof import('../periodisk-sammanstallning')>()),
  resolvePsAccountBuckets: psBuckets,
  declarationCountsEntry: declarationCounts,
}))

import { setEuSaleBuyer } from '../eu-sale-buyer'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ctx = { supabase, companyId: 'company-1', userId: 'user-1', log } as any

function entry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'je-12',
    status: 'posted',
    voucher_series: 'A',
    voucher_number: 12,
    entry_date: '2026-05-12',
    description: 'Rättelse',
    source_type: 'correction',
    source_id: null,
    reverses_id: null,
    correction_of_id: 'je-5',
    journal_entry_lines: [{ account_number: '1930' }, { account_number: '3048' }],
    ...overrides,
  }
}

// The chain's original, read for the preview when it is not the verifikat itself.
const ROOT = { data: { id: 'je-5', voucher_series: 'A', voucher_number: 5, entry_date: '2026-02-20' } }

const DK = { id: 'cust-dk', name: 'DK Buyer', country: 'DK', vat_number: 'DK12345678' }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  chainRoot.mockResolvedValue({ id: 'je-5', source_type: 'bank_transaction', source_id: 'tx-1' })
  invoicesExplaining.mockResolvedValue(new Map())
  psBuckets.mockResolvedValue(new Map([['3048', 'services'], ['3308', 'services'], ['3108', 'goods']]))
  declarationCounts.mockResolvedValue(true)
})

describe('setEuSaleBuyer', () => {
  it('stores the buyer on the original of the chain, never on the verifikat', async () => {
    enqueueMany([
      { data: entry() },
      ROOT,
      { data: null }, // no buyer named yet
      { data: DK },
      { data: null }, // upsert
    ])

    const outcome = await setEuSaleBuyer(ctx, 'je-12', 'cust-dk')

    expect(outcome).toEqual({
      ok: true,
      data: { journal_entry_id: 'je-12', sale_journal_entry_id: 'je-5', customer_id: 'cust-dk', customer_name: 'DK Buyer' },
    })
    expect(findCall('journal_entry_eu_buyers', 'upsert')?.[0]).toEqual({
      journal_entry_id: 'je-5',
      company_id: 'company-1',
      customer_id: 'cust-dk',
      user_id: 'user-1',
    })
    expect(findCalls('journal_entries', 'update')).toEqual([])
  })

  it('a dry run previews and writes nothing', async () => {
    enqueueMany([{ data: entry() }, ROOT, { data: { customer_id: 'cust-old' } }, { data: DK }])

    const outcome = await setEuSaleBuyer(ctx, 'je-12', 'cust-dk', { dryRun: true })

    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: {
        voucher: 'A12',
        sale_journal_entry_id: 'je-5',
        sale_voucher: 'A5',
        sale_entry_date: '2026-02-20',
        old_customer_id: 'cust-old',
        new_customer_id: 'cust-dk',
      },
    })
    // The original is in an earlier period: the preview says that period changes too.
    expect((outcome as unknown as { preview: { will: string } }).preview.will).toContain('A5 (2026-02-20)')
    expect(findCalls('journal_entry_eu_buyers', 'upsert')).toEqual([])
  })

  it('a verifikat outside a chain is its own sale, and the preview says nothing about another period', async () => {
    chainRoot.mockResolvedValue({ id: 'je-12', source_type: 'manual', source_id: null })
    enqueueMany([{ data: entry({ correction_of_id: null, source_type: 'manual' }) }, { data: null }, { data: DK }])

    const outcome = await setEuSaleBuyer(ctx, 'je-12', 'cust-dk', { dryRun: true })

    expect(outcome).toMatchObject({ ok: true, preview: { sale_journal_entry_id: 'je-12', sale_voucher: 'A12' } })
    expect((outcome as unknown as { preview: { will: string } }).preview.will).not.toContain('original')
  })

  it('refuses a verifikat an invoice already explains', async () => {
    enqueueMany([{ data: entry() }, ROOT, { data: null }])
    invoicesExplaining.mockResolvedValue(new Map([['je-12', ['inv-1']]]))

    const outcome = await setEuSaleBuyer(ctx, 'je-12', 'cust-dk')

    expect(outcome).toMatchObject({ ok: false, code: 'EU_SALE_BUYER_INVOICE_LINKED', details: { invoice_ids: ['inv-1'] } })
    expect(findCalls('journal_entry_eu_buyers', 'upsert')).toEqual([])
  })

  it('refuses the engine\'s own invoice entries', async () => {
    enqueueMany([{ data: entry({ source_type: 'invoice_cash_payment', source_id: 'inv-2', correction_of_id: null }) }, ROOT, { data: null }])
    invoicesExplaining.mockResolvedValue(new Map([['je-12', ['inv-2']]]))

    const outcome = await setEuSaleBuyer(ctx, 'je-12', 'cust-dk')

    expect(outcome).toMatchObject({ ok: false, code: 'EU_SALE_BUYER_INVOICE_LINKED' })
  })

  it('refuses a verifikat with no line on an EU-sale account', async () => {
    enqueueMany([{ data: entry({ journal_entry_lines: [{ account_number: '1930' }, { account_number: '3001' }] }) }, ROOT, { data: null }])

    const outcome = await setEuSaleBuyer(ctx, 'je-12', 'cust-dk')

    expect(outcome).toMatchObject({ ok: false, code: 'EU_SALE_BUYER_NOT_EU_SALE' })
    expect(declarationCounts).not.toHaveBeenCalled()
  })

  it('refuses a verifikat the declaration does not count, such as the posted bokslut', async () => {
    enqueueMany([{ data: entry() }, ROOT, { data: null }])
    declarationCounts.mockResolvedValue(false)

    const outcome = await setEuSaleBuyer(ctx, 'je-12', 'cust-dk')

    expect(outcome).toMatchObject({ ok: false, code: 'EU_SALE_BUYER_NOT_EU_SALE' })
    expect(declarationCounts).toHaveBeenCalledWith(supabase, 'company-1', expect.objectContaining({ id: 'je-12' }), ['3048'])
    expect(findCalls('journal_entry_eu_buyers', 'upsert')).toEqual([])
  })

  it.each([
    ['a Swedish customer', { ...DK, country: 'SE', vat_number: 'SE556677889901' }],
    ['a customer outside the EU', { ...DK, country: 'NO', vat_number: 'NO123456789' }],
    ['a customer without a VAT number', { ...DK, vat_number: ' ' }],
    ['a customer without a country', { ...DK, country: null }],
  ])('refuses %s', async (_label, customer) => {
    enqueueMany([{ data: entry() }, ROOT, { data: null }, { data: customer }])

    const outcome = await setEuSaleBuyer(ctx, 'je-12', 'cust-dk')

    expect(outcome).toMatchObject({ ok: false, code: 'EU_SALE_BUYER_CUSTOMER_NOT_EU' })
    expect(findCalls('journal_entry_eu_buyers', 'upsert')).toEqual([])
  })

  it('accepts a country stored by name', async () => {
    enqueueMany([{ data: entry() }, ROOT, { data: null }, { data: { ...DK, country: 'Danmark' } }, { data: null }])

    const outcome = await setEuSaleBuyer(ctx, 'je-12', 'cust-dk')

    expect(outcome.ok).toBe(true)
  })

  it('answers CUSTOMER_NOT_FOUND for a customer of another company', async () => {
    enqueueMany([{ data: entry() }, ROOT, { data: null }, { data: null }])

    const outcome = await setEuSaleBuyer(ctx, 'je-12', 'cust-other')

    expect(outcome).toMatchObject({ ok: false, code: 'CUSTOMER_NOT_FOUND' })
    expect(findCall('customers', 'eq')).toBeDefined()
  })

  it('answers JOURNAL_ENTRY_NOT_FOUND for a verifikat of another company', async () => {
    enqueue({ data: null })

    expect(await setEuSaleBuyer(ctx, 'je-x', 'cust-dk')).toMatchObject({ ok: false, code: 'JOURNAL_ENTRY_NOT_FOUND' })
  })

  it('refuses a draft', async () => {
    enqueue({ data: entry({ status: 'draft' }) })

    expect(await setEuSaleBuyer(ctx, 'je-12', 'cust-dk')).toMatchObject({ ok: false, code: 'EU_SALE_BUYER_NOT_POSTED' })
  })

  it('removes the buyer with null, without checking the sale again', async () => {
    enqueueMany([{ data: entry() }, ROOT, { data: { customer_id: 'cust-dk' } }, { data: null }])

    const outcome = await setEuSaleBuyer(ctx, 'je-12', null)

    expect(outcome).toMatchObject({ ok: true, data: { sale_journal_entry_id: 'je-5', customer_id: null } })
    expect(findCalls('journal_entry_eu_buyers', 'delete')).toHaveLength(1)
    expect(invoicesExplaining).not.toHaveBeenCalled()
  })

  it('removing a buyer that is not there writes nothing', async () => {
    enqueueMany([{ data: entry() }, ROOT, { data: null }])

    const outcome = await setEuSaleBuyer(ctx, 'je-12', null)

    expect(outcome.ok).toBe(true)
    expect(findCalls('journal_entry_eu_buyers', 'delete')).toEqual([])
  })
})
