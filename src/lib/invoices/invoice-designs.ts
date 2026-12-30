import type { SupabaseClient } from '@supabase/supabase-js'
import type { z } from 'zod'
import type {
  CreateInvoiceDesignSchema,
  ListInvoiceDesignsQuerySchema,
  UpdateInvoiceDesignSchema,
} from '@/lib/api/schemas'
import { isUuid } from '@/lib/invariants/uuid'
import { requireCompanyAdmin } from '@/lib/operations/access'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { CompanySettings, InvoiceDesign } from '@/types'

/**
 * Invoice designs: the looks a company can give its invoices and quotes
 * besides the standard one in company_settings (invoice_designs, migration
 * 20261229160510).
 *
 * A document names its design in invoice_design_id; null is the standard
 * look. companyWithInvoiceDesign lays a design over the settings, so
 * everything that draws from the settings (the PDF, the logo in the email)
 * draws the design without knowing of it. The company's name, numbers,
 * address and payment details are never part of a design.
 */

export const INVOICE_DESIGN_COLUMNS =
  'id, company_id, name, logo_url, show_logo, logo_size, primary_color, accent_color, font_family, layout, header_text, footer_text, archived_at, created_at, updated_at'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

const ADMIN_ONLY = 'Bara ägare och administratörer kan ändra företagets fakturadesigner.'
const NOT_FOUND: Failure = { ok: false, code: 'INVOICE_DESIGN_NOT_FOUND' }

/** The settings with the design's look in place of the company's. */
export function companyWithInvoiceDesign<T extends Partial<CompanySettings>>(
  company: T,
  design: InvoiceDesign | null,
): T {
  if (!design) return company
  return {
    ...company,
    logo_url: design.show_logo ? (design.logo_url ?? company.logo_url ?? null) : null,
    invoice_show_logo: design.show_logo,
    invoice_logo_size: design.logo_size,
    invoice_primary_color: design.primary_color,
    invoice_accent_color: design.accent_color,
    invoice_font_family: design.font_family,
    invoice_layout: design.layout,
    invoice_header_text: design.header_text,
    invoice_footer_text: design.footer_text,
  }
}

/** One design of the company, archived ones included; null when it has none such. Throws on a failed read. */
export async function fetchInvoiceDesign(
  supabase: SupabaseClient,
  companyId: string,
  designId: string,
): Promise<InvoiceDesign | null> {
  const { data, error } = await supabase
    .from('invoice_designs')
    .select(INVOICE_DESIGN_COLUMNS)
    .eq('id', designId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw error
  return (data as InvoiceDesign | null) ?? null
}

/**
 * The settings a document is drawn from: its design laid over the company's.
 * A caller whose column list leaves invoice_design_id out gets it read here,
 * so no path can print the standard look by not having asked. Throws on a
 * failed read: a document must not go out in the other business's look.
 */
export async function companyForInvoice<T extends Partial<CompanySettings>>(
  supabase: SupabaseClient,
  companyId: string,
  company: T,
  invoice: { id?: string | null; invoice_design_id?: string | null },
): Promise<T> {
  let designId = invoice.invoice_design_id
  if (designId === undefined && isUuid(invoice.id)) {
    const { data, error } = await supabase
      .from('invoices')
      .select('invoice_design_id')
      .eq('id', invoice.id)
      .eq('company_id', companyId)
      .maybeSingle()
    if (error) throw error
    designId = (data as { invoice_design_id: string | null } | null)?.invoice_design_id
  }
  if (!designId) return company
  const design = await fetchInvoiceDesign(supabase, companyId, designId)
  if (!design) throw new Error('The invoice names a design the company does not have')
  return companyWithInvoiceDesign(company, design)
}

/**
 * A design by its name, as an approval states it: null is the standard look,
 * undefined a design the company does not have.
 */
export async function invoiceDesignName(
  supabase: SupabaseClient,
  companyId: string,
  designId: string | null | undefined,
): Promise<string | null | undefined> {
  if (!designId) return null
  return isUuid(designId) ? (await fetchInvoiceDesign(supabase, companyId, designId))?.name : undefined
}

/** Whether a document may be given this design: null (standard) always, else one of the company's. */
export async function isCompanyInvoiceDesign(
  supabase: SupabaseClient,
  companyId: string,
  designId: string | null | undefined,
): Promise<boolean> {
  return (await invoiceDesignName(supabase, companyId, designId)) !== undefined
}

export async function listInvoiceDesigns(
  ctx: Pick<OperationContext, 'supabase' | 'companyId'>,
  input: z.infer<typeof ListInvoiceDesignsQuerySchema>,
): Promise<OperationOutcome<{ designs: InvoiceDesign[] }>> {
  let query = ctx.supabase.from('invoice_designs').select(INVOICE_DESIGN_COLUMNS).eq('company_id', ctx.companyId)
  if (!input.include_archived) query = query.is('archived_at', null)
  const { data, error } = await query.order('name').order('id')
  if (error) return { ok: false, code: 'INTERNAL_ERROR', error }
  return { ok: true, data: { designs: (data ?? []) as InvoiceDesign[] } }
}

/** A failed write: the taken name in words, anything else as the database said it. */
function writeFailure(error: { code?: string }): Failure {
  return error.code === '23505'
    ? { ok: false, code: 'INVOICE_DESIGN_NAME_TAKEN' }
    : { ok: false, code: 'INTERNAL_ERROR', error }
}

export async function createInvoiceDesign(
  ctx: OperationContext,
  input: z.infer<typeof CreateInvoiceDesignSchema>,
): Promise<OperationOutcome<{ design: InvoiceDesign }>> {
  const refused = await requireCompanyAdmin(ctx, ADMIN_ONLY)
  if (refused) return refused
  const { data, error } = await ctx.supabase
    .from('invoice_designs')
    // A field left out keeps the column's default: undefined is not sent.
    .insert({
      company_id: ctx.companyId,
      name: input.name,
      show_logo: input.show_logo,
      logo_size: input.logo_size,
      primary_color: input.primary_color,
      accent_color: input.accent_color,
      font_family: input.font_family,
      layout: input.layout,
      header_text: input.header_text,
      footer_text: input.footer_text,
    })
    .select(INVOICE_DESIGN_COLUMNS)
    .single()
  if (error) return writeFailure(error)
  return { ok: true, created: true, data: { design: data as InvoiceDesign } }
}

export async function updateInvoiceDesign(
  ctx: OperationContext,
  designId: string,
  { archived, ...changes }: z.infer<typeof UpdateInvoiceDesignSchema> & { logo_url?: string | null },
): Promise<OperationOutcome<{ design: InvoiceDesign }>> {
  const refused = await requireCompanyAdmin(ctx, ADMIN_ONLY)
  if (refused) return refused
  if (!isUuid(designId)) return NOT_FOUND
  const { data, error } = await ctx.supabase
    .from('invoice_designs')
    .update({
      ...changes,
      ...(archived === undefined ? {} : { archived_at: archived ? new Date().toISOString() : null }),
    })
    .eq('id', designId)
    .eq('company_id', ctx.companyId)
    .select(INVOICE_DESIGN_COLUMNS)
    .maybeSingle()
  if (error) return writeFailure(error)
  if (!data) return NOT_FOUND
  return { ok: true, data: { design: data as InvoiceDesign } }
}
