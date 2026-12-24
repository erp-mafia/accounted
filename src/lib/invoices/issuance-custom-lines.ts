import { MarkInvoiceSentSchema } from '@/lib/api/schemas'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { bookingRowsMadeFrom } from '@/lib/invoices/invoice-as-read'

/**
 * Shared parse + validation for user-edited issuance lines accepted by
 * POST /api/invoices/[id]/mark-sent and POST /api/invoices/[id]/send.
 * One implementation so the two routes cannot drift (compliance V2.2).
 */

export interface CustomIssuanceLine {
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description?: string
  dimensions?: Record<string, string>
}

export type CustomIssuanceLinesResult =
  | { ok: true; lines: CustomIssuanceLine[] | undefined }
  | { ok: false; error: 'invalid_body'; details: unknown }
  /** Made for the invoice as it was before a change. */
  | { ok: false; error: 'invoice_changed' }
  | {
      ok: false
      error: 'unbalanced'
      details: { totalDebit: number; totalCredit: number }
    }
  | {
      ok: false
      error: 'invalid_lines'
      details: { reason: 'both_sides'; index: number } | { reason: 'accrual_interim_account'; account: string }
    }

/**
 * Parse an already-JSON-decoded request body and validate any custom lines.
 *
 * Rules beyond the Zod schema:
 * - Rows that say what they were made from (made_from) are taken only while
 *   `invoice`, as the route read it, is still that.
 * - A row may not carry both a debit and a credit amount (the UI enforces
 *   exclusion; API callers get a clean 400 instead of a nonstandard entry).
 * - 29xx interim accounts (förutbetalda intäkter) are rejected: custom lines
 *   skip accrual schedule creation, so a 29xx balance booked here would never
 *   be dissolved and would sit invisible to the periodisering monitoring.
 * - Per-line öre-rounded totals must balance and be positive: the engine
 *   rounds each line before insert, so raw sums that balance can still book
 *   unbalanced otherwise.
 *
 * Account existence is NOT checked here: the engine resolves every account
 * against the company's chart of accounts and throws AccountsNotInChartError.
 */
export function parseCustomIssuanceLines(
  rawBody: unknown,
  invoice: Parameters<typeof bookingRowsMadeFrom>[0],
): CustomIssuanceLinesResult {
  if (rawBody == null) return { ok: true, lines: undefined }

  const parsed = MarkInvoiceSentSchema.safeParse(rawBody)
  if (!parsed.success) {
    return { ok: false, error: 'invalid_body', details: parsed.error.flatten() }
  }

  const { lines, made_from: madeFrom } = parsed.data
  if (!lines) return { ok: true, lines: undefined }
  if (madeFrom !== undefined && madeFrom !== bookingRowsMadeFrom(invoice)) {
    return { ok: false, error: 'invoice_changed' }
  }

  for (const [index, line] of lines.entries()) {
    if (line.debit_amount > 0 && line.credit_amount > 0) {
      return {
        ok: false,
        error: 'invalid_lines',
        details: { reason: 'both_sides', index },
      }
    }
    if (/^29\d{2}$/.test(line.account_number)) {
      return {
        ok: false,
        error: 'invalid_lines',
        details: { reason: 'accrual_interim_account', account: line.account_number },
      }
    }
  }

  const { balanced, totalDebit, totalCredit } = lineBalance(lines)
  if (!balanced) {
    return { ok: false, error: 'unbalanced', details: { totalDebit, totalCredit } }
  }

  return { ok: true, lines }
}
