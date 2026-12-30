/**
 * A supplier invoice line on a balance sheet account a purchase is rarely
 * booked on (isBasUnusualPurchaseAccount: receivables, cash and bank, equity
 * and liabilities). Not refused: every account a company has but the payable
 * (payable-row-account.ts) is open to a line. A warning, so the person or the agent looks again before the invoice
 * goes in.
 */
import { isBasUnusualPurchaseAccount } from '@/lib/bookkeeping/result-account-ranges'
import type { SupplierInvoiceWarning } from './create'

function listed(accounts: string[], and: string): string {
  return accounts.length === 1 ? accounts[0]! : `${accounts.slice(0, -1).join(', ')} ${and} ${accounts[accounts.length - 1]}`
}

/**
 * The warning for an invoice's lines, or null when every line is on an
 * account a purchase lands on. Names each such account once, in order.
 */
export function balanceAccountLineWarning(
  lines: ReadonlyArray<{ account_number?: string | null }>,
): SupplierInvoiceWarning | null {
  const accounts = [
    ...new Set(
      lines
        .map((line) => (typeof line.account_number === 'string' ? line.account_number.trim() : ''))
        .filter((account) => account !== '' && isBasUnusualPurchaseAccount(account)),
    ),
  ].sort()
  if (accounts.length === 0) return null
  const many = accounts.length > 1
  return {
    code: 'SI_LINE_ON_BALANCE_ACCOUNT',
    message_sv:
      `Fakturan har rader på konto ${listed(accounts, 'och')}, ${many ? 'balanskonton' : 'ett balanskonto'} som en ` +
      'leverantörsfaktura sällan bokförs på (fordringar, kortfristiga placeringar, kassa och bank, eget kapital och ' +
      'skulder). Ett inköp bokförs ' +
      'normalt som en kostnad eller som en tillgång som köps in (anläggningstillgång, lager eller förutbetald kostnad). ' +
      'Kontrollera att kontot är rätt.',
    message_en:
      `The invoice has lines on account ${listed(accounts, 'and')}, ${many ? 'balance sheet accounts' : 'a balance sheet account'} ` +
      'a supplier invoice is rarely booked on (receivables, short-term investments, cash and bank, equity and ' +
      'liabilities). A purchase is ' +
      'normally booked as a cost or as an asset bought (fixed asset, inventory or prepaid cost). Check that the ' +
      'account is right.',
  }
}
