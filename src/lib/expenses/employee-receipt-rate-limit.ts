/**
 * How often one employee login sends a receipt for an expense report
 * (./employee-expense-reports.ts): its own counter, by the login.
 *
 * The company's upload limit (lib/rate-limits/inbox.ts) is one counter for
 * the whole company, shared by the members' uploads and the mail intake, and
 * an employee is no member: what an employee sends never counts there, so
 * no employee can use up the company's own intake.
 *
 * Counted by checkRateLimit (lib/auth/rate-limit-http.ts), which lets every
 * request through where no limiter store is configured. The bounds that
 * hold everywhere are the database's own: the reports a login has open, and
 * the reports it makes in 24 hours (./employee-expense-reports.ts).
 */
import { checkRateLimit } from '@/lib/auth/rate-limit-http'

export interface EmployeeReceiptLimitResult {
  ok: boolean
  retryAfterSec?: number
  scope?: 'minute' | 'day'
}

/** More than a person sends by hand; a script is stopped. */
export const EMPLOYEE_RECEIPT_MINUTE_MAX = 10
/** A month's receipts in one sitting stay under this; a slow drip is stopped. */
export const EMPLOYEE_RECEIPT_DAY_MAX = 60

const WINDOWS = [
  { scope: 'minute', maxRequests: EMPLOYEE_RECEIPT_MINUTE_MAX, windowMs: 60_000 },
  { scope: 'day', maxRequests: EMPLOYEE_RECEIPT_DAY_MAX, windowMs: 24 * 60 * 60_000 },
] as const

/** Count one receipt sent by this login, and say whether it is within both windows. */
export async function checkEmployeeReceiptRateLimit(loginId: string): Promise<EmployeeReceiptLimitResult> {
  for (const { scope, maxRequests, windowMs } of WINDOWS) {
    const limit = await checkRateLimit({
      prefix: `employee_expenses:receipt:${scope}`,
      identifier: loginId,
      maxRequests,
      windowMs,
    })
    if (!limit.ok) {
      const retryAfter = Number(limit.response?.headers.get('Retry-After'))
      return { ok: false, scope, retryAfterSec: retryAfter > 0 ? retryAfter : 60 }
    }
  }
  return { ok: true }
}
