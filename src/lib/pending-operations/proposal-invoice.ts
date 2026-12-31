/**
 * The supplier invoice a proposal is about, as the attest view shows one
 * (components/supplier-invoices/attest/AttestFacts.tsx), so a yes to it reads
 * the same whether an agent proposed it or it waits in the app: the account
 * and why, the day it books on, when it is due, a payment that seems made.
 *
 *   - create_supplier_invoice_from_inbox: the invoice the approval registers,
 *     read off the staged params, and whether the approver may attest it in
 *     the same press;
 *   - approve_supplier_invoice: the invoice the approval attests, for the
 *     attest view to read the rest of itself.
 *
 * Reads only. The proposal's own params stay as staged.
 */
import type { OperationContext } from '@/lib/operations/types'
import { supplierInvoiceBooksOnRegistration, supplierInvoiceRegistrationDate } from '@/lib/bookkeeping/booking-mode'
import { isUuid } from '@/lib/invariants/uuid'
import { stagedConversion } from '@/lib/operations/inbox-convert'
import { SUPPLIER_PAYMENT_PROOF_RULES } from '@/lib/operations/supplier-invoice-payment-check'
import { registrantMayAttest } from '@/lib/supplier-invoices/attest-service'
import { loadPlannedInvoiceFacts, type AttestFactsView } from '@/lib/supplier-invoices/decision-facts'
import { verifikatBuiltAtApproval } from './built-at-approval'
import { attestAskedFor, type AttestsInvoice, type ProposalInvoice, type RegistersInvoice } from './proposal-invoice-type'

type ProposalRow = { operation_type: string; params: Record<string, unknown> | null }

/** Null for a proposal about no supplier invoice, or one whose staged fields no longer read. */
export async function loadProposalInvoice(ctx: OperationContext, op: ProposalRow): Promise<ProposalInvoice | null> {
  const attested = attestAskedFor(op)
  if (attested) return existingInvoice(ctx, attested)
  return verifikatBuiltAtApproval(op) ? plannedInvoice(ctx, op.params ?? {}) : null
}

async function existingInvoice({ supabase, companyId }: OperationContext, id: string): Promise<AttestsInvoice | null> {
  if (!isUuid(id)) return null
  const { data, error } = await supabase
    .from('supplier_invoices')
    .select('id, supplier_invoice_number, arrival_number, total, currency, due_date, supplier:suppliers(name)')
    .eq('company_id', companyId)
    .eq('id', id)
    .maybeSingle()
  if (error) throw error
  if (!data) return null
  const { id: supplier_invoice_id, supplier, total, ...invoice } = data
  const name = (supplier as unknown as { name: string | null } | null)?.name ?? null
  return { kind: 'attests', invoice: { ...invoice, supplier_invoice_id, supplier_name: name, total: Number(total) } }
}

async function plannedInvoice(ctx: OperationContext, params: Record<string, unknown>): Promise<RegistersInvoice | null> {
  const { supabase, companyId } = ctx
  const staged = stagedConversion(params)
  if (!staged.ok || staged.approvedTotal === null) return null
  const { body } = staged
  const [supplier, settings] = await Promise.all([
    supabase.from('suppliers').select('name, supplier_type, bankgiro, plusgiro').eq('company_id', companyId).eq('id', body.supplier_id).maybeSingle(),
    supabase.from('company_settings').select('accounting_method, defer_invoice_booking').eq('company_id', companyId).maybeSingle(),
  ])
  if (supplier.error) throw supplier.error
  if (settings.error) throw settings.error
  // stagedConversion reads a proposal without a currency as SEK.
  const { due_date: due, currency = 'SEK', invoice_date: invoiceDate } = body
  if (!due) return null
  const amount = { currency, total: staged.approvedTotal, total_sek: null, exchange_rate: body.exchange_rate ?? null }
  const lines = Array.isArray(params.items) ? (params.items as Array<Record<string, unknown>>) : []
  const books = supplierInvoiceBooksOnRegistration(settings.data, body, supplier.data?.supplier_type)
  const [facts, mayAttest]: [AttestFactsView, boolean] = await Promise.all([
    loadPlannedInvoiceFacts(
      supabase,
      companyId,
      {
        ...amount,
        supplier_id: body.supplier_id,
        supplier: supplier.data,
        invoice_date: invoiceDate,
        due_date: due,
        payment_reference: body.payment_reference ?? null,
        items: lines.map((line) => ({
          account_number: String(line.account_number),
          line_total: Number(line.line_total) || 0,
          description: typeof line.description === 'string' ? line.description : null,
        })),
      },
      SUPPLIER_PAYMENT_PROOF_RULES,
    ),
    // Registered but not booked, it is booked in a step of its own first, and asks for its attest there.
    books ? registrantMayAttest(ctx, { ...amount, supplier_id: body.supplier_id, is_credit_note: false, default_dimensions: body.default_dimensions, items: lines }) : false,
  ])
  return {
    kind: 'registers',
    supplier_name: supplier.data?.name ?? null,
    // stagedConversion refuses a proposal without one.
    supplier_invoice_number: String(params.supplier_invoice_number),
    facts,
    due,
    books_on: books ? supplierInvoiceRegistrationDate(body, supplier.data?.supplier_type) : null,
    attest: mayAttest,
  }
}
