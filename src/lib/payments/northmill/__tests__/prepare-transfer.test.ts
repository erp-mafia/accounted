import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OperationContext } from '@/lib/operations/types'
const { revalidate, rpc } = vi.hoisted(() => ({ revalidate: vi.fn(), rpc: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({ rpc }) }))
vi.mock('../transfer-plan', async () => ({
  ...await vi.importActual<typeof import('../transfer-plan')>('../transfer-plan'),
  revalidateNorthmillTransfer: revalidate,
}))
import { prepareNorthmillTransfer } from '../prepare-transfer'
const ctx = { companyId: 'company', userId: 'writer', supabase: {} } as OperationContext
const input = { kind: 'internal', from_cash_account_id: '11111111-1111-4111-8111-111111111111',
  to_cash_account_id: '22222222-2222-4222-8222-222222222222', amount_ore: 1000, execution_date: '2030-01-15', message: 'Transfer' }
const body = { input, review_digest: 'a'.repeat(64), idempotency_key: '33333333-3333-4333-8333-333333333333' }
beforeEach(() => {
  vi.clearAllMocks()
  revalidate.mockResolvedValue({ ok: true, plan: { digest: body.review_digest, company_id: ctx.companyId } })
  rpc.mockResolvedValue({ data: { ok: true, order: { id: 'order', status: 'draft' }, replayed: false }, error: null })
})
describe('persisting Northmill transfer reviews', () => {
  it('rejects caller-supplied snapshots and invalid money before any read or write', async () => {
    expect(await prepareNorthmillTransfer(ctx, { ...body, company_id: 'elsewhere' })).toEqual({ ok: false, reason: 'invalid_input' })
    expect(await prepareNorthmillTransfer(ctx, { ...body, input: { ...input, amount_ore: 1.5 } })).toEqual({ ok: false, reason: 'invalid_input' })
    expect(revalidate).not.toHaveBeenCalled(); expect(rpc).not.toHaveBeenCalled()
  })
  it('re-resolves mappings and refuses a stale or foreign review without creating an order', async () => {
    for (const reason of ['mapping_changed', 'account_not_found']) {
      revalidate.mockResolvedValueOnce({ ok: false, reason })
      expect(await prepareNorthmillTransfer(ctx, body)).toEqual({ ok: false, reason })
    }
    expect(rpc).not.toHaveBeenCalled()
  })
  it('saves only the server-resolved plan and authenticated company and actor', async () => {
    expect(await prepareNorthmillTransfer(ctx, body)).toEqual({ ok: true, order: { id: 'order', status: 'draft', replayed: false } })
    expect(revalidate).toHaveBeenCalledWith(ctx.supabase, ctx.companyId, input, body.review_digest, undefined, { idempotencyKey: body.idempotency_key })
    expect(rpc).toHaveBeenCalledWith('create_northmill_transfer_order', { p_company_id: 'company', p_user_id: 'writer',
      p_plan: { digest: body.review_digest, company_id: 'company' }, p_idempotency_key: body.idempotency_key })
  })
  it('returns the original order on a replay and preserves duplicate and sandbox refusals', async () => {
    rpc.mockResolvedValueOnce({ data: { ok: true, order: { id: 'original', status: 'approved' }, replayed: true } })
    expect(await prepareNorthmillTransfer(ctx, body)).toEqual({ ok: true, order: { id: 'original', status: 'approved', replayed: true } })
    for (const code of ['already_in_payment', 'sandbox', 'idempotency_mismatch', 'mapping_changed']) {
      rpc.mockResolvedValueOnce({ data: { ok: false, code, order_id: code === 'already_in_payment' ? 'existing' : undefined } })
      expect(await prepareNorthmillTransfer(ctx, body)).toMatchObject({ ok: false, reason: code })
    }
  })
  it('surfaces database errors instead of claiming a draft was saved', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: new Error('database unavailable') })
    await expect(prepareNorthmillTransfer(ctx, body)).rejects.toThrow('database unavailable')
    rpc.mockResolvedValueOnce({ data: { ok: false, code: 'unexpected' } })
    await expect(prepareNorthmillTransfer(ctx, body)).rejects.toThrow('not saved')
  })
})
