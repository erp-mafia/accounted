'use client'

import { useId } from 'react'
import { useTranslations } from 'next-intl'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

/**
 * Which column of the uploaded file holds one field: the one picker of every
 * column-mapping step (bank files, opening balances, registers). A required
 * field is starred and has no "(ingen)".
 */
export function ColumnSelect({
  label,
  headers,
  value,
  onChange,
  required = false,
}: {
  label: string
  headers: readonly string[]
  /** The column's index, or null when none is chosen. */
  value: number | null
  onChange: (column: number | null) => void
  required?: boolean
}) {
  const t = useTranslations('import')
  const id = useId()
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>
        {label}
        {required && ' *'}
      </Label>
      <Select
        value={value !== null ? String(value) : required ? '' : 'none'}
        onValueChange={(v) => onChange(v === 'none' ? null : Number(v))}
      >
        <SelectTrigger id={id}>
          <SelectValue placeholder={t('mapping_choose_column')} />
        </SelectTrigger>
        <SelectContent>
          {!required && <SelectItem value="none">{t('mapping_none')}</SelectItem>}
          {headers.map((header, i) => (
            <SelectItem key={i} value={String(i)}>
              {i + 1}: {header || t('mapping_empty_header')}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}
