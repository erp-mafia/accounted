'use client'

import { useTranslations } from 'next-intl'
import type { ManualFilingRow } from '@/lib/reports/vat-manual-filing'
import { formatKronor } from '@/lib/utils'
import { Fact, FactList } from './preview-parts'

/**
 * submit_vat_declaration: the days the momsdeklaration covers and the rows of
 * its form (buildManualFilingRows), in the whole kronor that are filed. The
 * rows keep the form's Swedish names in both languages.
 */
export function VatFilingPreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const staged = data as { period_start: string; period_end: string; filing_rows: ManualFilingRow[] }
  return (
    <FactList compactClassName="grid-cols-[minmax(0,1fr)_auto]">
      <Fact label={t('preview_field.period_start')} numeric alignEnd>{staged.period_start}</Fact>
      <Fact label={t('preview_field.period_end')} numeric alignEnd>{staged.period_end}</Fact>
      {staged.filing_rows.map((row) => (
        <Fact key={row.ruta} label={`${row.ruta} ${row.label}`} numeric alignEnd strong={row.isNet}>
          {formatKronor(row.amount)}
        </Fact>
      ))}
    </FactList>
  )
}
