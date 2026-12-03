'use client'

import { ContextPicker } from '@/components/common/ContextPicker'

/**
 * The status filter of a list page: a picker of the list's filters whose
 * trigger names the filter chosen, or the caller's "all" label before one
 * is. The caller goes back to the first page when the filter changes.
 */
export function ListStatusFilter<T extends string>({
  filters,
  value,
  onChange,
  allLabel,
  ariaLabel,
}: {
  filters: ReadonlyArray<{ id: T; label: string }>
  value: T
  onChange: (filter: T) => void
  allLabel: string
  ariaLabel: string
}) {
  return (
    <ContextPicker
      items={[...filters]}
      value={value}
      onChange={(id) => onChange(id as T)}
      triggerLabel={filters.find((f) => f.id === value)?.label ?? allLabel}
      ariaLabel={ariaLabel}
    />
  )
}
