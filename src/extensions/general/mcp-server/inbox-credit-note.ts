/**
 * What the MCP tools answer for a supplier's credit note in the inbox that
 * was handed to the wrong one (issue #2980): nothing is staged, because a
 * credit note is never a payable, and a verifikat by hand leaves it out of
 * the leverantörsreskontra. The answer says which invoice it credits and
 * hands over to gnubok_credit_supplier_invoice: with that invoice when the
 * credit note is for all of it, with the inbox item alone when it is for no
 * whole invoice and the company can register it on its own, as the app
 * offers it (InboxCreditNotePanel). An amount that does not fit, or several
 * invoices it could be for, is handed back to the agent (and the user) to
 * decide, never guessed.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveInboxKind, type InboxKindSource } from '@/lib/documents/inbox-kind'
import { canRegisterOwnCredit } from '@/lib/invoices/supplier-credit-setoff/book'
import type { OperationContext } from '@/lib/operations/types'
import { creditSupplierInvoice } from '@/lib/supplier-invoices/credit'
import { creditsNoWholeInvoice } from '@/lib/supplier-invoices/credit-reading'
import { resolveInboxCreditTarget, type CreditTargetResolution, type InboxCreditNoteSource } from '@/lib/supplier-invoices/credit-target'
import { payableNetCredit } from '@/lib/supplier-invoices/register-booked'

/** What closes a credit registered on its own: the set-off a person makes on its page. */
export const CREDIT_SET_OFF_IN_APP =
  "the user sets it off against the supplier's open invoices in Accounted (Kvitta mot fakturor on the credit's page, /supplier-invoices/<supplier_invoice_id>)"

export interface CreditNoteHandoff {
  message: string
  preview: Record<string, unknown>
  next?: { description: string; tool?: string; args?: Record<string, unknown> }
}

/** The invoice a credit note in the inbox credits, and whether the company registers the credit note on its own instead. */
export async function readInboxCreditNote(
  supabase: SupabaseClient,
  companyId: string,
  item: InboxCreditNoteSource,
  hints: { supplierId?: string | null } = {},
): Promise<{ target: CreditTargetResolution; registersOwn: boolean }> {
  const target = await resolveInboxCreditTarget(supabase, companyId, item, hints)
  const registersOwn = creditsNoWholeInvoice(target) && (await canRegisterOwnCredit(supabase, companyId, item.extracted_data ?? null))
  return { target, registersOwn }
}

export function creditNoteHandoff(inboxItemId: string, target: CreditTargetResolution, registersOwn: boolean): CreditNoteHandoff {
  const preview = { document_kind: 'credit_note', credit_target: target }
  const invoice = target.invoice
  const label = invoice
    ? `${invoice.supplier_name ?? 'the supplier'}'s invoice ${invoice.supplier_invoice_number ?? invoice.supplier_invoice_id} (${invoice.total} ${invoice.currency})`
    : ''
  const lead = 'This inbox item is a credit note, not a supplier invoice: nothing was staged.'
  const onItsOwn = `gnubok_credit_supplier_invoice with inbox_item_id alone registers it on its own, below zero; then ${CREDIT_SET_OFF_IN_APP}.`
  const byHand =
    'Under kontantmetoden or in a foreign currency a credit note for no whole invoice is booked as its own verifikat (gnubok_create_voucher with this inbox_item_id).'
  const registerOwn = {
    description: 'Stage the credit note as a credit of its own.',
    tool: 'gnubok_credit_supplier_invoice',
    args: { inbox_item_id: inboxItemId },
  }
  // No args: with the inbox item alone the call would register it on its own.
  const creditPicked = {
    description: 'After the user picks the invoice, stage its credit with that supplier_invoice_id and this inbox_item_id.',
    tool: 'gnubok_credit_supplier_invoice',
  }

  switch (target.status) {
    case 'matched':
      return {
        message: `${lead} It credits ${label}. Credit that invoice with the inbox item: the credit note's date, number and document are used.`,
        preview,
        next: {
          description: `Stage the credit of ${label} from this credit note.`,
          tool: 'gnubok_credit_supplier_invoice',
          args: { supplier_invoice_id: invoice!.supplier_invoice_id, inbox_item_id: inboxItemId },
        },
      }
    case 'partial': {
      const part = `${lead} It credits only part of ${label} (${target.credit_total} of ${invoice!.total}), and the credit of an invoice always takes all of it: never pass that supplier_invoice_id.`
      return registersOwn
        ? { message: `${part} ${onItsOwn}`, preview, next: registerOwn }
        : { message: `${part} ${byHand}`, preview }
    }
    case 'amount_differs':
      return {
        message:
          `${lead} It references ${label}, but its amount was not read, exceeds the invoice or is in another currency. Check the amount on the underlag and correct it with gnubok_set_inbox_extracted_data, then call gnubok_credit_supplier_invoice with this inbox_item_id. `
          + (registersOwn ? 'An amount that is right as read is registered on its own, below zero, by that same call.' : `When the amount is right as read: ${byHand}`),
        preview,
        next: {
          description: 'Correct totals on the inbox item from the underlag, then retry.',
          tool: 'gnubok_set_inbox_extracted_data',
          args: { inbox_item_id: inboxItemId },
        },
      }
    case 'already_credited':
      return {
        message: `${lead} The invoice it references, ${label}, is already credited. Tell the user; do not credit again.`,
        preview,
      }
    case 'ambiguous':
      return {
        message:
          `${lead} ${target.candidates.length} invoices fit it (preview.credit_target.candidates). Ask the user which one it credits, then call gnubok_credit_supplier_invoice with that supplier_invoice_id and this inbox_item_id.`
          + (registersOwn ? ` When it credits none of them whole: ${onItsOwn}` : ''),
        preview,
        next: creditPicked,
      }
    default: {
      const open = target.candidates.length > 0
      const none = open
        ? `${lead} No invoice matches its reference or amount.`
        : `${lead} No registered invoice from this supplier matches it.`
      if (registersOwn) {
        return {
          message: open
            ? `${none} When the document or the user says it credits one of preview.credit_target.candidates whole, pass that supplier_invoice_id with this inbox_item_id. Otherwise (a part, several invoices, returned goods): ${onItsOwn}`
            : `${none} ${onItsOwn}`,
          preview,
          next: registerOwn,
        }
      }
      return open
        ? {
            message: `${none} preview.credit_target.candidates lists the supplier's invoices that can still be credited: ask the user which one it credits. ${byHand}`,
            preview,
            next: creditPicked,
          }
        : { message: `${none} Find the original with gnubok_list_supplier_invoices, or ask the user. ${byHand}`, preview }
    }
  }
}

/**
 * The same answer to a verifikat by hand that takes the credit note off
 * leverantörsskulder (crm#3305): the books then hold the credit and the
 * leverantörsreskontra does not. Null, and the verifikat is staged, when it
 * moves no skuld (a refund booked on the bank row) and when no tool registers
 * the credit: kontantmetoden, a foreign currency, an invoice Kreditera refuses
 * (rows that do not add up to it, SI_CREDIT_ROWS_MISMATCH).
 */
export async function creditNoteVoucherHandoff(
  ctx: OperationContext,
  item: InboxKindSource & InboxCreditNoteSource & { id: string },
  lines: Parameters<typeof payableNetCredit>[0],
): Promise<CreditNoteHandoff | null> {
  if (resolveInboxKind(item) !== 'credit_note' || payableNetCredit(lines) >= 0) return null
  const { target, registersOwn } = await readInboxCreditNote(ctx.supabase, ctx.companyId, item)
  const credited =
    target.status === 'matched'
    && (await creditSupplierInvoice(ctx, target.invoice!.supplier_invoice_id, { inbox_item_id: item.id }, { dryRun: true })).ok
  if (!credited && !registersOwn && target.status !== 'already_credited') return null
  const handoff = creditNoteHandoff(item.id, target, registersOwn)
  return { ...handoff, message: `${handoff.message} A verifikat by hand leaves the credit out of the leverantörsreskontra.` }
}
