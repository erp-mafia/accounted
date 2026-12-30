import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, findCall } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve(mockSupabase) }))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/bookkeeping/account-backfill', () => ({ backfillStandardBASAccounts: vi.fn().mockResolvedValue(undefined) }))

import { PATCH, planAccountMove } from '../route'

const params = { params: Promise.resolve({ id: 'inv-1', itemId: 'item-1' }) }
const req = (body: unknown) => createMockRequest('http://localhost/api/supplier-invoices/inv-1/items/item-1', { method: 'PATCH', body })

describe('planAccountMove', () => {
  it('replaces an exact line one for one', () => {
    const plan = planAccountMove(
      [{ id: 'l1', account_number: '6580', debit_amount: 43640, credit_amount: 0, line_description: 'Juridiskt biträde' }, { id: 'l2', account_number: '2641', debit_amount: 10910, credit_amount: 0, line_description: null }],
      '6580', '6550', 43640, 'Juridiskt biträde',
    )
    expect(plan).toEqual({ strike: ['l1'], add: [{ account_number: '6550', debit_amount: 43640, credit_amount: 0, line_description: 'Juridiskt biträde' }] })
  })

  it('splits an aggregate line so the old account keeps the rest', () => {
    const plan = planAccountMove(
      [{ id: 'l1', account_number: '6580', debit_amount: 30548, credit_amount: 0, line_description: 'Nordljus' }],
      '6580', '6550', 43640, 'Juridiskt biträde',
    )
    expect(plan).toEqual({
      strike: ['l1'],
      add: [
        { account_number: '6580', debit_amount: 0, credit_amount: 13092, line_description: 'Nordljus' },
        { account_number: '6550', debit_amount: 43640, credit_amount: 0, line_description: 'Juridiskt biträde' },
      ],
    })
  })

  it('moves a negative line (a discount) on the credit side', () => {
    const plan = planAccountMove(
      [{ id: 'l1', account_number: '6580', debit_amount: 0, credit_amount: 13092, line_description: 'Rabatt' }],
      '6580', '6550', -13092, 'Rabatt',
    )
    expect(plan).toEqual({ strike: ['l1'], add: [{ account_number: '6550', debit_amount: 0, credit_amount: 13092, line_description: 'Rabatt' }] })
  })

  it('gives up when the entry holds nothing on the old account', () => {
    expect(planAccountMove([{ id: 'l1', account_number: '5420', debit_amount: 100, credit_amount: 0, line_description: null }], '6580', '6550', 100, 'x')).toBeNull()
  })
})

describe('PATCH /api/supplier-invoices/[id]/items/[itemId]', () => {
  beforeEach(() => {
    reset()
    vi.clearAllMocks()
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null })
  })

  it('validates the account number', async () => {
    const res = await PATCH(req({ account_number: '65' }), params)
    expect(res.status).toBe(400)
  })

  it('is 404 for an invoice outside the company', async () => {
    enqueue({ data: null })
    const res = await PATCH(req({ account_number: '6550' }), params)
    expect(res.status).toBe(404)
  })

  it('refuses a settled invoice', async () => {
    enqueue({ data: { id: 'inv-1', status: 'paid', registration_journal_entry_id: 'je-1' } })
    const res = await PATCH(req({ account_number: '6550' }), params)
    expect(res.status).toBe(409)
  })

  it('updates the item and corrects the registration verifikat inline', async () => {
    enqueue({ data: { id: 'inv-1', status: 'registered', registration_journal_entry_id: 'je-1' } })
    enqueue({ data: { id: 'item-1', account_number: '6580', line_total: 43640, description: 'Juridiskt biträde' } })
    enqueue({ data: [{ id: 'item-1' }] }) // item update
    enqueue({ data: [{ id: 'l1', account_number: '6580', debit_amount: 43640, credit_amount: 0, line_description: null }] })
    enqueue({ data: [] }) // no posted storno reverses the verifikat (inline rättelse guard)
    enqueue({ data: { source_type: 'supplier_invoice_registered', lines: [{ id: 'l1', account_number: '6580', debit_amount: 43640, credit_amount: 0 }] } }) // importmoms read (#94)
    enqueue({ data: { ok: true } }) // rpc
    const { status, body } = await parseJsonResponse<{ data: { changed: boolean; corrected: boolean } }>(await PATCH(req({ account_number: '6550' }), params))
    expect(status).toBe(200)
    expect(body.data).toEqual({ changed: true, corrected: true })
    expect(findCall('supplier_invoice_items', 'update')?.[0]).toEqual({ account_number: '6550' })
    expect(mockSupabase.rpc).toHaveBeenCalledWith('correct_entry_lines_inline', expect.objectContaining({
      p_entry_id: 'je-1',
      p_strike_line_ids: ['l1'],
      p_new_lines: [{ account_number: '6550', debit_amount: 43640, credit_amount: 0, line_description: 'Juridiskt biträde', dimensions: {} }],
      p_user_id: 'user-1',
    }))
  })

  it('reverts the item when the correction is refused', async () => {
    enqueue({ data: { id: 'inv-1', status: 'registered', registration_journal_entry_id: 'je-1' } })
    enqueue({ data: { id: 'item-1', account_number: '6580', line_total: 100, description: 'x' } })
    enqueue({ data: [{ id: 'item-1' }] })
    enqueue({ data: [{ id: 'l1', account_number: '6580', debit_amount: 100, credit_amount: 0, line_description: null }] })
    enqueue({ data: [] }) // no posted storno reverses the verifikat (inline rättelse guard)
    enqueue({ data: { source_type: 'supplier_invoice_registered', lines: [{ id: 'l1', account_number: '6580', debit_amount: 100, credit_amount: 0 }] } }) // importmoms read (#94)
    enqueue({ data: null, error: { code: 'P0001', message: 'Perioden är låst' } })
    enqueue({ data: null }) // revert update
    const res = await PATCH(req({ account_number: '6550' }), params)
    expect(res.status).toBe(409)
    const updates = mockSupabase.from.mock.calls.filter((c: unknown[]) => c[0] === 'supplier_invoice_items').length
    expect(updates).toBeGreaterThanOrEqual(3)
  })

  it('says when the row moves to a personbil account with all its VAT deducted, and moves it', async () => {
    const lines = [
      { id: 'l1', account_number: '5410', debit_amount: 4000, credit_amount: 0 },
      { id: 'l2', account_number: '2641', debit_amount: 1000, credit_amount: 0 },
      { id: 'l3', account_number: '2440', debit_amount: 0, credit_amount: 5000 },
    ]
    enqueue({ data: { id: 'inv-1', status: 'registered', registration_journal_entry_id: 'je-1' } })
    enqueue({ data: { id: 'item-1', account_number: '5410', line_total: 4000, vat_amount: 1000, description: 'Billeasing' } })
    enqueue({ data: [{ id: 'item-1' }] })
    enqueue({ data: lines })
    enqueue({ data: [] })
    enqueue({ data: { source_type: 'supplier_invoice_registered', lines } })
    enqueue({ data: { ok: true } })
    const { status, body } = await parseJsonResponse<{ data: unknown; warnings: Array<{ code: string; message: string; message_en: string }> }>(
      await PATCH(req({ account_number: '5615' }), params),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ changed: true, corrected: true })
    expect(body.warnings).toEqual([
      { code: 'PERSONBIL_VAT_ABOVE_HALF', message: expect.stringContaining('högst hälften'), message_en: expect.stringContaining('at most half') },
    ])
  })

  it('says it on an invoice no verifikat books yet, and nothing when half the VAT is a cost already', async () => {
    const move = async (vatAmount: number, invoice: Record<string, unknown> = {}) => {
      enqueue({ data: { id: 'inv-1', status: 'registered', registration_journal_entry_id: null, ...invoice } })
      enqueue({ data: { id: 'item-1', account_number: '5410', line_total: 4500, vat_amount: vatAmount, description: 'Billeasing' } })
      if (invoice.vat_treatment) enqueue({ data: [] }) // the chart, for an account the Swedish return reads
      enqueue({ data: [{ id: 'item-1' }] })
      const { body } = await parseJsonResponse<{ data: unknown; warnings?: Array<{ code: string }> }>(await PATCH(req({ account_number: '5615' }), params))
      expect(body.data).toEqual({ changed: true, corrected: false })
      return body.warnings?.map((warning) => warning.code)
    }
    expect(await move(1125)).toEqual(['PERSONBIL_VAT_ABOVE_HALF'])
    reset()
    expect(await move(500)).toBeUndefined()
    reset()
    // Reported in another country: its VAT is not Swedish ingående moms.
    expect(await move(1125, { vat_treatment: 'foreign_registration' })).toBeUndefined()
  })

  it('is a no-op when the account is unchanged', async () => {
    enqueue({ data: { id: 'inv-1', status: 'registered', registration_journal_entry_id: 'je-1' } })
    enqueue({ data: { id: 'item-1', account_number: '6550', line_total: 100, description: 'x' } })
    const { body } = await parseJsonResponse<{ data: { changed: boolean } }>(await PATCH(req({ account_number: '6550' }), params))
    expect(body.data.changed).toBe(false)
  })
})
