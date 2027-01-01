/**
 * The two ways back in the attest of a supplier invoice: a person takes back
 * their own yes while nothing is paid, and an invoice an attester rejected is
 * sent for attest again. Neither touches what is booked.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { createServiceClient } from '@/lib/supabase/server'
import { requeueAttestRequest } from './attest-batches'
import { standingRejection } from './attest-policy'
import { loadAttestations, loadAttestInvoice, loadAttestMembers } from './attest-service'
import { canApproveSupplierInvoice } from './lifecycle'

interface TakeBackInput {
  invoiceId: string
  /** A service-role client the door already holds. */
  writer?: SupabaseClient
}

type WithdrawAnswer = { ok: true; attestation_id: string; status: string } | { ok: false; code: string; current_status?: string }

/**
 * Take back the person's own yes: withdraw_supplier_invoice_attest locks the
 * invoice, refuses one that is paid or whose payment is under way, and clears
 * the marker payments read. The invoice waits for attest again.
 */
export async function withdrawSupplierInvoiceAttest(
  ctx: OperationContext,
  input: TakeBackInput,
): Promise<OperationOutcome<{ supplier_invoice_id: string; attestation_id: string; status: string }>> {
  const { companyId, userId, log } = ctx
  const service = input.writer ?? createServiceClient()
  const { data, error } = await service.rpc('withdraw_supplier_invoice_attest', {
    p_company_id: companyId,
    p_invoice_id: input.invoiceId,
    p_user_id: userId,
  })
  if (error || !data) {
    log.error('supplier invoice attest not taken back', error ?? new Error('withdraw_supplier_invoice_attest answered nothing'), { invoiceId: input.invoiceId })
    return { ok: false, code: 'ATTEST_WITHDRAW_FAILED' }
  }
  const answer = data as WithdrawAnswer
  if (!answer.ok) {
    return { ok: false, code: answer.code, ...(answer.current_status ? { details: { current_status: answer.current_status } } : {}) }
  }
  return { ok: true, data: { supplier_invoice_id: input.invoiceId, attestation_id: answer.attestation_id, status: answer.status } }
}

/**
 * Send an invoice that stands on a rejection for attest again, corrected or
 * not: anyone who keeps the books, or whoever rejected it (they changed their
 * mind, so nobody is mailed). The attesters are asked in a round of their own.
 */
export async function sendForAttestAgain(ctx: OperationContext, input: TakeBackInput): Promise<OperationOutcome<{ supplier_invoice_id: string }>> {
  const { supabase, companyId, userId, log } = ctx
  const invoice = await loadAttestInvoice(supabase, companyId, input.invoiceId)
  if (!invoice) return { ok: false, code: 'SI_NOT_FOUND' }
  if (!canApproveSupplierInvoice(invoice)) return { ok: false, code: 'ATTEST_NOT_PENDING', details: { current_status: invoice.status } }
  const service = input.writer ?? createServiceClient()
  const [trail, members] = await Promise.all([loadAttestations(supabase, companyId, invoice.id), loadAttestMembers(service, companyId)])
  const rejection = standingRejection(trail)
  const own = rejection?.user_id === userId
  if (!members.writers.has(userId) && !(own && members.attesters.has(userId))) return { ok: false, code: 'FORBIDDEN' }
  if (!rejection) return { ok: false, code: 'ATTEST_NOT_REJECTED' }

  const { error } = await service
    .from('supplier_invoice_attestations')
    .update({ resubmitted_at: new Date().toISOString(), resubmitted_by: userId })
    .eq('company_id', companyId)
    .eq('supplier_invoice_id', invoice.id)
    .eq('user_id', rejection.user_id)
    .eq('decided_at', rejection.decided_at)
    // Sent by someone else a moment ago: it is sent, which is what was asked for.
    .is('resubmitted_at', null)
  if (error) throw error
  if (!own) {
    await requeueAttestRequest(service, companyId, invoice.id).catch((cause) =>
      log.warn('attest request not queued after a correction; Att göra still asks', {
        invoiceId: invoice.id,
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    )
  }
  return { ok: true, data: { supplier_invoice_id: invoice.id } }
}
