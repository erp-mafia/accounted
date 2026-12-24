import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { getEmailService, type EmailService } from '@/lib/email/service'
import { readSandboxFlag } from '@/lib/sandbox/guard'

/** Read as an installation without a mail service: nothing is sent, and no later try will be. */
const NONE: EmailService = {
  isConfigured: () => false,
  sendEmail: async () => ({ success: false, error: 'a sandbox company sends no mail', outcomeUnknown: false }),
}

/** This send fails; a later one may go through. */
const REFUSING: EmailService = {
  isConfigured: () => true,
  sendEmail: async () => ({ success: false, error: 'the sandbox flag could not be read', outcomeUnknown: false }),
}

/**
 * The mail service for a mail that concerns one company. A sandbox company
 * (the public demo, a byrå's test client) has none, so a sender answers what
 * it answers on an installation without one: an invitation, say, is made and
 * its link handed back unsent. A flag that cannot be read fails this send the
 * way a provider that says no does: a sender with a queue tries again, any
 * other reports the mail as not sent.
 */
export async function getCompanyEmailService(companyId: string): Promise<EmailService> {
  const service = await getEmailService()
  if (!service.isConfigured()) return service
  const sandbox = await readSandboxFlag(createServiceClientNoCookies(), companyId)
  if (sandbox === null) return REFUSING
  return sandbox ? NONE : service
}
