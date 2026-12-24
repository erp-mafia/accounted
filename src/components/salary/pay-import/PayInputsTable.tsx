'use client'

import { useTranslations } from 'next-intl'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS, TOTAL_TD_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { roundOre } from '@/lib/money'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import type { PayInputListRow } from './types'

/**
 * The pay-input register's rows as a ledger table: date, employee, pay type,
 * quantity, price, amount and the sender. The amount is the row's own
 * (an amount sent, or quantity x the price sent); a row priced by its pay
 * type's default price shows no amount until the run is calculated.
 * `list` is the Löneunderlag page's list (44px rows on the bleed), `ledger`
 * the run's fold (36px rows).
 */
export function PayInputsTable({
  rows,
  employeeName,
  showSource = true,
  variant = 'ledger',
}: {
  rows: PayInputListRow[]
  employeeName: (id: string) => string
  showSource?: boolean
  variant?: 'ledger' | 'list'
}) {
  const list = variant === 'list'
  const TH = list ? TH_CLASS : VTH_CLASS
  const TD = list ? TD_CLASS : VTD_CLASS
  const TOTAL = list ? cn(TD_CLASS, 'border-t-total font-medium text-strong tabular-nums') : TOTAL_TD_CLASS
  const t = useTranslations('pay_import')
  const amountOf = (row: PayInputListRow) =>
    row.amount ?? (row.quantity !== null && row.unit_price !== null ? roundOre(row.quantity * row.unit_price) : null)
  const total = rows.reduce((sum, row) => roundOre(sum + (amountOf(row) ?? 0)), 0)
  return (
    <div className={list ? LIST_BLEED_CLASS : undefined}>
    <table className="w-full border-collapse text-sm">
      <thead>
        <tr>
          <th className={TH}>{t('col_date')}</th>
          <th className={TH}>{t('col_employee')}</th>
          <th className={TH}>{t('col_pay_type_short')}</th>
          <th className={cn(TH, 'text-right')}>{t('col_quantity')}</th>
          <th className={cn(TH, 'text-right')}>{t('col_unit_price')}</th>
          <th className={cn(TH, 'text-right')}>{t('col_amount')}</th>
          {showSource && <th className={TH}>{t('col_source')}</th>}
        </tr>
      </thead>
      <tbody className="stagger-enter">
        {rows.map((row) => {
          const amount = amountOf(row)
          return (
            <tr key={row.salary_pay_input_id} className={list ? 'hover:bg-secondary/35' : undefined}>
              <td className={cn(TD, 'date-figures text-muted-foreground')}>{formatDate(row.date)}</td>
              <td className={TD}>{employeeName(row.employee_id)}</td>
              <td className={TD}>
                <span className="font-mono text-xs text-muted-foreground">{row.pay_type_code ?? ''}</span>
                {row.description ? ` ${row.description}` : ''}
              </td>
              <td className={cn(TD, 'text-right tabular-nums')}>{row.quantity !== null ? formatRowAmount(row.quantity) : ''}</td>
              <td className={cn(TD, 'text-right tabular-nums')}>{row.unit_price !== null ? formatRowAmount(row.unit_price) : ''}</td>
              <td className={cn(TD, 'text-right tabular-nums text-strong')}>{amount !== null ? formatRowAmount(amount) : ''}</td>
              {showSource && <td className={cn(TD, 'text-muted-foreground')}>{row.source}</td>}
            </tr>
          )
        })}
      </tbody>
      <tfoot>
        <tr>
          <td className={TOTAL}>{t('rows', { count: rows.length })}</td>
          <td className={TOTAL} />
          <td className={TOTAL} />
          <td className={TOTAL} />
          <td className={TOTAL} />
          <td className={cn(TOTAL, 'text-right')}>{total !== 0 ? formatRowAmount(total) : ''}</td>
          {showSource && <td className={TOTAL} />}
        </tr>
      </tfoot>
    </table>
    </div>
  )
}
