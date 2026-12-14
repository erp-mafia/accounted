'use client'

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { PlusIcon, SpinnerIcon } from '@/components/icons'
import { Input } from '@/components/ui/input'
import { AnchoredDropdownPanel } from '@/components/bookkeeping/AnchoredDropdownPanel'
import { useAnchoredDropdown } from '@/components/bookkeeping/use-anchored-dropdown'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import {
  DIMENSION_CODE_PATTERN,
  type DimensionValueDto,
} from '@/components/dimensions/types'
import { useDimensions } from '@/lib/reference-data/hooks'
import { useComboboxNavigation } from '@/lib/hooks/use-combobox-navigation'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { Badge } from '@/components/ui/badge'

interface DimensionComboboxBaseProps {
  /** SIE dimension number as a string ('1' = kostnadsställe, '6' = projekt). */
  sieDimNo: string
  /** Selected object code, or null when the line carries no value for this dim. */
  value: string | null
  onChange: (code: string | null) => void
  disabled?: boolean
  /** Extra classes merged into the trigger Input (callers pass `h-8` for dense rows). */
  className?: string
  /**
   * Offer "Skapa ny" for a typed code the registry lacks (default true). A
   * report filter only reads the registry, so it passes false.
   */
  allowCreate?: boolean
  /**
   * Empty the field after a pick instead of showing the picked code: a
   * picker that adds values to a list elsewhere (the report filter's chips)
   * passes `value={null}` and this.
   */
  clearOnSelect?: boolean
}

/**
 * Archived values are never suggested for tagging. A report filter must still
 * reach them (a finished project stays reportable), so it opts in, and then
 * names the marker an archived value carries in the list: the type makes an
 * unmarked archived value impossible.
 */
type ArchivedValues =
  | { includeArchived?: false; archivedLabel?: never }
  | { includeArchived: true; archivedLabel: string }

/** Room for code and name when the field is narrow. */
const LIST_MIN_WIDTH = 320

type DimensionComboboxProps = DimensionComboboxBaseProps & ArchivedValues

/**
 * Searchable picker for dimension values: sibling of
 * components/bookkeeping/AccountCombobox.tsx and deliberately mirrors its
 * interaction model: plain Input trigger, keyboard-first dropdown
 * (arrows/Enter/Escape), close-on-outside-click, and an inline "Skapa ny…"
 * affordance that creates the value via POST /api/dimensions/[id]/values and
 * selects it.
 *
 * Fetches the registry lazily on first open and filters client-side (value
 * lists are small). Only active values are offered: archived codes stay
 * pickable in history but are never suggested.
 *
 * Its chrome follows the user's language: besides the voucher form it mounts
 * on invoices, supplier invoices, budgets, report filters and the account
 * dialog. The values are the company's own codes and names.
 */
export default function DimensionCombobox({
  sieDimNo,
  includeArchived = false,
  archivedLabel,
  allowCreate = true,
  clearOnSelect = false,
  value,
  onChange,
  disabled,
  className,
}: DimensionComboboxProps) {
  const t = useTranslations('dimensions')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const [search, setSearch] = useState(value ?? '')
  const [isOpen, setIsOpen] = useState(false)
  // Registry from the session cache (lib/reference-data): every combobox on
  // the page shares one entry, so opening a picker costs no request.
  const { dimensions, isLoading: registryLoading, error: registryError } = useDimensions()
  const loadState: 'loading' | 'loaded' | 'error' = registryLoading
    ? 'loading'
    : registryError
      ? 'error'
      : 'loaded'
  const dimension = useMemo(
    () => dimensions.find((d) => String(d.sie_dim_no) === sieDimNo) ?? null,
    [dimensions, sieDimNo],
  )
  const dimensionId = dimension?.id ?? null
  const values = useMemo(
    () => dimension?.values.filter((v) => includeArchived || v.is_active) ?? [],
    [dimension, includeArchived],
  )
  // The committed value's registry row, looked up in the FULL list: an
  // archived code stays readable in history even though it is never offered.
  const selected = useMemo(
    () => (value ? dimension?.values.find((v) => v.code === value) ?? null : null),
    [dimension, value],
  )
  const selectedNameId = useId()
  const [isCreating, setIsCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const dropdown = useAnchoredDropdown(containerRef, isOpen, LIST_MIN_WIDTH)
  const { panelRef } = dropdown

  // Refs mirroring the committed `value` prop and the fetched values. The
  // blur timeout below runs 150ms after render, so reading `value`/`values`
  // directly would act on a stale snapshot: a selection landing during that
  // window (updating the prop via onChange) must win over the revert.
  const committedRef = useRef(value)
  const valuesRef = useRef(values)

  // Sync external value changes into the search field
  useEffect(() => {
    committedRef.current = value
    setSearch(value ?? '')
  }, [value])

  useEffect(() => {
    valuesRef.current = values
  }, [values])

  const openDropdown = useCallback(() => {
    setIsOpen(true)
    setCreateError(null)
  }, [])

  const filteredValues = useMemo(() => {
    const term = search.trim().toLowerCase()
    if (!term) return values
    return values.filter(
      (v) =>
        v.code.toLowerCase().includes(term) || v.name.toLowerCase().includes(term),
    )
  }, [values, search])

  // Inline create is offered when the typed text is a valid new code.
  const createCandidate = useMemo(() => {
    const term = search.trim()
    if (!allowCreate || !term || !dimensionId) return null
    if (!DIMENSION_CODE_PATTERN.test(term)) return null
    if (values.some((v) => v.code.toLowerCase() === term.toLowerCase())) return null
    return term
  }, [allowCreate, search, values, dimensionId])

  // Keyboard list: matching values first, the create affordance last.
  const optionCount = filteredValues.length + (createCandidate ? 1 : 0)

  const selectValue = useCallback(
    (code: string) => {
      onChange(code)
      setSearch(clearOnSelect ? '' : code)
      setIsOpen(false)
    },
    [onChange, clearOnSelect],
  )

  const createValue = useCallback(
    async (code: string) => {
      if (!dimensionId || isCreating) return
      setIsCreating(true)
      setCreateError(null)
      try {
        const res = await fetch(`/api/dimensions/${dimensionId}/values`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, name: code }),
        })
        const json = await res.json().catch(() => null)
        if (!res.ok) {
          setCreateError(getErrorMessage(json, { locale }))
          return
        }
        const created: DimensionValueDto = json?.data ?? {
          id: code,
          code,
          name: code,
          is_active: true,
          start_date: null,
          end_date: null,
        }
        // Refresh the shared registry so every picker offers the new value.
        await invalidateReferenceData('ref:dimensions')
        selectValue(created.code)
      } finally {
        setIsCreating(false)
      }
    },
    [dimensionId, isCreating, selectValue, locale],
  )

  const activateOption = useCallback(
    (index: number) => {
      if (index < filteredValues.length) {
        selectValue(filteredValues[index].code)
      } else if (createCandidate) {
        void createValue(createCandidate)
      }
    },
    [filteredValues, createCandidate, selectValue, createValue],
  )

  const close = useCallback(() => setIsOpen(false), [])
  const insideRefs = useMemo(() => [containerRef, panelRef], [panelRef])
  const { highlightedIndex, setHighlightedIndex, resetHighlight, handleKeyDown } = useComboboxNavigation({
    count: optionCount,
    isOpen,
    open: openDropdown,
    close,
    activate: (index) => {
      if (optionCount > 0) activateOption(index)
    },
    listRef: panelRef,
    insideRefs,
  })

  // Through resetHighlight: this runs after every keystroke in the search.
  useEffect(() => {
    resetHighlight(0)
  }, [filteredValues, createCandidate, resetHighlight])

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setSearch(e.target.value)
    setCreateError(null)
    if (!isOpen) openDropdown()
  }

  const handleBlur = () => {
    setIsOpen(false)
    // An emptied field clears the dimension at once, inside the blur: the
    // click that took the focus (Bokför, another row's delete) then acts on
    // the cleared line. A clear 150ms later landed after that click, so a
    // booking could carry the code the field no longer showed.
    if (!search.trim()) {
      setSearch('')
      if (committedRef.current !== null) onChange(null)
      return
    }
    // Small delay so a dropdown mousedown fires first (same trick as
    // AccountCombobox: option clicks preventDefault, so they never blur).
    // Anything that isn't a known code reverts to the committed value.
    // Committed value and values are read through refs so a selection that
    // lands during the 150ms window wins over the revert (the closure's
    // render snapshot would be stale).
    const snapshot = search
    setTimeout(() => {
      const committed = committedRef.current
      const trimmed = snapshot.trim()
      if (trimmed !== committed && !valuesRef.current.some((v) => v.code === trimmed)) {
        setSearch(committed ?? '')
      }
    }, 150)
  }

  // After a pick the field holds only the code ("1"), which told the user
  // nothing (issue #2219). Write the value's full name under it, exactly as
  // AccountCombobox does for the account name, whenever the field shows the
  // committed code and the name adds something beyond the code itself.
  const showSelectedName = Boolean(
    selected && selected.name !== selected.code && value !== null && search === value,
  )

  return (
    <div ref={containerRef} className="relative">
      <Input
        value={search}
        onChange={handleInputChange}
        onFocus={openDropdown}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
        placeholder={t('combobox_search')}
        disabled={disabled}
        className={`font-mono ${className ?? ''}`.trim()}
        autoComplete="off"
        // Enter here picks a value: never a dialog's submit (components/ui/dialog-keyboard.ts).
        data-combobox=""
        aria-describedby={showSelectedName ? selectedNameId : undefined}
      />

      {showSelectedName && selected ? (
        <p
          id={selectedNameId}
          data-ph-mask=""
          className="mt-1 break-words px-1 text-xs leading-snug text-muted-foreground"
        >
          {selected.name}
        </p>
      ) : null}

      {/* Dropdown */}
      {isOpen && !disabled && (
        <AnchoredDropdownPanel dropdown={dropdown}>
          {loadState === 'loading' && (
            <div className="flex items-center gap-2 px-2 py-2 text-sm text-muted-foreground">
              <SpinnerIcon className="h-3.5 w-3.5 animate-spin" />
              {t('combobox_loading')}
            </div>
          )}
          {loadState === 'error' && (
            <p className="px-2 py-2 text-sm text-muted-foreground">
              {t('combobox_load_failed')}
            </p>
          )}
          {loadState === 'loaded' && optionCount === 0 && (
            <p className="px-2 py-2 text-sm text-muted-foreground">
              {t('combobox_no_match')}
            </p>
          )}
          {loadState === 'loaded' &&
            filteredValues.map((item, index) => {
              const isHighlighted = index === highlightedIndex
              return (
                <button
                  key={item.id}
                  type="button"
                  data-highlighted={isHighlighted}
                  className={`w-full text-left px-2 py-1.5 text-sm cursor-pointer flex items-baseline gap-2 ${
                    isHighlighted ? 'bg-primary/10 text-primary' : 'hover:bg-secondary/60'
                  }`}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    selectValue(item.code)
                  }}
                  onMouseEnter={() => setHighlightedIndex(index)}
                >
                  <span className="font-mono shrink-0">{item.code}</span>
                  <span className="flex-1 min-w-0 break-words text-muted-foreground">
                    {item.name !== item.code ? item.name : ''}
                  </span>
                  {!item.is_active && archivedLabel ? (
                    <Badge variant="outline" className="shrink-0 self-center font-normal">
                      {archivedLabel}
                    </Badge>
                  ) : null}
                </button>
              )
            })}
          {loadState === 'loaded' && createCandidate && (
            <button
              type="button"
              data-highlighted={highlightedIndex === filteredValues.length}
              className={`w-full text-left px-2 py-1.5 text-sm cursor-pointer flex items-center gap-2 border-t border-input ${
                highlightedIndex === filteredValues.length
                  ? 'bg-primary/10 text-primary'
                  : 'hover:bg-secondary/60'
              }`}
              onMouseDown={(e) => {
                e.preventDefault()
                void createValue(createCandidate)
              }}
              onMouseEnter={() => setHighlightedIndex(filteredValues.length)}
            >
              {isCreating ? (
                <SpinnerIcon className="h-3.5 w-3.5 shrink-0 animate-spin" />
              ) : (
                <PlusIcon className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="truncate">{t('combobox_create', { code: createCandidate })}</span>
            </button>
          )}
          {createError && (
            <p className="px-2 py-1.5 text-xs text-destructive border-t border-input">
              {createError}
            </p>
          )}
        </AnchoredDropdownPanel>
      )}
    </div>
  )
}
