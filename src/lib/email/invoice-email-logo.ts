/**
 * The company logo under the invoice email's sign-off
 * (company_settings.invoice_email_show_logo), resolved once per send so the
 * synchronous templates (./invoice-templates.ts, InvoiceEmailData.logo) can
 * draw it at its own size.
 *
 * The rules are the signing mails' (lib/signing/logo.ts): the stored URL is
 * tenant input, read only through the shared logo resolver for its size, and
 * the mail links the stored https URL only when it is a format every mail
 * client shows (PNG, JPEG, GIF). The logo is a nicety: whatever fails gives
 * no logo and never stops the send.
 */
import type { CompanySettings } from '@/types'
import { createLogger } from '@/lib/logger'
import { mailLogo, resolveSigningLogo, type MailLogo } from '@/lib/signing/logo'

const log = createLogger('invoice.email.logo')

// Under a signature: a wordmark up to 160 px wide, a square mark 48 px tall.
const SIGNOFF_LOGO_BOX = { width: 160, height: 48 }

export async function resolveInvoiceEmailLogo(
  company: Pick<CompanySettings, 'logo_url' | 'invoice_email_show_logo'>,
): Promise<MailLogo | null> {
  if (company.invoice_email_show_logo !== true || !company.logo_url) return null
  try {
    return mailLogo(company.logo_url, await resolveSigningLogo(company.logo_url), SIGNOFF_LOGO_BOX)
  } catch (error) {
    log.warn('invoice email logo could not be read; sending without it', { error })
    return null
  }
}
