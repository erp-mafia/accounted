/**
 * The project row on the invoice PDF: the invoice's project (dimension 6 in
 * invoices.default_dimensions) printed as its own row under Vår referens,
 * when the company turned company_settings.invoice_show_project on.
 *
 * The invoice carries only the project's code; its name is read from the
 * dimension register (dimension_values under the company's dimension 6). A
 * code the register does not know (a value deleted after the invoice was
 * written) prints the code alone.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { DIM_PROJECT } from '@/lib/bookkeeping/dimension-resolver'
import type { CompanySettings, Invoice } from '@/types'

export interface InvoicePdfProject {
  code: string
  name: string | null
}

/** The invoice's project code, or null when it has none. */
export function invoiceProjectCode(invoice: Pick<Invoice, 'default_dimensions'>): string | null {
  const code = invoice.default_dimensions?.[DIM_PROJECT]
  return typeof code === 'string' && code.trim() ? code.trim() : null
}

/** The row's text after its label: "P-100 Villa Ekbacken", or the code alone. */
export function invoicePdfProjectText(project: InvoicePdfProject): string {
  const name = project.name?.trim()
  return name && name !== project.code ? `${project.code} ${name}` : project.code
}

/**
 * The project the PDF prints, or null: the setting is off, the invoice has
 * no project, or the register could not be read (the PDF then prints the
 * code alone rather than failing the render).
 */
export async function resolveInvoicePdfProject(
  supabase: SupabaseClient,
  invoice: Pick<Invoice, 'company_id' | 'default_dimensions'>,
  company: Pick<CompanySettings, 'invoice_show_project'>,
): Promise<InvoicePdfProject | null> {
  if (company.invoice_show_project !== true) return null
  const code = invoiceProjectCode(invoice)
  if (!code || !invoice.company_id) return null

  const { data: dimension, error: dimensionError } = await supabase
    .from('dimensions')
    .select('id')
    .eq('company_id', invoice.company_id)
    .eq('sie_dim_no', Number(DIM_PROJECT))
    .maybeSingle()
  if (dimensionError || !dimension) return { code, name: null }

  const { data: value, error: valueError } = await supabase
    .from('dimension_values')
    .select('name')
    .eq('company_id', invoice.company_id)
    .eq('dimension_id', (dimension as { id: string }).id)
    .eq('code', code)
    .maybeSingle()
  if (valueError || !value) return { code, name: null }
  return { code, name: (value as { name: string | null }).name ?? null }
}
