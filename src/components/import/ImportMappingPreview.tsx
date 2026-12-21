'use client'

import { useTranslations } from 'next-intl'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'

/**
 * The first five rows of an uploaded file under the file's own headers, as
 * the column-mapping steps show them (opening balances, registers). A header
 * the file leaves empty is named by its position.
 */
export function ImportMappingPreview({
  headers,
  rows,
  numericCells = false,
}: {
  headers: string[]
  rows: string[][]
  /** Set where the cells are amounts, so their digits line up. */
  numericCells?: boolean
}) {
  const t = useTranslations('import')
  if (rows.length === 0) return null
  return (
    <div className="space-y-2">
      <Label className="text-muted-foreground">{t('mapping_preview')}</Label>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr>
              {headers.map((h, i) => (
                /* data-ph-mask: CSV headers are user data */
                <th key={i} data-ph-mask="" className={cn(VTH_CLASS, 'whitespace-nowrap')}>
                  {h || t('mapping_column_n', { n: i + 1 })}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 5).map((row, ri) => (
              <tr key={ri}>
                {row.map((cell, ci) => (
                  <td key={ci} className={cn(VTD_CLASS, numericCells ? 'whitespace-nowrap tabular-nums' : 'whitespace-nowrap')}>
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
