import type { SupabaseClient } from '@supabase/supabase-js'
import type { CustomerType, Invoice } from '@/types'
import { isRegistrationInvoiceTreatment } from '@/lib/bookkeeping/invoice-line-vat-treatment'
import { checkAccountingMethod } from '@/lib/company/accounting-method'
import { storedVatOverride, type InvoiceVatTreatmentOverride } from '@/lib/invoices/invoice-vat-override'
import type { IssueRefusal } from '@/lib/invoices/issuable'
import { registrationInvoiceRefusal, registrationRowFits } from '@/lib/invoices/registration-vat-rules'
import { resolveInvoiceVatRules } from '@/lib/invoices/vat-rules'
import { createLogger } from '@/lib/logger'
import { fetchVatRegistration } from '@/lib/vat/vat-registrations'

const log = createLogger('invoices/registration-issue')

/**
 * Under kontantmetoden an invoice under a VAT registration in another
 * country is refused: its VAT would follow the payment, and the country's
 * return is kept per invoice.
 */
export async function registrationMethodRefusal(
  supabase: SupabaseClient,
  companyId: string,
): Promise<IssueRefusal | null> {
  const method = checkAccountingMethod(
    await supabase.from('company_settings').select('accounting_method').eq('company_id', companyId).maybeSingle(),
  )
  if (!method.ok) return { code: method.code, details: { ...method.details } }
  return method.accountingMethod === 'accrual' ? null : { code: 'INVOICE_VAT_REGISTRATION_CASH_METHOD' }
}

interface IssuedDraft {
  invoice_date: string
  currency: string
  vat_treatment_override: InvoiceVatTreatmentOverride | null
  delivery_country: string | null
  vat_registration_id: string | null
  seller_vat_number: string | null
  customer: {
    id: string
    customer_type: CustomerType
    vat_number: string | null
    vat_number_validated: boolean | null
    country: string | null
  } | null
  items: Array<{
    line_type: string | null
    vat_rate: number | null
    vat_amount: number | null
    revenue_account: string | null
    vat_account: string | null
    deduction_type: string | null
    accrual_period_start: string | null
    accrual_period_end: string | null
  }> | null
}

/**
 * Whether a draft made under a VAT registration in another country still
 * says what the registration and the customer say today. The draft was
 * checked when it was saved, and either can have changed since: the number,
 * an account, the dates it covers, the buyer's own VAT number.
 *
 * Every issue door asks it beside issuable, before a number is taken. It
 * reads what it needs itself, so a door that selects fewer columns gets the
 * same answer, and an invoice under the Swedish number costs no read.
 */
export async function registrationIssueRefusal(
  supabase: SupabaseClient,
  companyId: string,
  invoice: Pick<Invoice, 'id' | 'vat_treatment'>,
): Promise<IssueRefusal | null> {
  const settled = await settleRegistration(supabase, companyId, invoice)
  if (settled.refusal) return settled.refusal
  return settled.documentNumber === settled.sellerVatNumber
    ? null
    : { code: 'INVOICE_VAT_REGISTRATION_CHANGED', details: { ...settled.about, rows: [] } }
}

/**
 * The same question for the invoice a quote or proforma becomes, dated
 * `invoiceDate`. That is a new document: it states the number the
 * registration has now, whatever the one it is made from printed.
 */
export async function registrationForConversion(
  supabase: SupabaseClient,
  companyId: string,
  source: Pick<Invoice, 'id' | 'vat_treatment'>,
  invoiceDate: string,
): Promise<{ refusal: IssueRefusal } | { refusal: null; sellerVatNumber: string | null }> {
  return settleRegistration(supabase, companyId, source, invoiceDate)
}

type SettledRegistration =
  | { refusal: IssueRefusal }
  | {
      refusal: null
      /** The registration's number today; null for a document under the Swedish number. */
      sellerVatNumber: string | null
      /** The number the document has. */
      documentNumber: string | null
      about: Record<string, unknown>
    }

async function settleRegistration(
  supabase: SupabaseClient,
  companyId: string,
  invoice: Pick<Invoice, 'id' | 'vat_treatment'>,
  invoiceDate?: string,
): Promise<SettledRegistration> {
  if (!isRegistrationInvoiceTreatment(invoice.vat_treatment)) {
    return { refusal: null, sellerVatNumber: null, documentNumber: null, about: {} }
  }
  try {
    const { data, error } = await supabase
      .from('invoices')
      .select(
        'invoice_date, currency, vat_treatment_override, delivery_country, vat_registration_id, seller_vat_number, customer:customers(id, customer_type, vat_number, vat_number_validated, country), items:invoice_items(line_type, vat_rate, vat_amount, revenue_account, vat_account, deduction_type, accrual_period_start, accrual_period_end)',
      )
      .eq('id', invoice.id)
      .eq('company_id', companyId)
      .single()
    if (error) throw error
    const draft = data as unknown as IssuedDraft
    if (!draft.customer) return { refusal: { code: 'INVOICE_CUSTOMER_MISSING' } }

    const method = await registrationMethodRefusal(supabase, companyId)
    if (method) return { refusal: method }

    const registration = draft.vat_registration_id
      ? await fetchVatRegistration(supabase, companyId, draft.vat_registration_id)
      : null
    const resolved = resolveInvoiceVatRules(draft.customer, storedVatOverride(draft), registration)
    if (!resolved.ok) return { refusal: { code: resolved.code, details: resolved.details } }
    const { sale } = resolved
    if (!sale) return { refusal: { code: 'INVOICE_VAT_REGISTRATION_CHANGED' } }

    const items = draft.items ?? []
    const refused = registrationInvoiceRefusal(sale, { ...draft, invoice_date: invoiceDate ?? draft.invoice_date, items })
    if (refused) return { refusal: refused }

    const rates = new Set(resolved.permittedRates.map(({ rate }) => rate))
    const rows = items.flatMap((item, index) => {
      if (item.line_type === 'text') return []
      const row = { ...item, vat_rate: Number(item.vat_rate ?? 0), vat_amount: Number(item.vat_amount ?? 0) }
      return rates.has(row.vat_rate) && registrationRowFits(sale.registration.accounts, sale.purpose, row) ? [] : [index + 1]
    })
    const about = {
      vat_registration_id: sale.registration.vat_registration_id,
      registration_country: sale.registration.country,
    }
    if (rows.length > 0) return { refusal: { code: 'INVOICE_VAT_REGISTRATION_CHANGED', details: { ...about, rows } } }
    return { refusal: null, sellerVatNumber: sale.registration.vat_number, documentNumber: draft.seller_vat_number, about }
  } catch (err) {
    log.error('issue stopped: the VAT registration of the invoice could not be read', err as Error, { invoiceId: invoice.id })
    return { refusal: { code: 'INVOICE_VAT_REGISTRATION_UNREADABLE' } }
  }
}
