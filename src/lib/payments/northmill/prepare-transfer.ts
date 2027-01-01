import { z } from 'zod'
import type { OperationContext } from '@/lib/operations/types'
import { createServiceClient } from '@/lib/supabase/server'
import { northmillTransferInput, revalidateNorthmillTransfer, type TransferRefusal } from './transfer-plan'

export const prepareNorthmillTransferInput = z.object({
  input: northmillTransferInput,
  review_digest: z.string().regex(/^[0-9a-f]{64}$/),
  idempotency_key: z.uuid(),
}).strict()
export type PrepareTransferRefusal = TransferRefusal | 'sandbox' | 'idempotency_mismatch' | 'already_in_payment'
export type PreparedTransfer = { id: string; status: string; replayed: boolean }

/** Save the reviewed instruction as a draft in the shared order lifecycle. Never contacts a bank. */
export async function prepareNorthmillTransfer(
  ctx: OperationContext, raw: unknown,
): Promise<{ ok: true; order: PreparedTransfer } | { ok: false; reason: PrepareTransferRefusal; orderId?: string }> {
  const parsed = prepareNorthmillTransferInput.safeParse(raw)
  if (!parsed.success) return { ok: false, reason: 'invalid_input' }
  const body = parsed.data
  const review = await revalidateNorthmillTransfer(ctx.supabase, ctx.companyId, body.input, body.review_digest, undefined, { idempotencyKey: body.idempotency_key })
  if (!review.ok) return review
  const { data, error } = await createServiceClient().rpc('create_northmill_transfer_order', {
    p_company_id: ctx.companyId, p_user_id: ctx.userId, p_plan: review.plan,
    p_idempotency_key: body.idempotency_key,
  })
  if (error) throw error
  const result = data as { ok: boolean; code?: string; order_id?: string; order?: { id: string; status: string }; replayed?: boolean }
  if (result?.ok && result.order) return { ok: true, order: { id: result.order.id, status: result.order.status, replayed: result.replayed === true } }
  const refusals: readonly string[] = ['sandbox', 'idempotency_mismatch', 'already_in_payment', 'past_date',
    'mapping_changed', 'account_not_found', 'mapping_required', 'routing_missing', 'invalid_payload']
  if (!result || !refusals.includes(result.code ?? '')) throw new Error('Northmill transfer order was not saved')
  return { ok: false, reason: result.code === 'invalid_payload' ? 'invalid_input' : result.code as PrepareTransferRefusal, orderId: result.order_id }
}
