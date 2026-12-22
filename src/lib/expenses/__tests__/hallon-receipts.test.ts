import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext } from '@/lib/operations/types'

vi.mock('server-only', () => ({}))
const uploadDocument = vi.fn()
const createExpenseClaim = vi.fn()
vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: (...a: unknown[]) => uploadDocument(...a) }))
vi.mock('@/lib/links/stamp', () => ({ linkBasisColumns: () => ({ link_basis: 'user_created' }) }))
vi.mock('@/lib/expenses/expense-claim-actions', () => ({ createExpenseClaim: (...a: unknown[]) => createExpenseClaim(...a) }))

import { HallonBundleSchema, hallonDescription, hallonFromDate, hallonReceiptReview, registerHallonReceipts, type HallonBundle } from '../hallon-receipts'

const pdf = Buffer.from('%PDF-1.4 receipt')
const receipt = (number: string, date: string, extra: Partial<HallonBundle['receipts'][number]> = {}) => ({
  number, kind: 'receipt' as const, date, total: 4.5, vat: 0.9, phone: '0700000001', periodFrom: date, periodTo: '2026-12-31',
  hasSpecification: true, fileName: `Utlägg - Hallon - ${number.slice(-2)}.pdf`, archived: true,
  sha256: createHash('sha256').update(pdf).digest('hex'), pdf: pdf.toString('base64'), ...extra,
})

/** A chainable query whose awaited value (or maybeSingle) is `result`. */
function query(result: { data: unknown; error: unknown }) {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'or', 'ilike', 'is', 'order', 'limit', 'update']) q[m] = vi.fn(() => q)
  q.maybeSingle = vi.fn(async () => result)
  q.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve)
  return q
}

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() }

describe('hallon receipts', () => {
  beforeEach(() => { uploadDocument.mockReset(); createExpenseClaim.mockReset() })

  it('describes a receipt with its phone and number', () => {
    expect(hallonDescription({ phone: '0700000001', number: '80000001', kind: 'receipt' }))
      .toBe('Mobilsurf Hallon 0700000001 - Mobiltelefon (kvitto 80000001)')
  })

  it('refuses a bundle whose VAT is not below the total', () => {
    expect(HallonBundleSchema.safeParse({ source: 'hallon', receipts: [receipt('80000001', '2026-12-01', { vat: 4.5 })] }).success).toBe(false)
    expect(HallonBundleSchema.safeParse({ source: 'hallon', receipts: [receipt('80000001', '2026-12-01')] }).success).toBe(true)
  })

  it('starts after legacy Hallon vouchers and at the newest numbered claim', async () => {
    const claims = query({ data: { expense_date: '2026-12-03' }, error: null })
    const legacy = query({ data: { entry_date: '2026-11-18' }, error: null })
    const supabase = { from: vi.fn((t: string) => t === 'expense_claims' ? claims : legacy) } as unknown as SupabaseClient
    expect(await hallonFromDate(supabase, 'c')).toBe('2026-12-03')
    const none = query({ data: null, error: null })
    const supabase2 = { from: vi.fn((t: string) => t === 'expense_claims' ? none : legacy) } as unknown as SupabaseClient
    expect(await hallonFromDate(supabase2, 'c')).toBe('2026-11-19')
  })

  it.each(['expense_claims', 'journal_entries'])('refuses to infer a fetch cutoff when %s cannot be read', async failed => {
    const ok = query({ data: null, error: null })
    const bad = query({ data: null, error: { code: '08006', message: 'connection reset' } })
    const supabase = { from: vi.fn((table: string) => table === failed ? bad : ok) } as unknown as SupabaseClient
    await expect(hallonFromDate(supabase, 'c')).rejects.toMatchObject({ code: '08006' })
  })

  it('registers new receipts on 6212 with VAT and skips numbers already registered', async () => {
    const existing = query({ data: [{ metadata: { source: 'hallon', receipt_number: '100001' } }], error: null })
    const update = query({ data: null, error: null })
    let calls = 0
    const supabase = { from: vi.fn(() => (calls++ === 0 ? existing : update)) } as unknown as SupabaseClient
    uploadDocument.mockResolvedValue({ id: 'doc-1' })
    createExpenseClaim.mockResolvedValue({ ok: true, data: { id: 'claim-1' }, created: true })
    const ctx = { supabase, companyId: 'c', userId: 'u', log } as unknown as OperationContext
    const results = await registerHallonReceipts(ctx, { source: 'hallon', receipts: [receipt('100001', '2026-12-01'), receipt('100002', '2026-12-02')] }, { claimant_name: 'Ägaren' })
    expect(results.map(r => [r.number, r.outcome])).toEqual([['100001', 'already_registered'], ['100002', 'registered']])
    expect(createExpenseClaim).toHaveBeenCalledTimes(1)
    expect(createExpenseClaim.mock.calls[0][1]).toMatchObject({
      expense_date: '2026-12-02', amount: 4.5, vat_amount: 0.9, currency: 'SEK', expense_account: '6212', claimant_name: 'Ägaren', document_id: 'doc-1',
    })
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ source: 'hallon', receipt_number: '100002' }) }))
  })

  it('refuses a PDF whose checksum does not match, without registering it', async () => {
    const supabase = { from: vi.fn(() => query({ data: [], error: null })) } as unknown as SupabaseClient
    const ctx = { supabase, companyId: 'c', userId: 'u', log } as unknown as OperationContext
    const results = await registerHallonReceipts(ctx, { source: 'hallon', receipts: [receipt('100003', '2026-12-01', { sha256: '0'.repeat(64) })] }, { claimant_name: 'Ägaren' })
    expect(results[0].outcome).toBe('failed')
    expect(uploadDocument).not.toHaveBeenCalled()
    expect(createExpenseClaim).not.toHaveBeenCalled()
  })
  it('registers only the receipts approved in the review, for the chosen employee', async () => {
    const supabase = { from: vi.fn(() => query({ data: [], error: null })) } as unknown as SupabaseClient
    uploadDocument.mockResolvedValue({ id: 'doc-2' })
    createExpenseClaim.mockResolvedValue({ ok: true, data: { id: 'claim-2' }, created: true })
    const ctx = { supabase, companyId: 'c', userId: 'u', log } as unknown as OperationContext
    const results = await registerHallonReceipts(ctx, { source: 'hallon', receipts: [receipt('200001', '2026-12-01'), receipt('200002', '2026-12-02')] },
      { employee_id: '11111111-1111-4111-8111-111111111111' }, ['200002'])
    expect(results.map(r => r.number)).toEqual(['200002'])
    expect(createExpenseClaim.mock.calls[0][1]).toMatchObject({ employee_id: '11111111-1111-4111-8111-111111111111' })
    expect(createExpenseClaim.mock.calls[0][1]).not.toHaveProperty('claimant_name')
  })

  it('the review lists facts without PDF bytes and marks registered receipts', async () => {
    const supabase = { from: vi.fn(() => query({ data: [{ metadata: {}, description: 'Mobilsurf Hallon 0700000002 - Mobiltelefon (kvitto 300002)' }], error: null })) } as unknown as SupabaseClient
    const rows = await hallonReceiptReview(supabase, 'c', { source: 'hallon', receipts: [receipt('300002', '2026-12-02'), receipt('300001', '2026-12-01')] })
    expect(rows.map(r => [r.number, r.registered, r.expense_account])).toEqual([['300001', false, '6212'], ['300002', true, '6212']])
    expect(rows[0]).not.toHaveProperty('pdf')
    expect(rows[0].description).toContain('kvitto 300001')
  })

  it('attaches the detailed specification to the verifikat of the claim', async () => {
    const supabase = { from: vi.fn(() => query({ data: [], error: null })) } as unknown as SupabaseClient
    uploadDocument.mockResolvedValue({ id: 'doc-3' })
    createExpenseClaim.mockResolvedValue({ ok: true, data: { id: 'claim-3', journal_entry_id: 'je-3' }, created: true })
    const ctx = { supabase, companyId: 'c', userId: 'u', log } as unknown as OperationContext
    const spec = Buffer.from('%PDF-1.4 spec')
    await registerHallonReceipts(ctx, { source: 'hallon', receipts: [receipt('400001', '2026-12-01', {
      specFileName: 'Utlägg - Hallon - 01 - specifikation.pdf', specSha256: createHash('sha256').update(spec).digest('hex'), specPdf: spec.toString('base64') })] }, { claimant_name: 'Ägaren' })
    expect(uploadDocument).toHaveBeenCalledTimes(2)
    expect(uploadDocument.mock.calls[1][3]).toMatchObject({ name: 'Utlägg - Hallon - 01 - specifikation.pdf' })
    expect(uploadDocument.mock.calls[1][4]).toMatchObject({ journal_entry_id: 'je-3' })
  })
})
