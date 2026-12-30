'use client'

import { useTranslations } from 'next-intl'

/**
 * Under a row on a balance sheet account a supplier invoice is rarely booked
 * on (balanceAccountLineWarning). It informs and never blocks: a private part
 * of the invoice, or a loan, does belong there.
 */
export function BalanceAccountRowHint({ account }: { account: string }) {
  const t = useTranslations('supplier_invoice_editor')
  // Wraps inside the part of the table a phone shows, as PersonbilFullVatRowHint does.
  return <p className="max-w-[20rem] text-xs text-muted-foreground sm:max-w-none">{t('row_balance_account_hint', { account })}</p>
}
