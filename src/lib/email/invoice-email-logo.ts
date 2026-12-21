/**
 * The company logo under the invoice email's sign-off
 * (company_settings.invoice_email_show_logo), resolved once per send so the
 * synchronous templates (./invoice-templates.ts, InvoiceEmailData.logo) can
 * draw it at its own size.
 *
 * The rules are the signing mails' (lib/signing/logo.ts): the stored URL is
 * tenant input, read only through the shared logo resolver for its size, and
 * the mail links the stored https URL only when it is a format every mail
 * client shows (PNG, JPEG, GIF). The logo is a nicety: whatever fails or
 * takes longer than its budget gives no logo and never stops the send.
 */
import type { CompanySettings } from '@/types'
import { createLogger } from '@/lib/logger'
import { mailLogo, mailSafeLogoUrl, resolveSigningLogo, type MailLogo } from '@/lib/signing/logo'
import { withTimeout } from '@/lib/utils'

const log = createLogger('invoice.email.logo')

// Under a signature: a wordmark up to 160 px wide, a square mark 48 px tall.
const SIGNOFF_LOGO_BOX = { width: 160, height: 48 }

// The whole read, DNS lookup included (the fetch's own 5 s timeout starts
// after it), may hold a send this long before it goes out without the logo.
const LOGO_BUDGET_MS = 6_000

export async function resolveInvoiceEmailLogo(
  company: Pick<CompanySettings, 'logo_url' | 'invoice_email_show_logo'>,
): Promise<MailLogo | null> {
  if (company.invoice_email_show_logo !== true || !mailSafeLogoUrl(company.logo_url)) return null
  try {
    const logo = await withTimeout(resolveSigningLogo(company.logo_url), LOGO_BUDGET_MS)
    return mailLogo(company.logo_url, logo, SIGNOFF_LOGO_BOX)
  } catch (error) {
    log.warn('invoice email logo could not be read; sending without it', { error })
    return null
  }
}
