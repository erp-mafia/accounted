/**
 * The MCP tool inputs that change where money goes: the account a supplier
 * or an employee is paid to, the account a payment is paid from, and the
 * account or pay link an invoice tells the customer to pay to. A partner
 * building on the tools reads them from the tool definition, not from prose:
 *
 *   "_meta": { "accounted/money_destination": ["bankgiro", "iban", ...] }
 *
 * on each such tool in tools/list, and in gnubok_search_tools with
 * detail "full", which also reaches the tools tools/list leaves out. Each
 * entry is the name of an input property, or a dotted path to a nested one;
 * a marked object covers every field inside it. A field added to this list
 * changes the tool's definition, so a client that compares definitions
 * between sessions sees it.
 *
 * __tests__/money-destination-marks.test.ts fails when a write tool gains a
 * bank-detail, payee or payout shaped input that is neither marked here nor
 * in its reviewed exemptions.
 */

export const MONEY_DESTINATION_META_KEY = 'accounted/money_destination'

/** Tool name (canonical gnubok_ form) → the inputs that change where money goes. */
export const MONEY_DESTINATION_FIELDS: Readonly<Record<string, readonly string[]>> = {
  // The supplier card: the payment file pays its bankgiro, plusgiro or account.
  gnubok_create_supplier: ['bankgiro', 'plusgiro', 'bank_account', 'iban', 'bic', 'bank_name'],
  gnubok_update_supplier: ['bankgiro', 'plusgiro', 'bank_account', 'clearing_number', 'account_number', 'iban', 'bic', 'bank_name'],
  // Approves the account an invoice states over the card's, and by default
  // makes it the card's.
  gnubok_confirm_supplier_payee: ['supplier_invoice_id', 'update_supplier_card'],
  // Approves payments to an account nobody confirmed: the person who approves
  // confirms each order's account, which is then paid and known.
  gnubok_request_payment_approval: ['payment_order_ids'],
  // An invoice's own reading: the account it states becomes the invoice's
  // payee and fills a supplier card that has none when the invoice is registered.
  gnubok_set_inbox_extracted_data: ['extracted_data'],
  // The account the net salary is paid to.
  gnubok_create_employee: ['clearing_number', 'bank_account_number'],
  gnubok_update_employee: ['clearing_number', 'bank_account_number'],
  // The company's own payment details, printed on its invoices.
  gnubok_update_company_settings: ['bank_name', 'clearing_number', 'account_number', 'bankgiro', 'plusgiro', 'swish', 'iban', 'bic', 'invoice_payment_accounts'],
  // A pay link printed on the invoice and in its email.
  gnubok_create_invoice: ['payment_link_url'],
  // The company's bank accounts: their details, and which one invoices print.
  gnubok_create_cash_account: ['payee', 'invoice_payee'],
  gnubok_update_cash_account: ['bank_name', 'clearing_number', 'account_number', 'bankgiro', 'plusgiro', 'swish', 'iban', 'bic', 'bank_code', 'foreign_account_number', 'invoice_payee'],
  // The primary account, which a supplier payment file pays from.
  gnubok_set_primary_cash_account: ['cash_account_id'],
  gnubok_set_invoice_payee_default: ['cash_account_id'],
  // The account a payment file pays from, and paying the account an invoice
  // states instead of the supplier card's.
  gnubok_prepare_payments: ['cash_account_id', 'use_stated_payee_for'],
  gnubok_prepare_salary_payments: ['cash_account_id'],
}

/** The tool's `_meta` mark, or undefined for a tool with no such input. */
export function moneyDestinationMeta(toolName: string): Record<string, readonly string[]> | undefined {
  const fields = MONEY_DESTINATION_FIELDS[toolName]
  return fields ? { [MONEY_DESTINATION_META_KEY]: fields } : undefined
}
