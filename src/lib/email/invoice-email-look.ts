import type { SupabaseClient } from '@supabase/supabase-js'
import type { CompanySettings } from '@/types'
import { companyForInvoice } from '@/lib/invoices/invoice-designs'
import { createLogger } from '@/lib/logger'
import { resolveInvoiceEmailLogo } from './invoice-email-logo'

const log = createLogger('invoice.email.look')

type Company = Partial<CompanySettings> & Parameters<typeof resolveInvoiceEmailLogo>[0]

/** The invoice a mail is about, and where its design is read. */
interface MailedInvoice {
  supabase: Pick<SupabaseClient, 'from'>
  companyId: string
  invoice: { id?: string | null; invoice_design_id?: string | null }
}

/**
 * The company settings a mail about an invoice is drawn from: the invoice's
 * own design laid over them, as on its PDF, so the heading and the pay button
 * carry the same colour as the page. Never throws: by the time a mail is
 * written the invoice can be issued and booked, so a design that cannot be
 * read gives the standard colour and no logo rather than no mail.
 */
export async function invoiceMailCompany<T extends Partial<CompanySettings>>(
  company: T,
  { supabase, companyId, invoice }: MailedInvoice,
): Promise<T> {
  try {
    return await companyForInvoice(supabase as SupabaseClient, companyId, company, invoice)
  } catch (error) {
    log.warn('the design of a mailed invoice could not be read; sending in the standard colour, without a logo', { error })
    return { ...company, logo_url: null }
  }
}

/** What the invoice mail templates draw with: the settings in the invoice's design, and its logo. */
export async function resolveInvoiceEmailLook<T extends Company>(company: T, mailed: MailedInvoice) {
  const look = await invoiceMailCompany(company, mailed)
  return { company: look, logo: await resolveInvoiceEmailLogo(look) }
}
