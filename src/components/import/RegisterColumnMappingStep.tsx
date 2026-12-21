'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Card, CardContent, CardHeader, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Label } from '@/components/ui/label'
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
  notices = [],
}: RegisterColumnMappingStepProps<K>) {
  const [mapping, setMapping] = useState<Record<K, number | null>>(initial)
  const t = useTranslations('import')

  const columnOptions = headers.map((h, i) => ({
    value: String(i),
    label: `${i + 1}: ${h || t('mapping_empty_header')}`,
  }))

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
            <div key={spec.key} className="space-y-2">
              <Label>
                {spec.label}
                {spec.required && ' *'}
              </Label>
              <Select
                value={mapping[spec.key] !== null ? String(mapping[spec.key]) : 'none'}
                onValueChange={(v) =>
                  setMapping((prev) => ({
                    ...prev,
                    [spec.key]: v === 'none' ? null : Number(v),
                  }))
                }
              >
                <SelectTrigger>
                  <SelectValue placeholder={t('mapping_choose_column')} />
                </SelectTrigger>
                <SelectContent>
                  {!spec.required && <SelectItem value="none">{t('mapping_none')}</SelectItem>}
                  {columnOptions.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ))}
        </div>

        <ImportMappingPreview headers={headers} rows={previewRows} />

        <div className="flex justify-between">
          <Button variant="ghost" onClick={onBack}>{t('mapping_back')}</Button>
          <Button onClick={() => onConfirm(mapping)} disabled={!canContinue}>
            {t('mapping_continue')}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
