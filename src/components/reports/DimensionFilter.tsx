'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { XMarkIcon } from '@/components/icons'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import DimensionCombobox from '@/components/dimensions/DimensionCombobox'
import { useCompanySettings } from '@/components/settings/useSettings'
import { useDimensions } from '@/lib/reference-data/hooks'
import { TOOLBAR_FIELD_CLASS } from '@/components/ui/toolbar-search'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { MAX_DIMENSION_FILTER_CODES } from '@/lib/reports/dimension-filter'

export type DimensionFilterValue = {
  /** SIE dimension number as a string ('1' kostnadsställe, '6' projekt). */
  dimNo: string
  /** Selected object codes, never empty: one, or several with `multiple`. */
  codes: string[]
}

interface Props {
  value: DimensionFilterValue | null
  onChange: (next: DimensionFilterValue | null) => void
  /**
   * Pick several values of the dimension; the report sums them (a group of
   * kostnadsställen or projects). The huvudbok takes one value.
   */
  multiple?: boolean
}

/**
 * Per-dimension value filter for the P&L-safe reports (resultatrapport,
 * resultaträkning, huvudbok, KPI). Mounted by FocusedReport next to
 * ReportDateRange, only for catalog entries flagged `dimensions: true`, and
 * by the KPI page, which has its own route. With `multiple` each pick adds a
 * value, shown as a chip that removes it, and the report sums the values
 * (lib/reports/dimension-filter.ts, MAX_DIMENSION_FILTER_CODES of them).
 *
 * Renders nothing unless company_settings.dimensions_enabled: companies
 * that never activated dimensions see literally nothing changed.
 *
 * When active it shows a persistent "Filtrerad …, inte en fullständig rapport"
 * chip: a dimension-scoped view is a partial view and must never be read as
 * the complete report. Strings are hardcoded Swedish per the report-surface
 * convention (same as DimensionCombobox); the archived-value marker reuses
 * the register's translated status label.
 */
export function DimensionFilter({ value, onChange, multiple = false }: Props) {
  const tDimensions = useTranslations('dimensions')
  const { settings } = useCompanySettings()
  // Registry from the session cache (lib/reference-data).
  const { dimensions: dims, isLoading } = useDimensions()
  // Which dimension the picker targets while no value is selected yet;
  // once a value is picked, `value.dimNo` is the source of truth.
  const [pendingDimNo, setPendingDimNo] = useState('6')
  const enabled = settings?.dimensions_enabled === true

  if (!enabled) return null
  // The company uses dimensions but the register is not here yet: the filter's
  // own row, so the report under it does not move when it is (on a phone the
  // two fields stack, and it moved by 112px).
  if (dims.length === 0) {
    if (!isLoading) return null
    return (
      <div className="flex flex-col gap-2" aria-hidden="true">
        <Label className="field-label text-xs font-medium text-muted-foreground">Dimension</Label>
        <div className="flex flex-wrap items-center gap-2">
          <Skeleton className="animate-late h-8 w-[170px] rounded-lg pointer-coarse:h-10" />
          <Skeleton className="animate-late h-8 w-[200px] rounded-lg pointer-coarse:h-10" />
        </div>
      </div>
    )
  }

  const activeDimNo = value?.dimNo ?? pendingDimNo
  const activeDim = dims.find((d) => String(d.sie_dim_no) === activeDimNo)
  const codes = value?.codes ?? []
  const canAdd = codes.length < MAX_DIMENSION_FILTER_CODES
  const addCode = (code: string | null) => {
    if (!code) return
    if (!multiple) {
      onChange({ dimNo: activeDimNo, codes: [code] })
      return
    }
    if (codes.includes(code) || !canAdd) return
    onChange({ dimNo: activeDimNo, codes: [...codes, code] })
  }
  const removeCode = (code: string) => {
    const rest = codes.filter((c) => c !== code)
    // The last chip gone, the picker stays on this dimension for the next pick.
    if (rest.length === 0) setPendingDimNo(activeDimNo)
    onChange(rest.length > 0 ? { dimNo: activeDimNo, codes: rest } : null)
  }

  return (
    <div className="flex flex-col gap-2">
      <Label className="field-label text-xs font-medium text-muted-foreground">
        Dimension
      </Label>
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={activeDimNo}
          onValueChange={(dimNo) => {
            // Switching dimension clears the picked value: codes are
            // namespaced per dimension.
            if (value) onChange(null)
            setPendingDimNo(dimNo)
          }}
        >
          <SelectTrigger className={cn(TOOLBAR_FIELD_CLASS, 'w-[170px]')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {dims.map((d) => (
              <SelectItem key={d.sie_dim_no} value={String(d.sie_dim_no)}>
                {d.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="w-[200px]">
          {multiple ? (
            <DimensionCombobox
              sieDimNo={activeDimNo}
              // The field only adds: the picked values are the chips below.
              value={null}
              onChange={addCode}
              clearOnSelect
              disabled={!canAdd}
              className={TOOLBAR_FIELD_CLASS}
              allowCreate={false}
              includeArchived
              archivedLabel={tDimensions('status_archived')}
            />
          ) : (
            <DimensionCombobox
              sieDimNo={activeDimNo}
              value={codes[0] ?? null}
              onChange={(code) => (code ? addCode(code) : onChange(null))}
              className={TOOLBAR_FIELD_CLASS}
              // A filter reads the registry: nothing to create here, and an
              // archived value (a finished project) must stay reportable.
              allowCreate={false}
              includeArchived
              archivedLabel={tDimensions('status_archived')}
            />
          )}
        </div>
        {value && (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => onChange(null)}
            aria-label={tDimensions('filter_clear')}
          >
            <XMarkIcon className="h-4 w-4" />
          </Button>
        )}
      </div>
      {multiple && codes.length > 0 && (
        // data-ph-mask: dimension codes are user data
        <ul className="flex max-w-[440px] flex-wrap gap-1.5 print:hidden" data-ph-mask="">
          {codes.map((code) => (
            <li
              key={code}
              className="inline-flex items-center gap-1 rounded-md bg-secondary py-0.5 pl-2 pr-1 font-mono text-xs font-medium text-secondary-foreground"
            >
              {code}
              <button
                type="button"
                onClick={() => removeCode(code)}
                aria-label={tDimensions('filter_remove_value', { code })}
                className="rounded-md p-0.5 opacity-60 hover:opacity-100 focus-visible:opacity-100 pointer-coarse:p-1.5"
              >
                <XMarkIcon className="h-3 w-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {value && (
        <Badge variant="warning" className="w-fit">
          {/* data-ph-mask: dimension names and codes are user data */}
          {tDimensions.rich('filtered_report', {
            filter: `${activeDim?.name ?? `Dim ${value.dimNo}`} ${value.codes.join(', ')}`,
            mask: (chunks) => <span data-ph-mask="">{chunks}</span>,
          })}
        </Badge>
      )}
    </div>
  )
}
