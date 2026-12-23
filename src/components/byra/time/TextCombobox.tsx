'use client'

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Input } from '@/components/ui/input'
import { POPOVER_ENTER_CLASS, POPOVER_ENTER_UP_CLASS, POPOVER_SURFACE_CLASS } from '@/components/ui/popover-surface'
import { useAnchoredDropdown } from '@/components/bookkeeping/use-anchored-dropdown'
import { useComboboxNavigation } from '@/lib/hooks/use-combobox-navigation'
import { cn } from '@/lib/utils'

export interface TextOption {
  id: string
  label: string
}

/** Rows the list draws; the rest are a search away. */
const MAX_ROWS = 50
const FREE_ROW = '__free__'

interface TextComboboxProps {
  id?: string
  /** What is chosen, as the field shows it. */
  text: string
  options: readonly TextOption[]
  onPick: (option: TextOption) => void
  /** Takes text that is no option. Offered as a row of its own, worded by `freeLabel`. */
  onFreeText: (text: string) => void
  freeLabel: (text: string) => string
  /** Leaving the field keeps what was typed (an activity), rather than going back to what was chosen (a client). */
  keepTyped?: boolean
  placeholder?: string
  disabled?: boolean
  autoFocus?: boolean
  'aria-label'?: string
  'aria-invalid'?: boolean
}

/**
 * A field with a list to choose from that also takes the person's own text:
 * the client and the activity of worked hours. Built on the hooks every
 * combobox shares, as CustomerCombobox.
 */
export function TextCombobox({ id, text, options, onPick, onFreeText, freeLabel, keepTyped = false, placeholder, disabled, autoFocus, ...aria }: TextComboboxProps) {
  // What was typed since the field was entered; null shows the choice and lists every option.
  const [typed, setTyped] = useState<string | null>(null)
  const [isOpen, setIsOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const { pos, style, panelRef, attachPanel } = useAnchoredDropdown(containerRef, isOpen, 0)
  const listId = useId()
  // Enter takes the highlighted row only after typing or an arrow: a bare Enter on a fresh field submits nothing by surprise.
  const interacted = useRef(false)

  const query = (typed ?? '').trim()
  const rows = useMemo(() => {
    const q = query.toLocaleLowerCase('sv')
    const matches = q ? options.filter((option) => option.label.toLocaleLowerCase('sv').includes(q)) : options
    const known = options.some((option) => option.label.toLocaleLowerCase('sv') === q)
    const shown = matches.slice(0, MAX_ROWS)
    return q && !known ? [...shown, { id: FREE_ROW, label: query }] : shown
  }, [options, query])

  const close = useCallback(() => {
    setIsOpen(false)
    setTyped(null)
  }, [])
  const choose = (row: TextOption | undefined) => {
    if (row?.id === FREE_ROW) onFreeText(row.label)
    else if (row) onPick(row)
    close()
  }

  const insideRefs = useMemo(() => [containerRef, panelRef], [panelRef])
  const { highlightedIndex, setHighlightedIndex, resetHighlight, handleKeyDown } = useComboboxNavigation({
    count: rows.length,
    isOpen,
    open: () => {
      interacted.current = true
      setIsOpen(true)
    },
    close,
    activate: (index) => {
      if (!interacted.current) return false
      choose(rows[index])
    },
    onNavigate: () => {
      interacted.current = true
    },
    listRef: panelRef,
    insideRefs,
  })
  useEffect(() => resetHighlight(0), [query, resetHighlight])

  const showList = isOpen && !disabled && rows.length > 0
  return (
    <div ref={containerRef} className="relative">
      <Input
        id={id}
        value={typed ?? text}
        placeholder={placeholder}
        disabled={disabled}
        autoFocus={autoFocus}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        role="combobox"
        aria-expanded={showList}
        aria-controls={showList ? listId : undefined}
        aria-autocomplete="list"
        {...aria}
        onChange={(e) => {
          interacted.current = true
          setTyped(e.target.value)
          setIsOpen(true)
        }}
        onFocus={(e) => {
          interacted.current = false
          setIsOpen(true)
          e.currentTarget.select()
        }}
        onBlur={() => {
          const exact = query && options.find((option) => option.label.toLocaleLowerCase('sv') === query.toLocaleLowerCase('sv'))
          if (exact) onPick(exact)
          else if (keepTyped && typed !== null) onFreeText(query)
          close()
        }}
        onKeyDown={handleKeyDown}
      />
      {showList &&
        pos &&
        createPortal(
          <div
            ref={attachPanel}
            id={listId}
            role="listbox"
            data-dialog-companion=""
            data-ph-mask=""
            className={cn(
              'fixed z-50 overflow-y-auto overscroll-contain pointer-events-auto',
              POPOVER_SURFACE_CLASS,
              pos.top === undefined ? POPOVER_ENTER_UP_CLASS : POPOVER_ENTER_CLASS,
            )}
            style={style}
          >
            {rows.map((row, i) => (
              <button
                key={row.id}
                type="button"
                role="option"
                aria-selected={row.label === text}
                data-highlighted={i === highlightedIndex}
                className={cn(
                  'flex min-h-10 w-full cursor-pointer items-center px-3 py-2 text-left text-sm',
                  i === highlightedIndex ? 'bg-primary/10 text-primary' : 'hover:bg-secondary/60',
                )}
                // Before the field's blur, which would close the list first.
                onMouseDown={(e) => {
                  e.preventDefault()
                  choose(row)
                }}
                onMouseEnter={() => setHighlightedIndex(i)}
              >
                <span className="min-w-0 truncate">{row.id === FREE_ROW ? freeLabel(row.label) : row.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  )
}
