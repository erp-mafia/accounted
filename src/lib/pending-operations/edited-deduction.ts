import type { SupabaseClient } from '@supabase/supabase-js'
import {
  computeLineDeductions,
  ownDeductionError,
  ownDeductionIssue,
  type DeductionType,
} from '@/lib/bookkeeping/rot-rut-rules'
import { computeLineNet, computeLineVat } from '@/lib/bookkeeping/invoice-line-amounts'
import { dbError } from '@/lib/errors/db-error'
import {
  editedDeductionBuyers,
  type CustomerNumber,
  type DeductionBuyerInput,
  type ShownDeductionBuyer,
} from '@/lib/invoices/deduction-buyers-stored'
import { customerCardPersonnummer } from '@/lib/invoices/deduction-personnummer'
import { fetchOwnDeduction } from '@/lib/invoices/own-deduction-stored'
import { sumOre } from '@/lib/money'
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

/** A row as the draft would store it: the lines editedDeductionBuyers reads, with their rate. */
type EditedRow = Parameters<typeof editedDeductionBuyers>[1]['lines'][number] & {
  line_total: number
  vat_rate: number
}

/** A staged buyer in the approval preview: no id, since the approval gives a new buyer its own. */
export type PreviewDeductionBuyer = Omit<ShownDeductionBuyer, 'id'>

export const previewBuyers = (buyers: readonly ShownDeductionBuyer[]): PreviewDeductionBuyer[] =>
  buyers.map(({ id: _id, ...buyer }) => buyer)

/**
 * The skattereduktion a staged draft edit leaves on the invoice: the amount,
 * and the buyers who share it with each one's kronor. Or the reason the
 * approval would refuse them. `lines` are the edit's replacement lines;
 * without them the draft's own rows are read. `ownAmount` as
 * InvoiceWriteInput.deduction_amount: null is the full deduction, undefined
 * keeps the draft's.
 */
export async function previewEditedDeduction(
  supabase: SupabaseClient,
  companyId: string,
  edit: {
    invoice: {
      id: string
      customer_id: string
      currency: string | null
      deduction_total?: number | string | null
      deduction_personnummer_encrypted?: string | null
    }
    existing: readonly StoredDeductionBuyer[] | null
    given: readonly DeductionBuyerInput[] | undefined
    ownAmount: number | null | undefined
    lines: readonly ReplacementLine[] | undefined
  },
): Promise<{ ok: true; buyers: PreviewDeductionBuyer[]; deductionTotal: number } | { ok: false; error: string }> {
  const { invoice, existing, given, lines } = edit
  let rows: EditedRow[]
  // As buildInvoiceWriteData: a company outside the VAT register charges none,
  // also on a draft from before it left, so its lines give less. A failed read
  // is no answer.
  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('vat_registered')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsError) throw dbError(settingsError)
  const chargesVat = settings?.vat_registered !== false
  if (lines) {
    rows = lines.map((line) => {
      const text = line.line_type === 'text'
      const vatRate = chargesVat ? line.vat_rate : 0
      const net = text ? 0 : computeLineNet(line.quantity, line.unit_price, line.discount_percent)
      return {
        line_type: text ? 'text' : 'product',
        deduction_type: text ? null : (line.deduction_type ?? null),
        work_type: line.work_type ?? null,
        line_total: net,
        vat_rate: vatRate,
        vat_amount: computeLineVat(net, vatRate),
        deduction_amount: 0,
      }
    })
  } else {
    const { data, error } = await supabase
      .from('invoice_items')
      .select('line_type, deduction_type, work_type, line_total, vat_rate, vat_amount, deduction_amount')
      .eq('invoice_id', invoice.id)
      .order('sort_order', { ascending: true })
    if (error) throw dbError(error)
    rows = ((data ?? []) as EditedRow[]).map((row) =>
      chargesVat ? row : { ...row, vat_rate: 0, vat_amount: 0 },
    )
  }

  // Worked out again also when the edit names neither lines nor an amount: the
  // approval rebuilds the draft's own lines, and what they give can have
  // changed since they were saved.
  const items = rows.map((row) => ({
    quantity: 1,
    unit_price: row.line_total,
    vat_rate: row.vat_rate,
    deduction_type: row.deduction_type,
    work_type: row.work_type,
  }))
  let ownAmount = edit.ownAmount
  if (ownAmount === undefined && rows.some((row) => row.deduction_type)) {
    ownAmount = await fetchOwnDeduction(supabase, companyId, invoice)
  }
  if (ownAmount != null) {
    const issue = ownDeductionIssue(items, { currency: invoice.currency, ownAmount })
    if (issue) return { ok: false, error: ownDeductionError(issue) }
  }
  const deductions = computeLineDeductions(items, { currency: invoice.currency, ownAmount })
  rows = rows.map((row, i) => ({ ...row, deduction_amount: deductions[i] }))
  const deductionTotal = sumOre(rows.map((row) => Number(row.deduction_amount ?? 0)))
  if (!given && !existing) return { ok: true, buyers: [], deductionTotal }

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
  return result.ok ? { ok: true, buyers: previewBuyers(result.buyers), deductionTotal } : result
}
