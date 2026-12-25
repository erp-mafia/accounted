/**
 * Is Meta refusing every reply because of our own WhatsApp account?
 *
 * Most refusals are about one recipient: the 24 hour window closed (131047),
 * the number is not on WhatsApp (131026), too many messages to one person
 * (131056). A few are about the account that sends: no working payment
 * method, an expired token, a missing permission, a lock. Then nobody gets a
 * reply until a person puts the account right, while receipts still come in
 * as usual. Seen in production 2026-11-29 to 11-30 and 2026-12-20 to 12-23
 * (131042, the payment method): 112 replies to 45 people, noticed by no job.
 *
 * Codes and their causes: Meta's Cloud API error code page, read 2026-12-25.
 */

const OWN_ACCOUNT_CODES: ReadonlySet<number> = new Set([
  0, // access token expired or invalidated
  3, // the app lacks a capability or permission
  10, // permission not granted or removed
  190, // access token expired
  368, // account restricted or disabled
  131005, // permission not granted or removed
  131031, // account locked
  131042, // payment method
  131045, // phone number registration
  131048, // the sending number is restricted
  131057, // account in maintenance mode
  133010, // phone number not registered
])

/** Meta's code in a stored error_message: "131042: title" from a status, or the Graph error a send was answered with. */
function metaCode(errorMessage: string): number | null {
  const found = /^(\d+)(?::|$)/.exec(errorMessage) ?? /"code":\s*(\d+)/.exec(errorMessage) ?? /\(#(\d+)\)/.exec(errorMessage)
  return found ? Number(found[1]) : null
}

function isOwnAccountCode(code: number): boolean {
  return OWN_ACCOUNT_CODES.has(code) || (code >= 200 && code <= 299)
}

export interface SettledReply {
  delivery_status: string | null
  error_message: string | null
}

/**
 * Meta's code when the newest reply that says anything about our account was
 * refused because of it, else null. `newestFirst` holds replies whose outcome
 * is known. One that arrived proves the account works, so a repaired account
 * clears itself with the next reply; a refusal about the recipient says
 * nothing either way and is passed over.
 */
export function ownAccountRefusal(newestFirst: readonly SettledReply[]): number | null {
  for (const reply of newestFirst) {
    if (reply.delivery_status !== 'failed') return null
    const code = metaCode(reply.error_message ?? '')
    if (code !== null && isOwnAccountCode(code)) return code
  }
  return null
}
