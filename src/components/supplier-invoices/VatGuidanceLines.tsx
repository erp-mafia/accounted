'use client'

import { useTranslations } from 'next-intl'
import { formatCurrency } from '@/lib/utils'

/**
 * The red moms line when the invoice states moms and its rows carry none
 * (invoiceTotalsCrosscheck `rowsCarryNoVat`): the whole moms is the
 * difference, so the line says where it belongs. The net and the moms sats
 * go on the cost row, and a part that is not deductible (half on leasing or
 * hiring a personbil, ML 2023:200 13 kap. 22 §) through Begränsat momsavdrag
 * on that row, which books it as cost on the row's account.
 */
export function RowsCarryNoVatLine({ vat, currency }: { vat: number; currency?: string | null }) {
  const t = useTranslations('supplier_invoice_editor')
  return (
    <p className="text-destructive">
      {t('crosscheck_vat_rows_none', { vat: formatCurrency(vat, currency) })}
    </p>
  )
}

/**
 * Under a row on the ingående moms account at 0 % (isInputVatAccountRow).
 * The row is deducted as typed, so beside a cost row that has its moms sats
 * it deducts the moms twice: the caption says to remove it. It informs and
 * never blocks.
 */
export function InputVatRowHint() {
  const t = useTranslations('supplier_invoice_editor')
  return <p className="text-xs text-muted-foreground">{t('row_input_vat_hint')}</p>
}

/**
 * Under a personbil leasing or hire row that deducts all its moms
 * (personbilRowDeductsAllVat): as a rule only half is deductible (ML
 * 2023:200 13 kap. 22 §), and the row's %-button books the rest as cost. It
 * informs and never blocks.
 */
export function PersonbilFullVatRowHint() {
  const t = useTranslations('supplier_invoice_editor')
  // The row table is wider than a phone and scrolls sideways: the caption
  // wraps inside the visible part so its last words (the %-button) are read.
  return <p className="max-w-[20rem] text-xs text-muted-foreground sm:max-w-none">{t('row_personbil_full_vat_hint')}</p>
}
