import type { SupabaseClient } from '@supabase/supabase-js'
import { computeLineDeductions, type DeductionType } from '@/lib/bookkeeping/rot-rut-rules'
import { computeLineNet, computeLineVat } from '@/lib/bookkeeping/invoice-line-amounts'
import { dbError } from '@/lib/errors/db-error'
import {
  editedDeductionBuyers,
  type CustomerNumber,
  type DeductionBuyerInput,
  type ShownDeductionBuyer,
} from '@/lib/invoices/deduction-buyers-stored'
import { customerCardPersonnummer } from '@/lib/invoices/deduction-personnummer'
import { encryptPersonnummer } from '@/lib/salary/personnummer'
import type { StoredDeductionBuyer } from '@/types'

/** A replacement line as gnubok_update_invoice resolved it. */
interface ReplacementLine {
  line_type?: string | null
  quantity: number
  unit_price: number
  discount_percent?: number | null
  vat_rate: number
  deduction_type?: DeductionType | null
  work_type?: string | null
}

/** A staged buyer in the approval preview: no id, since the approval gives a new buyer its own. */
export type PreviewDeductionBuyer = Omit<ShownDeductionBuyer, 'id'>

export const previewBuyers = (buyers: readonly ShownDeductionBuyer[]): PreviewDeductionBuyer[] =>
  buyers.map(({ id: _id, ...buyer }) => buyer)

/**
 * The buyers a staged draft edit leaves on the invoice, with each one's
 * kronor, or the reason the approval would refuse them. `lines` are the edit's
 * replacement lines; without them the draft's own rows are read.
 */
export async function previewEditedBuyers(
  supabase: SupabaseClient,
  companyId: string,
  edit: {
    invoice: {
      id: string
      customer_id: string
      currency: string | null
      deduction_personnummer_encrypted?: string | null
    }
    existing: readonly StoredDeductionBuyer[] | null
    given: readonly DeductionBuyerInput[] | undefined
    lines: readonly ReplacementLine[] | undefined
  },
): Promise<{ ok: true; buyers: PreviewDeductionBuyer[] } | { ok: false; error: string }> {
  const { invoice, existing, given, lines } = edit
  let rows: Parameters<typeof editedDeductionBuyers>[1]['lines']
  if (lines) {
    const deductions = computeLineDeductions(
      lines.map((line) => ({
        unit_price: line.unit_price,
        quantity: line.quantity,
        discount_percent: line.discount_percent ?? 0,
        deduction_type: line.line_type === 'text' ? null : (line.deduction_type ?? null),
        vat_rate: line.vat_rate,
        work_type: line.work_type ?? null,
      })),
      { currency: invoice.currency },
    )
    rows = lines.map((line, i) => {
      const net = line.line_type === 'text' ? 0 : computeLineNet(line.quantity, line.unit_price, line.discount_percent)
      return {
        line_type: line.line_type === 'text' ? 'text' as const : 'product' as const,
        deduction_type: line.line_type === 'text' ? null : (line.deduction_type ?? null),
        work_type: line.work_type ?? null,
        line_total: net,
        vat_amount: computeLineVat(net, line.vat_rate),
        deduction_amount: deductions[i],
      }
    })
  } else {
    const { data, error } = await supabase
      .from('invoice_items')
      .select('line_type, deduction_type, work_type, line_total, vat_amount, deduction_amount')
      .eq('invoice_id', invoice.id)
    if (error) throw dbError(error)
    rows = (data ?? []) as typeof rows
  }

  // The number the customer may leave out, as buildInvoiceWriteData finds it.
  let customer: CustomerNumber = { name: null, encrypted: null }
  if (given?.some((buyer) => !buyer.personnummer_encrypted)) {
    const { data, error } = await supabase
      .from('customers')
      .select('name, customer_type, personal_number')
      .eq('id', invoice.customer_id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) throw dbError(error)
    const onCard = data ? customerCardPersonnummer(data) : null
    customer = {
      name: data?.name ?? null,
      encrypted: invoice.deduction_personnummer_encrypted ?? (onCard ? encryptPersonnummer(onCard) : null),
    }
  }

  const result = editedDeductionBuyers(given, { currency: invoice.currency, existing, customer, lines: rows })
  return result.ok ? { ok: true, buyers: previewBuyers(result.buyers) } : result
}
