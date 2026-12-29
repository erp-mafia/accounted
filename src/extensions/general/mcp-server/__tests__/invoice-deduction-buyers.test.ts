import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PendingOperation, StoredDeductionBuyer } from '@/types'
import { createTableMockSupabase, makeCustomer } from '@/tests/helpers'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { decryptPersonnummer, encryptPersonnummer } from '@/lib/salary/personnummer'
import { tools } from '../server'

/**
 * The buyers who share an invoice's skattereduktion through MCP: read with
 * gnubok_get_invoice, sent back on gnubok_update_invoice, stored on approval.
 * Creating with them is in create-invoice-builder-parity.test.ts.
 */
const INVOICE_ID = '22222222-2222-4222-8222-222222222222'
const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111'
const A = '199001012385'
const B = '199604102393'
const C = '198406012388'
const tool = (name: string) => tools.find((candidate) => candidate.name === name)!

const buyer = (id: string, name: string, number: string, share_bp: number | null = null): StoredDeductionBuyer => ({
  id,
  name,
  personnummer_encrypted: encryptPersonnummer(number),
  personnummer_last4: number.slice(-4),
  share_bp,
})
const KIM = '33333333-3333-4333-8333-333333333333'
const ALEX = '44444444-4444-4444-8444-444444444444'
const STORED = [buyer(KIM, 'Kim', A), buyer(ALEX, 'Alex', B)]
const ROT_ROW = {
  id: 'item-1',
  sort_order: 0,
  line_type: 'product',
  description: 'Takarbete',
  quantity: 10,
  unit: 'tim',
  unit_price: 1000,
  line_total: 10000,
  vat_rate: 25,
  vat_amount: 2500,
  deduction_type: 'rot',
  deduction_amount: 3750,
  labor_hours: 10,
  work_type: 'BYGG',
  housing_designation: 'Exempelby 1:1',
}
const ROT_LINE = {
  description: 'Takarbete',
  quantity: 5,
  unit: 'tim',
  unit_price: 1000,
  vat_rate: 25,
  deduction_type: 'rot',
  labor_hours: 5,
  work_type: 'BYGG',
  housing_designation: 'Exempelby 1:1',
}

const REGISTERED = { vat_registered: true, accounting_method: 'accrual' }

function world(
  invoice: Record<string, unknown> = {},
  settings: Record<string, unknown> = REGISTERED,
  row: Record<string, unknown> = ROT_ROW,
) {
  return createTableMockSupabase({
    invoices: {
      data: {
        id: INVOICE_ID,
        invoice_number: null,
        status: 'draft',
        document_type: 'invoice',
        journal_entry_id: null,
        is_self_billed: false,
        credited_invoice_id: null,
        customer_id: CUSTOMER_ID,
        customer: { name: 'Kund' },
        invoice_date: '2026-12-01',
        due_date: '2026-12-31',
        currency: 'SEK',
        subtotal: 10000,
        vat_amount: 2500,
        total: 12500,
        remaining_amount: 8750,
        paid_amount: 0,
        ore_rounding: false,
        deduction_total: 3750,
        deduction_personnummer_encrypted: null,
        deduction_personnummer_last4: null,
        deduction_buyers: STORED,
        default_dimensions: {},
        items: [{ ...row }],
        ...invoice,
      },
    },
    invoice_items: { data: [{ ...row }] },
    customers: { data: makeCustomer({ id: CUSTOMER_ID, customer_type: 'individual', personal_number: null }) },
    company_settings: { data: settings },
    pending_operations: { data: { id: 'op-1' } },
  })
}
type Buyers = Array<Record<string, unknown>>
type Staged = {
  staged: boolean
  preview: { deduction_buyers?: Buyers; deduction_total?: number; changes?: Record<string, unknown> }
}

async function update(
  args: Record<string, unknown>,
  invoice?: Record<string, unknown>,
  settings?: Record<string, unknown>,
  row?: Record<string, unknown>,
) {
  const { supabase, findCalls } = world(invoice, settings, row)
  const result = (await tool('gnubok_update_invoice').execute(
    { invoice_id: INVOICE_ID, ...args },
    'company-1',
    'user-1',
    supabase as never,
  )) as Staged
  const params = (findCalls('pending_operations', 'insert')[0]?.[0] as { params: Record<string, unknown> }).params
  return { result, params }
}

async function approve(
  params: Record<string, unknown>,
  invoice?: Record<string, unknown>,
  settings?: Record<string, unknown>,
  row?: Record<string, unknown>,
) {
  const { supabase, findCalls } = world(invoice, settings, row)
  const committed = await commitPendingOperation(supabase as never, 'user-1', 'company-1', {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'update_invoice',
    status: 'pending',
    title: 'test',
    params,
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2026-12-01T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-12-01T00:00:00Z',
  } as PendingOperation)
  const stored = findCalls('invoices', 'update')[0]?.[0] as Record<string, unknown> | undefined
  return { committed, stored }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_get_invoice', () => {
  it('shows who shares the deduction, masked, with a buyer_id to send back', async () => {
    const { supabase } = world()
    const result = await tool('gnubok_get_invoice').execute({ invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never)
    expect((result as { deduction_buyers: Buyers }).deduction_buyers).toEqual([
      { buyer_id: KIM, name: 'Kim', personnummer_masked: '19900101-XXXX', share_percent: null, amount: 1875 },
      { buyer_id: ALEX, name: 'Alex', personnummer_masked: '19960410-XXXX', share_percent: null, amount: 1875 },
    ])
    expect(JSON.stringify(result)).not.toMatch(/encrypted|last4/)
  })

  it('has no such field for one buyer', async () => {
    const { supabase } = world({ deduction_buyers: null, deduction_personnummer_encrypted: 'sealed' })
    const result = await tool('gnubok_get_invoice').execute({ invoice_id: INVOICE_ID }, 'company-1', 'user-1', supabase as never)
    expect(result).not.toHaveProperty('deduction_buyers')
  })
})

describe('gnubok_update_invoice', () => {
  it('changes the buyers alone: a stored number by its buyer_id, a new one sealed', async () => {
    const { result, params } = await update({
      deduction_buyers: [
        { buyer_id: ALEX, name: 'Alex', share_percent: 30 },
        { name: 'Sam', personnummer: C, share_percent: 70 },
      ],
    })
    expect(result.staged).toBe(true)
    expect(result.preview.deduction_buyers).toEqual([
      { name: 'Alex', personnummer_masked: '19960410-XXXX', share_percent: 30, amount: 1125 },
      { name: 'Sam', personnummer_masked: '19840601-XXXX', share_percent: 70, amount: 2625 },
    ])
    expect(JSON.stringify([result, params])).not.toContain(C)
    expect(JSON.stringify(result)).not.toContain('encrypted')

    const { committed, stored } = await approve(params)
    expect(committed.status).toBe('committed')
    const buyers = stored!.deduction_buyers as StoredDeductionBuyer[]
    expect(buyers.map((b) => [b.name, b.share_bp, decryptPersonnummer(b.personnummer_encrypted)])).toEqual([
      ['Alex', 3000, B],
      ['Sam', 7000, C],
    ])
    expect(stored).toMatchObject({ deduction_personnummer_encrypted: null, deduction_total: 3750 })
  })

  it('keeps the stored buyers when only the lines change, and shows their new kronor', async () => {
    // 1 875 kr on 4 375 kr paid: 938 needs 2 189 paid and 937 needs 2 187, a krona too many (7 §).
    const { result, params } = await update({ items: [ROT_LINE] })
    expect(result.preview.deduction_buyers?.map((b) => b.amount)).toEqual([939, 936])
    const { stored } = await approve(params)
    expect(stored!.deduction_buyers).toEqual(STORED)
  })

  it('shows what the approval stores when the draft was saved under other rules', async () => {
    const pair = { deduction_buyers: [{ buyer_id: KIM, name: 'Kim' }, { buyer_id: ALEX, name: 'Alex' }] }
    const same = async (settings: Record<string, unknown>, row: Record<string, unknown>, total: number) => {
      const draft = { deduction_total: row.deduction_amount }
      const { result, params } = await update(pair, draft, settings, row)
      expect(result.preview.deduction_total).toBe(total)
      expect(result.preview.deduction_buyers?.map((b) => b.amount)).toEqual([total / 2, total / 2])
      expect((await approve(params, draft, settings, row)).stored).toMatchObject({ deduction_total: total })
    }
    // Written with 25 % VAT before the company left the VAT register: 10 000 kr now gives 3 000, not 3 750.
    await same({ vat_registered: false, accounting_method: 'accrual' }, ROT_ROW, 3000)
    // Written in öre, before the deduction was whole kronor: 670 kr of RUT gives 418, not 418.75.
    const rut = { deduction_type: 'rut', work_type: 'STAD', housing_designation: null }
    await same(REGISTERED, { ...ROT_ROW, ...rut, unit_price: 67, line_total: 670, vat_amount: 167.5, deduction_amount: 418.75 }, 418)
  })

  it('goes back to one buyer with a list of one', async () => {
    const { params } = await update({ deduction_buyers: [{ buyer_id: KIM, name: 'Kim' }] })
    const { stored } = await approve(params)
    expect(stored).toMatchObject({
      deduction_buyers: null,
      deduction_personnummer_encrypted: STORED[0].personnummer_encrypted,
      deduction_personnummer_last4: '2385',
    })
  })

  it('refuses at staging what the approval would refuse', async () => {
    const pair = [{ name: 'Kim', personnummer: A }, { name: 'Alex', personnummer: B }]
    const refused = { code: 'INVOICE_CREATE_ROT_RUT_VALIDATION' }
    await expect(update({ deduction_buyers: [pair[0], { name: 'Sam' }] })).rejects.toMatchObject(refused)
    await expect(update({ deduction_buyers: [pair[0], { ...pair[0], name: 'Kim J' }] })).rejects.toMatchObject(refused)
    await expect(update({ deduction_buyers: [{ ...pair[0], buyer_id: 'b1' }, pair[1]] })).rejects.toThrow('deduction_buyers.0.buyer_id')
    await expect(update({ deduction_buyers: pair }, { currency: 'EUR' })).rejects.toMatchObject(refused)
    await expect(update({ deduction_buyers: pair, items: [{ ...ROT_LINE, deduction_type: null }] })).rejects.toMatchObject(refused)
  })
})

describe('gnubok_update_invoice: a lower ROT than the lines give', () => {
  const ONE_BUYER = {
    deduction_buyers: null,
    deduction_personnummer_encrypted: encryptPersonnummer(A),
    deduction_personnummer_last4: '2385',
  }

  it('is staged with what it leaves to deduct, and stored on approval', async () => {
    const { result, params } = await update({ deduction_amount: 1200 }, ONE_BUYER)
    expect(result.preview.deduction_total).toBe(1200)
    expect(result.preview).not.toHaveProperty('deduction_buyers')
    const { committed, stored } = await approve(params, ONE_BUYER)
    expect(committed.status).toBe('committed')
    expect(stored).toMatchObject({ deduction_total: 1200, total: 12500, remaining_amount: 11300 })
  })

  it('is what the buyers share', async () => {
    const { result } = await update({ deduction_amount: 1200 })
    expect(result.preview.deduction_buyers?.map((b) => b.amount)).toEqual([600, 600])
  })

  it('is kept by an edit of the lines that does not mention it, in the preview and in the approval', async () => {
    const draft = { ...ONE_BUYER, deduction_total: 1200, deduction_own_amount: 1200 }
    // Five hours give 1 875 kr.
    const { result, params } = await update({ items: [ROT_LINE] }, draft)
    expect(result.preview.deduction_total).toBe(1200)
    expect((await approve(params, draft)).stored).toMatchObject({ deduction_total: 1200, deduction_own_amount: 1200 })
    // One hour gives 375: refused rather than lowered.
    await expect(update({ items: [{ ...ROT_LINE, quantity: 1 }] }, draft)).rejects.toMatchObject({ code: 'INVOICE_CREATE_ROT_RUT_VALIDATION' })
  })

  it('previews what the approval stores for a company outside the VAT register', async () => {
    const settings = { vat_registered: false, accounting_method: 'accrual' }
    const { vat_rate: _rate, ...line } = ROT_LINE
    // 5 000 kr without VAT gives 1 500, not the 1 875 of a line with 25 %.
    const { result, params } = await update({ items: [line] }, ONE_BUYER, settings)
    expect(result.preview.deduction_total).toBe(1500)
    expect((await approve(params, ONE_BUYER, settings)).stored).toMatchObject({ deduction_total: 1500 })
    await expect(update({ items: [line], deduction_amount: 1501 }, ONE_BUYER, settings)).rejects.toMatchObject({ code: 'INVOICE_CREATE_ROT_RUT_VALIDATION' })
    // The draft's own line was written with 25 % before the company left: 10 000 kr now gives 3 000.
    const full = await update({ deduction_amount: null }, ONE_BUYER, settings)
    expect(full.result.preview.deduction_total).toBe(3000)
    expect((await approve(full.params, ONE_BUYER, settings)).stored).toMatchObject({ deduction_total: 3000 })
    await expect(update({ deduction_amount: 3500 }, ONE_BUYER, settings)).rejects.toMatchObject({ code: 'INVOICE_CREATE_ROT_RUT_VALIDATION' })
  })

  it('goes back to the full deduction with null', async () => {
    const { result, params } = await update({ deduction_amount: null }, ONE_BUYER)
    expect(result.preview.deduction_total).toBe(3750)
    expect((await approve(params, ONE_BUYER)).stored).toMatchObject({ deduction_total: 3750 })
  })

  it('refuses at staging what the approval would refuse', async () => {
    const refused = { code: 'INVOICE_CREATE_ROT_RUT_VALIDATION' }
    await expect(update({ deduction_amount: 3751 }, ONE_BUYER)).rejects.toMatchObject(refused)
    // The new line gives 1 875 kr.
    await expect(update({ deduction_amount: 1876, items: [ROT_LINE] }, ONE_BUYER)).rejects.toMatchObject(refused)
    await expect(update({ deduction_amount: 12.5 }, ONE_BUYER)).rejects.toThrow('deduction_amount')
  })
})
