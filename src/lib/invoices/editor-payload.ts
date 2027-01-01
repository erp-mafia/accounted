/**
 * Pure payload builders for the invoice editor (components/invoices/
 * InvoiceEditor.tsx). Extracted so the exact request bodies the editor sends
 * to POST /api/invoices, PATCH /api/invoices/[id] and POST
 * /api/invoices/self-billed are pinned by unit tests: the repo renders no
 * components in tests, so these builders are the byte-compatibility ratchet
 * under any editor re-layout.
 *
 * Nothing in here may read component state: every input arrives as an
 * argument, every function is a pure mapping from form data to wire body.
 */

import { NO_VAT_STATEMENT, type InvoiceVatOverride } from '@/lib/invoices/invoice-vat-override'
import { storableText } from '@/lib/invariants/storable-text'
import { buyersPayload, isSharing, type BuyerFormRow } from '@/lib/invoices/deduction-buyers-form'
import { ownDeductionPayload } from '@/lib/invoices/own-deduction-form'
import type { DeductionType } from '@/types'
import { SelfBillingInvoiceItemSchema } from '@/lib/api/schemas'

/** True when a dimensions bag ({sie_dim_no: code}) carries at least one value. */
export function hasDimensionValues(
  dims: Record<string, string> | null | undefined,
): boolean {
  return !!dims && Object.keys(dims).length > 0
}

/** The self-billing carrier fields the form always holds (default ''). */
export interface SelfBillingCarrierFields {
  external_invoice_number?: string
  self_billing_agreement_ref?: string
  received_date?: string
}

/** The per-item deduction fields (ROT/RUT, grön teknik) that are privacy-stripped when unused. */
export interface DeductionItemFields {
  deduction_type?: DeductionType | null
  labor_hours?: number | null
  work_type?: string | null
  housing_designation?: string | null
  apartment_number?: string | null
  brf_org_number?: string | null
}

/**
 * Per-item bags ride the payload only when they carry values: the server
 * treats an absent bag as "inherit the invoice's default_dimensions".
 */
export function pruneItemDimensions<
  T extends { dimensions?: Record<string, string> | null },
>(items: T[]): T[] {
  return items.map((item) =>
    hasDimensionValues(item.dimensions) ? item : { ...item, dimensions: undefined },
  )
}

/**
 * The form always carries the self-billing fields (they default to '' in both
 * create and edit mode). The editor's normal create/draft/edit flows never
 * use self-billing (that goes through /api/invoices/self-billed), so drop the
 * empty carriers before spreading the form data into the /api/invoices (or
 * PATCH) body: a bare external_invoice_number: '' otherwise trips the shared
 * CreateInvoiceSchema's min(1). Belt-and-suspenders; the server schema also
 * coerces '' to undefined for these fields.
 */
export function stripSelfBillingFields<T extends SelfBillingCarrierFields>(
  data: T,
): Omit<T, keyof SelfBillingCarrierFields> {
  const {
    external_invoice_number: _ein,
    self_billing_agreement_ref: _sbar,
    received_date: _rd,
    ...rest
  } = data
  return rest
}

/**
 * Privacy by default: ROT/RUT line fields are only sent to the API when the
 * line actually claims a deduction. Defaults are pre-instantiated as null in
 * the form state, but null personal-data fields shouldn't ride along on every
 * regular invoice.
 */
export function sanitizeDeductionItems<T extends DeductionItemFields>(
  items: T[],
): Array<T | Omit<T, keyof DeductionItemFields>> {
  return items.map((item) => {
    if (item.deduction_type) return item
    const {
      deduction_type: _dt,
      labor_hours: _lh,
      work_type: _wt,
      housing_designation: _hd,
      apartment_number: _an,
      brf_org_number: _bn,
      ...rest
    } = item
    return rest
  })
}

/**
 * The VAT treatment the editor states for the invoice itself (#2906 wire
 * pair): omvänd betalningsskyldighet for construction services (crm#1007),
 * or what the invoice carries from its source (carriedInvoiceVat). Both null
 * clears a stored statement. outside_scope only ever rides on a preview: a
 * räntefaktura draft keeps its own on save.
 */
export type EditorVatStatement = InvoiceVatOverride

/**
 * The statement the domestic reverse charge checkbox makes. Ticked, it
 * states reverse_charge_domestic. Unticked on a draft that had it, it clears
 * the statement. Otherwise nothing is sent, so a treatment set through the
 * API (an export or an intra-EU supply of goods) stays on the draft: the
 * server keeps a stored pair the body does not mention.
 */
export function domesticReverseChargeStatement(input: {
  checked: boolean
  /** The draft being edited states something the form no longer does. */
  stored: boolean
}): EditorVatStatement | undefined {
  if (input.checked) return { ...NO_VAT_STATEMENT, vat_treatment: 'reverse_charge_domestic' }
  if (input.stored) return NO_VAT_STATEMENT
  return undefined
}

export interface InvoiceWritePayloadOptions {
  /** POST with save_as_draft: true (unnumbered draft, no invoice.created). */
  saveAsDraft?: boolean
  /** Öresavrundning display flag (component state, not a form field). */
  oreRounding: boolean
  /** Invoice-level default dims: always sent so an edit can clear them ({} = none). */
  defaultDims: Record<string, string>
  /** The invoice's own VAT treatment (domesticReverseChargeStatement); absent = not sent. */
  vatStatement?: EditorVatStatement
  /**
   * Edit mode: the payment link the form opened with. One that is still the
   * same is not sent: a send can have given the draft another since, and this
   * one would replace it.
   */
  openedWithPaymentLink?: string
  /**
   * The text written on the Mejl tab, saved with the document. null clears a
   * saved one; absent = not sent, for a text nobody changed.
   */
  emailText?: { subject: string; body: string } | null
}

/**
 * The one body builder behind "Granska & skapa" (POST), "Spara som utkast"
 * (POST + save_as_draft) and edit mode (PATCH). Unifies the three previously
 * inline, near-identical builders in InvoiceEditor.tsx: same dimension
 * pruning, same ROT/RUT privacy strip, same invoice-level personnummer /
 * housing sanitization.
 *
 * A skattereduktion is claimed on a faktura only, and the server refuses one
 * on a quote, proforma or delivery note. The editor hides the Avdrag column
 * on those, so a row flagged before the document type was switched is sent
 * without its claim: what the document shows is what it saves.
 */
export function buildInvoiceWritePayload<
  TItem extends DeductionItemFields & { dimensions?: Record<string, string> | null },
  TForm extends SelfBillingCarrierFields & {
    items: TItem[]
    document_type?: string
    payment_link_url?: string
    deduction_personnummer?: string
    deduction_buyers?: BuyerFormRow[]
    deduction_amount?: string
  },
>(data: TForm, options: InvoiceWritePayloadOptions) {
  const items =
    data.document_type && data.document_type !== 'invoice'
      ? data.items.map((item) => ({ ...item, deduction_type: null }))
      : data.items
  const anyDeduction = items.some((i) => i.deduction_type)
  const sanitizedItems = sanitizeDeductionItems(pruneItemDimensions(items))
  return {
    ...stripSelfBillingFields(data),
    ...(data.payment_link_url === options.openedWithPaymentLink ? { payment_link_url: undefined } : {}),
    ...(options.saveAsDraft ? { save_as_draft: true } : {}),
    ...(options.vatStatement ?? {}),
    ...(options.emailText !== undefined
      ? {
          email_subject: options.emailText ? storableText(options.emailText.subject) : null,
          email_body: options.emailText ? storableText(options.emailText.body) : null,
        }
      : {}),
    ore_rounding: options.oreRounding,
    default_dimensions: options.defaultDims,
    items: sanitizedItems,
    // Invoice-level personnummer/housing only ride along when a deduction is
    // actually claimed somewhere. undefined keys disappear in JSON.
    // The buyers who share it replace the one number.
    ...(anyDeduction
      ? {
          deduction_buyers: buyersPayload(data.deduction_buyers, data.deduction_personnummer),
          ...(isSharing(data.deduction_buyers) ? { deduction_personnummer: undefined } : {}),
          // An emptied field is null: the full deduction, also on a draft
          // that had an amount of its own.
          deduction_amount: data.deduction_amount === undefined ? undefined : ownDeductionPayload(data.deduction_amount),
        }
      : {
          deduction_personnummer: undefined,
          deduction_buyers: undefined,
          deduction_amount: undefined,
          deduction_housing_designation: undefined,
        }),
  }
}

/** The reduced field set POST /api/invoices/self-billed accepts. */
export interface SelfBilledFormShape {
  customer_id: string
  external_invoice_number?: string
  self_billing_agreement_ref?: string
  invoice_date: string
  received_date?: string
  due_date: string
  currency: string
  notes?: string
  items: Array<{
    description: string
    quantity: number
    unit: string
    unit_price: number
    vat_rate: number
  }>
}

/**
 * The rows of a mottagen självfaktura whose quantity POST
 * /api/invoices/self-billed refuses, read from its own item schema (a
 * positive quantity). The editor's form schema takes 0 and negative for an
 * invoice (lib/invoices/line-quantity.ts), so self-billed mode marks these
 * rows inline instead of meeting a 400 after the click.
 */
export function selfBilledQuantityRefusals(items: ReadonlyArray<{ quantity: number }>): number[] {
  const quantity = SelfBillingInvoiceItemSchema.shape.quantity
  return items.flatMap((item, index) => (quantity.safeParse(item.quantity).success ? [] : [index]))
}

/**
 * Body mapper for a mottagen självfaktura (POST /api/invoices/self-billed):
 * a faithful revenue-only transcription, so items are reduced to the five
 * wire fields and none of the invoice-doc extras (document_type, ROT/RUT,
 * payment link, ore_rounding) are sent.
 */
export function buildSelfBilledPayload<T extends SelfBilledFormShape>(data: T) {
  return {
    customer_id: data.customer_id,
    external_invoice_number: data.external_invoice_number,
    self_billing_agreement_ref: data.self_billing_agreement_ref || undefined,
    invoice_date: data.invoice_date,
    received_date: data.received_date,
    due_date: data.due_date,
    currency: data.currency,
    notes: data.notes,
    items: data.items.map((i) => ({
      description: i.description,
      quantity: i.quantity,
      unit: i.unit,
      unit_price: i.unit_price,
      vat_rate: i.vat_rate,
    })),
  }
}
