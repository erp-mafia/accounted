import { createLogger } from '@/lib/logger'
import { revealStoredCustomerPersonalNumber } from '@/lib/customers/protect-personal-number'
import {
  decryptPersonnummer,
  expandPersonnummerTo12,
  maskPersonnummer,
  validatePersonnummer,
} from '@/lib/salary/personnummer'

const log = createLogger('invoices/deduction-personnummer')

/**
 * The display form of an invoice's ROT/RUT personnummer: `YYYYMMDD-XXXX`,
 * birth date visible and the last four digits hidden. Same convention as the
 * payroll roster (maskPersonnummer), so every surface that shows a
 * personnummer in the app reads the same way.
 *
 * Invoices store the personnummer only as AES-256-GCM ciphertext
 * (`deduction_personnummer_encrypted`) plus `deduction_personnummer_last4`.
 * The mask is computed on read, server-side, and never stored: a stored
 * mask next to the stored last4 would hand any reader the full number by
 * concatenation. That is also why the browser never gets both.
 *
 * Never throws. Nothing stored (or an invoice without a claim) returns null,
 * and so does a ciphertext that cannot be decrypted (wrong key on a restored
 * or self-hosted database, corrupted row): the invoice must still render and
 * the PDF must still ship. Logs the failure without the value.
 */
export function maskedDeductionPersonnummer(
  invoice: { deduction_personnummer_encrypted?: string | null } | null | undefined,
): string | null {
  const encrypted = invoice?.deduction_personnummer_encrypted
  if (!encrypted) return null
  try {
    return maskPersonnummer(decryptPersonnummer(encrypted))
  } catch (err) {
    log.error('deduction personnummer decrypt failed; rendering without it', {
      reason: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/**
 * The personnummer on the customer card (kundkortet), 12 digits, for an
 * invoice where none was typed and none is stored. It lives on
 * customers.personal_number as ciphertext (or a legacy plaintext row) in 10-
 * or 12-digit form; the Skatteverket claim needs 12 digits, so it is expanded
 * and Luhn-validated before it counts. Anything unreadable, inexpandable or
 * invalid is absent: the validator then asks the user to type one, which
 * beats surfacing an "invalid personnummer" error for a value they never
 * entered.
 *
 * Individual-only: ROT/RUT is a privatperson deduction (HUSFL), and
 * customers.personal_number is individual-only in the Zod schemas but not in
 * the DB, so a stray value on a business row (legacy import, direct write)
 * must never be claimed on implicitly. A typed personnummer is unaffected:
 * the user is stating it explicitly.
 */
export function customerCardPersonnummer(customer: {
  customer_type?: string | null
  personal_number?: string | null
}): string | null {
  if (customer.customer_type !== 'individual') return null
  try {
    const revealed = revealStoredCustomerPersonalNumber(customer.personal_number)
    const expanded = revealed ? expandPersonnummerTo12(revealed) : null
    return expanded && validatePersonnummer(expanded).valid ? expanded : null
  } catch {
    // Undecryptable customer value: same as absent.
    return null
  }
}
