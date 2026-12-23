'use client'

import { useTranslations } from 'next-intl'
import { AccountNumber } from '@/components/ui/account-number'
import {
  buildCorrectionRows,
  formatSignedAmount,
  type AccountRow,
  type CorrectionLineInput,
} from '@/components/bookkeeping/correction-preview-rows'
import type { JournalEntryLine } from '@/types'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { cn } from '@/lib/utils'

interface Props {
  originalLines: JournalEntryLine[]
  correctedLines: CorrectionLineInput[]
}

function signClass(n: number): string {
  if (n > 0) return 'text-success'
  if (n < 0) return 'text-destructive'
  return 'text-muted-foreground'
}

export default function CorrectionPreview({ originalLines, correctedLines }: Props) {
  const t = useTranslations('journal_detail')
  const rows = buildCorrectionRows(originalLines, correctedLines)
  const hasAnyCorrection = correctedLines.some((l) => {
    if (l.account_number.length !== 4) return false
    const d = typeof l.debit_amount === 'string' ? parseFloat(l.debit_amount) : l.debit_amount
    const c = typeof l.credit_amount === 'string' ? parseFloat(l.credit_amount) : l.credit_amount
    return (Number.isFinite(d) && d > 0) || (Number.isFinite(c) && c > 0)
  })

  // An account that was on the original but the user dropped from the rättelse:
  // the storno still drains it to zero (delta = −original). Flag it so the cell
  // reads "tas bort" instead of a bare "-", which would imply "unchanged".
  const isRemoved = (row: AccountRow) =>
    hasAnyCorrection && !row.correctionPresent && Math.abs(row.original) >= 0.005

  // The per-account deltas sum to the corrected lines' debit − credit. A non-zero
  // sum means the proposed rättelse is not yet balanced: surface that here so the
  // förändring column is read as a work-in-progress, not a miscalculation.
  const netDelta = rows.reduce((sum, r) => sum + r.delta, 0)
  const unbalanced = hasAnyCorrection && Math.abs(netDelta) >= 0.005

  if (rows.length === 0) return null

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium">{t('correction_preview_effect_heading')}</p>
        <p className="text-xs text-muted-foreground">{t('correction_preview_effect_unit')}</p>
      </div>

      <div className="hidden sm:block overflow-hidden">
        <table className="w-full text-sm">
          <thead>
            <tr>
              <th className={cn(VTH_CLASS, 'w-56')}>{t('correction_preview_col_account')}</th>
              <th className={cn(VTH_CLASS, 'text-right')}>{t('correction_preview_col_original')}</th>
              <th className={cn(VTH_CLASS, 'text-right')}>{t('correction_preview_col_storno')}</th>
              <th className={cn(VTH_CLASS, 'text-right')}>{t('correction_preview_col_correction')}</th>
              <th className={cn(VTH_CLASS, 'pr-0 text-right border-l-hairline')}>{t('correction_preview_col_change')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.account_number} className="border-t-hairline">
                <td className={VTD_CLASS}>
                  <AccountNumber number={row.account_number} showName size="sm" />
                </td>
                <td className={cn(VTD_CLASS, 'text-right tabular-nums', signClass(row.original))}>
                  {formatSignedAmount(row.original)}
                </td>
                <td className={cn(VTD_CLASS, 'text-right tabular-nums', signClass(row.storno))}>
                  {formatSignedAmount(row.storno)}
                </td>
                <td className={cn(VTD_CLASS, 'text-right tabular-nums', isRemoved(row) ? 'text-muted-foreground' : signClass(row.correction))}>
                  {!hasAnyCorrection ? '-' : isRemoved(row) ? t('correction_preview_removed') : formatSignedAmount(row.correction)}
                </td>
                <td
                  className={cn(VTD_CLASS, 'pr-0 text-right tabular-nums border-l-hairline font-medium', signClass(row.delta))}
                >
                  {hasAnyCorrection ? formatSignedAmount(row.delta) : '-'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="sm:hidden space-y-2">
        {rows.map((row) => (
          <div key={row.account_number} className="rounded-lg p-3 space-y-1.5 bg-control shadow-raised">
            <div className="flex items-center justify-between gap-2">
              <AccountNumber number={row.account_number} showName size="sm" />
              <span className={`text-sm font-medium tabular-nums ${signClass(row.delta)}`}>
                {hasAnyCorrection ? formatSignedAmount(row.delta) : '-'}
              </span>
            </div>
            <dl className="grid grid-cols-3 gap-2 text-xs">
              <div>
                <dt className="text-muted-foreground">{t('correction_preview_col_original')}</dt>
                <dd className={`tabular-nums ${signClass(row.original)}`}>{formatSignedAmount(row.original)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('correction_preview_col_storno')}</dt>
                <dd className={`tabular-nums ${signClass(row.storno)}`}>{formatSignedAmount(row.storno)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('correction_preview_col_correction')}</dt>
                <dd className={`tabular-nums ${isRemoved(row) ? 'text-muted-foreground' : signClass(row.correction)}`}>
                  {!hasAnyCorrection ? '-' : isRemoved(row) ? t('correction_preview_removed') : formatSignedAmount(row.correction)}
                </dd>
              </div>
            </dl>
          </div>
        ))}
      </div>

      <p className="text-xs text-muted-foreground">{t('correction_preview_change_hint')}</p>
      {unbalanced && <p className="text-xs text-destructive">{t('correction_preview_unbalanced')}</p>}
    </div>
  )
}
