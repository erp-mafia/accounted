import type { SendEmailResult } from '@/lib/email/service'

/**
 * What came of one email handed to the provider:
 *
 *  - `sent`: the provider took it.
 *  - `refused`: the provider refused it. Nothing went out, so it may be sent
 *    again, and "could not be sent" is true.
 *  - `unknown`: no clear answer (a timeout, a lost reply), a relay that took
 *    it for only some of the recipients, or a service that cannot tell. The
 *    mail may have arrived, so nothing sends it again by itself and a person
 *    is asked to check with the recipient first.
 *
 * The one reading of `outcomeUnknown`: an absent flag is unknown.
 */
export type SendOutcome = 'sent' | 'refused' | 'unknown'

export function sendOutcome(result: Pick<SendEmailResult, 'success' | 'outcomeUnknown'>): SendOutcome {
  if (result.success) return 'sent'
  return result.outcomeUnknown === false ? 'refused' : 'unknown'
}
