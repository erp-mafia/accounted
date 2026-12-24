'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Card, CardContent, CardHeader, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { ColumnSelect } from '@/components/import/ColumnSelect'
import { ImportMappingPreview } from '@/components/import/ImportMappingPreview'
import { ImportNotices } from '@/components/import/ImportNotices'
import type { ImportNotice } from '@/lib/import/notices'

/** A field that can be mapped to a column in the uploaded file. */
export interface RegisterColumnSpec<K extends string> {
  key: K
  label: string
  required: boolean
}

interface RegisterColumnMappingStepProps<K extends string> {
  headers: string[]
  previewRows: string[][]
  specs: RegisterColumnSpec<K>[]
  initial: Record<K, number | null>
  onConfirm: (mapping: Record<K, number | null>) => void
  onBack: () => void
  isLoading: boolean
  /** Why the file could not be read with the chosen columns, if it could not. */
  error: string | null
  /** What the parser noticed, e.g. a column it unmapped because its data contradicted the header. */
  notices?: readonly ImportNotice[]
}

export default function RegisterColumnMappingStep<K extends string>({
  headers,
  previewRows,
  specs,
  initial,
  onConfirm,
  onBack,
  isLoading,
  error,
  notices = [],
}: RegisterColumnMappingStepProps<K>) {
  const [mapping, setMapping] = useState<Record<K, number | null>>(initial)
  const t = useTranslations('import')

  const canContinue = specs
    .filter((s) => s.required)
    .every((s) => mapping[s.key] !== null && mapping[s.key]! >= 0)

  return (
    <Card>
      <CardHeader>
        <CardDescription>
          {t('register_mapping_intro')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <ImportNotices notices={notices} />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {specs.map((spec) => (
            <ColumnSelect
              key={spec.key}
              label={spec.label}
              required={spec.required}
              headers={headers}
              value={mapping[spec.key]}
              onChange={(column) => setMapping((prev) => ({ ...prev, [spec.key]: column }))}
            />
          ))}
        </div>

        <ImportMappingPreview headers={headers} rows={previewRows} />

        <div className="space-y-2">
          <div className="flex justify-between">
            <Button variant="ghost" onClick={onBack} disabled={isLoading}>{t('mapping_back')}</Button>
            <Button onClick={() => onConfirm(mapping)} disabled={!canContinue} loading={isLoading}>
              {t('mapping_continue')}
            </Button>
          </div>
          <RowFailure className="text-right">{error}</RowFailure>
        </div>
      </CardContent>
    </Card>
  )
}
