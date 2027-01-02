/**
 * Länsförsäkringar Bank as the debtor of a pain.001 file, defined once for the
 * supplier, tax-account and salary files and for the bank API's message limit.
 *
 * Source: "Länsförsäkringar Bank Message Implementation Guidelines for ISO
 * 20022; PAIN001.001.03 and PAIN002.001.03", version 1.1 (2025-11-12), public
 * on lansforsakringar.se. What it asks that the common form does not give:
 *
 *  - 2.4.6 and 2.4.8: a bank-account payee is read from CdtrAcct alone. The
 *    BBAN "should start with a clearing number" and is written "as the other
 *    bank writes the account number, i.e. no zero fill"; the Creditor Agent
 *    "should not be used when using BBAN as the account type for the creditor"
 *    (creditor-account.ts). The guide's "11, 13, or 15 digits" does not hold
 *    for every account it describes (a Nordea personkonto is 14), so no length
 *    is enforced.
 *  - 2.3.6: "For salary and pension payment, the execution date must be the
 *    banking day before the date the salary is to be payed to the recipient",
 *    and it "can't be a date in the past" (lib/salary/payment/pain001-generator.ts).
 *  - 2.3.9: the debtor agent is "our BIC code ELLFSESS, which is the only code
 *    allowed in this place", so a BIC saved with its branch is written without.
 *
 * What the common form already has as the guide asks: a bankgiro payee as SESBA
 * 9900 with BGNR and a plusgiro payee as 9960 with BBAN, an OCR to either as
 * SCOR with a remitted amount equal to the instructed one, the debtor account
 * as IBAN or a company bankgiro connected to an account in the bank, and no
 * service level (only NPCA is taken, 2.3.5).
 *
 * Not followed yet: an OCR to a bank account is written as SCOR too, and the
 * bank passes an OCR on only to a bankgiro or plusgiro (2.4.14.2).
 */

export const LANSFORSAKRINGAR_BIC = 'ELLFSESS'

/**
 * Whether a BIC names Länsförsäkringar Bank, read as its bank part: whitespace
 * removed, upper case, first 8 characters, so 'ellfsess' and 'ELLFSESSXXX' match.
 */
export function isLansforsakringarBic(bic: string | null | undefined): boolean {
  return (bic ?? '').replace(/\s/g, '').toUpperCase().slice(0, 8) === LANSFORSAKRINGAR_BIC
}
