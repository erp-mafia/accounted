/**
 * Where a supplier credit note rests, from the moment it is created.
 *
 * A kreditfaktura from a supplier is the reversal of an invoice we already
 * registered: Accounted creates it from the original with Kreditera, books
 * the reversing verifikat in the same request and moves the original to
 * 'credited'. Nothing is left to attest and nothing is left to pay, so the
 * row must never enter the payable lifecycle (registered, approved, overdue,
 * paid, partially_paid).
 *
 * It used to be inserted at that lifecycle's entry state, 'registered', which
 * every consumer reads as "waiting for attest": the worklist counted it as
 * "1 leverantörsfaktura att attestera" while the detail page (correctly)
 * offered no attest for a credit note, so the item could never be cleared
 * (support case 2026-09-04). 'credited' is the status the provider importers
 * already give incoming credit notes, and the CHECK constraint
 * supplier_invoices_credit_note_not_payable (20260904190000) holds every
 * writer to it.
 */
export const SUPPLIER_CREDIT_NOTE_STATUS = 'credited' as const

/**
 * The columns of the original that a credit note mirrors. Deliberately a
 * structural type (not Pick<SupplierInvoice>): the v1 route reads the original
 * through a narrower projection whose vat_treatment is a plain string.
 */
export interface SupplierCreditNoteSource {
  id: string
  supplier_id: string
  supplier_invoice_number: string | null
  currency: string
  exchange_rate: number | null
  vat_treatment: string
  reverse_charge: boolean
  /** Goods or services under an EU supplier's reverse charge; the credit books the same box. */
  reverse_charge_kind?: string | null
  /** The VAT registration in another country the original is reported under; the credit is too, archived or not. */
  vat_registration_id?: string | null
  registration_purchase?: string | null
  subtotal: number
  subtotal_sek: number | null
  vat_amount: number
  vat_amount_sek: number | null
  total: number
  total_sek: number | null
  default_dimensions?: Record<string, string> | null
}

export interface SupplierCreditNoteContext {
  userId: string
  companyId: string
  arrivalNumber: number
  /** ISO yyyy-MM-dd: the credit note's invoice and due date. */
  date: string
  /**
   * The supplier's own number for the credit note, when there is a document
   * (ML 17 kap 22 §: every kreditfaktura carries its own number). Without one
   * the row takes KREDIT-<original number>.
   */
  supplierCreditNoteNumber?: string | null
  /** The supplier's credit note document: the underlag the row points at. */
  documentId?: string | null
  /**
   * Crediting a self-billing invoice (crm#1367): the credit note is ours too,
   * numbered from the same series by the insert trigger, under the original's
   * agreement, with a snapshot that names the invoice it credits.
   */
  selfBilling?: { agreementRef: string; snapshot: Record<string, unknown> } | null
}

const GIVEN_NUMBER_PREFIX = 'KREDIT-'

/** Whether a credit's number is the supplier's own, printed on it, and not one it was given here after the invoice it credits. */
export function isSuppliersOwnCreditNumber(number: string | null | undefined): boolean {
  const printed = number?.trim()
  return !!printed && !printed.toUpperCase().startsWith(GIVEN_NUMBER_PREFIX)
}

/**
 * The number a credit note row carries: the supplier's own, else
 * KREDIT-<original>. An original without a number gives a credit note
 * without one (NULL, never "KREDIT-" or "KREDIT-null"): credited_invoice_id
 * already ties the two together.
 */
export function supplierCreditNoteNumber(
  originalNumber: string | null,
  supplierNumber: string | null | undefined,
): string | null {
  const own = supplierNumber?.trim()
  if (own) return own
  return originalNumber?.trim() ? `${GIVEN_NUMBER_PREFIX}${originalNumber}` : null
}

/**
 * The supplier_invoices row for a credit note that reverses `original`.
 *
 * One builder behind creditSupplierInvoice (./credit.ts), the service the
 * dashboard route, the v1 route and the MCP executor all call, so the
 * resting status, the zero remaining amount and the copied amounts cannot
 * drift between them.
 */
export function buildSupplierCreditNoteRow(
  original: SupplierCreditNoteSource,
  ctx: SupplierCreditNoteContext,
) {
  return {
    user_id: ctx.userId,
    company_id: ctx.companyId,
    supplier_id: original.supplier_id,
    arrival_number: ctx.arrivalNumber,
    supplier_invoice_number: ctx.selfBilling
      ? null
      : supplierCreditNoteNumber(original.supplier_invoice_number, ctx.supplierCreditNoteNumber),
    ...(ctx.selfBilling
      ? {
          is_self_billed: true,
          self_billing_agreement_ref: ctx.selfBilling.agreementRef,
          self_billing_snapshot: ctx.selfBilling.snapshot,
        }
      : {}),
    invoice_date: ctx.date,
    due_date: ctx.date,
    status: SUPPLIER_CREDIT_NOTE_STATUS,
    currency: original.currency,
    exchange_rate: original.exchange_rate,
    vat_treatment: original.vat_treatment,
    reverse_charge: original.reverse_charge,
    reverse_charge_kind: original.reverse_charge_kind ?? null,
    ...(original.vat_registration_id
      ? { vat_registration_id: original.vat_registration_id, registration_purchase: original.registration_purchase }
      : {}),
    subtotal: original.subtotal,
    subtotal_sek: original.subtotal_sek,
    vat_amount: original.vat_amount,
    vat_amount_sek: original.vat_amount_sek,
    total: original.total,
    total_sek: original.total_sek,
    // A credit note is never a payable: nothing remains to pay on it.
    remaining_amount: 0,
    is_credit_note: true,
    credited_invoice_id: original.id,
    // Copy the original's dimension bag so the reversal nets against the
    // same dimension cells in reports (dimensions PR7).
    default_dimensions: original.default_dimensions ?? {},
    document_id: ctx.documentId ?? null,
  }
}

/**
 * What a supplier invoice row does to leverantörsskulder (244x), in SEK: the
 * net credit its registration voucher shows.
 *
 * An invoice credits 2440 by its total. A kreditfaktura debits it (Dr 2440,
 * Cr cost, Cr 2641), so its effect is the total negated: the row is stored in
 * magnitudes beside is_credit_note (buildSupplierCreditNoteRow above), and a
 * reader that compares the stored figure with the ledger would see every
 * credit note as a mismatch. The migration's voucher linking is that reader
 * (lib/invoices/link-migrated-registration-vouchers.ts corroborates the
 * amount before it links). A row imported before #2838 holds the provider's
 * negative total on an unflagged row and passes through unchanged.
 */
export function supplierPayableEffectSek(
  totalSek: number | null | undefined,
  isCreditNote: boolean | null | undefined,
): number | null {
  if (typeof totalSek !== 'number' || !Number.isFinite(totalSek)) return null
  if (!isCreditNote) return totalSek
  return totalSek === 0 ? 0 : -Math.abs(totalSek)
}
