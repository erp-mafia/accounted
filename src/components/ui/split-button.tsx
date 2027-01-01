'use client'

import { useState, useRef, useEffect, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { cn } from '@/lib/utils'
import { POPOVER_ENTER_CLASS, POPOVER_SURFACE_CLASS } from '@/components/ui/popover-surface'
import { Button, type ButtonProps } from '@/components/ui/button'
import { rememberCreateMode } from '@/lib/ui-state/client'
import { CheckIcon, ChevronDownIcon, SpinnerIcon, type Icon } from '@/components/icons'

export interface SplitButtonOption {
  key: string
  label: string
  /**
   * A short value after the label that arrives later than it (the next voucher
   * number). Name the key from the first render, null while it is not known:
   * its room is kept, so the button does not grow when the value lands.
   */
  suffix?: string | null
  icon?: Icon
  /** Muted second line in the menu describing what the mode does. */
  description?: string
  /** Disable the option (e.g. viewers): renders inert with disabledTitle
   *  as the tooltip instead of silently no-opping. */
  disabled?: boolean
  disabledTitle?: string
  /** In-flight async action (e.g. bank sync): spinner replaces the icon and
   *  the option is inert until it resolves. */
  busy?: boolean
  /** Label shown on the primary face while busy (e.g. "Synkar…"). */
  busyLabel?: string
  onSelect: () => void
}

interface SplitButtonProps {
  options: SplitButtonOption[]
  /**
   * ui_state.create_mode key for last-used persistence (e.g. 'bookkeeping').
   * Omit to keep the split button stateless.
   */
  persistKey?: string
  /**
   * Which option renders as the primary action on first paint: the
   * server-read last-used mode (resolveInitialMode) or the first option.
   */
  initialModeKey?: string
  variant?: ButtonProps['variant']
  /**
   * Keep the first option on the face: the caret's options are one-off actions (a sync), not
   * modes to remember.
   */
  keepPrimary?: boolean
  className?: string
}

/**
 * Primary action + caret menu (UI-migration convention 9): multiple create
 * paths collapse into one button whose primary face is the last-used mode,
 * persisted per user in user_preferences.ui_state.create_mode.
 */
export function SplitButton({
  options,
  persistKey,
  initialModeKey,
  variant = 'default',
  keepPrimary = false,
  className,
}: SplitButtonProps) {
  const tCommon = useTranslations('common')
  const [activeKey, setActiveKey] = useState(
    () => options.find((o) => o.key === initialModeKey)?.key ?? options[0]?.key,
  )
  const [open, setOpen] = useState(false)
  const caretRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ top: 0, left: 0 })

  const active = options.find((o) => o.key === activeKey) ?? options[0]

  const updatePosition = useCallback(() => {
    if (!caretRef.current || !menuRef.current) return
    const t = caretRef.current.getBoundingClientRect()
    const m = menuRef.current.getBoundingClientRect()
    const margin = 8
    const left = Math.max(margin, Math.min(t.right - m.width, window.innerWidth - m.width - margin))
    const top = Math.min(t.bottom + 4, window.innerHeight - m.height - margin)
    setPos({ top, left })
  }, [])

  useEffect(() => {
    if (!open) return
    const raf = requestAnimationFrame(() => updatePosition())
    return () => cancelAnimationFrame(raf)
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) return
    function handleClick(e: MouseEvent) {
      const target = e.target as HTMLElement
      if (!target.isConnected) return
      if (
        (!caretRef.current || !caretRef.current.contains(target)) &&
        (!menuRef.current || !menuRef.current.contains(target))
      ) {
        setOpen(false)
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', handleClick)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleClick)
      document.removeEventListener('keydown', handleKey)
    }
  }, [open])

  if (!active) return null

  const runOption = (option: SplitButtonOption) => {
    if (option.disabled || option.busy) return
    if (!keepPrimary) setActiveKey(option.key)
    if (persistKey) rememberCreateMode(persistKey, option.key)
    option.onSelect()
  }

  return (
    <div className={cn('inline-flex items-stretch', className)}>
      {/* A split button is always the top bar's primary action (convention
          9), so it takes the toolbar height like everything else there. */}
      <Button
        variant={variant}
        size="toolbar"
        className="rounded-r-none"
        disabled={active.disabled}
        loading={active.busy}
        title={active.disabled ? active.disabledTitle : undefined}
        onClick={() => runOption(active)}
      >
        {!active.busy && active.icon && <active.icon className="h-4 w-4" />}
        {active.busy ? (active.busyLabel ?? active.label) : active.label}
        {active.suffix !== undefined && !active.busy && (
          <span className="min-w-[6.75ch] text-left tabular-nums">{active.suffix}</span>
        )}
      </Button>
      {/* Stil v3: the caret is its own 30px rectangle a hairline gap away,
          the pair reading as one control with a seam. */}
      <Button
        ref={caretRef}
        variant={variant}
        size="toolbar"
        aria-label={tCommon('more_options')}
        aria-expanded={open}
        aria-haspopup="menu"
        // The caret stays beside its primary when a phone's top bar folds
        // the other actions (PageHeaderActions).
        data-topbar-keep=""
        className="ml-px w-[30px] rounded-l-none px-0"
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronDownIcon className="h-3 w-3" />
      </Button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            className={cn('fixed z-[60] min-w-[240px] p-1', POPOVER_SURFACE_CLASS, POPOVER_ENTER_CLASS)}
            style={{ top: pos.top, left: pos.left }}
          >
            <div>
              {options.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  role="menuitem"
                  disabled={option.disabled || option.busy}
                  title={option.disabled ? option.disabledTitle : undefined}
                  onClick={() => {
                    setOpen(false)
                    runOption(option)
                  }}
                  className={cn(
                    'flex min-h-7.5 w-full items-start gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors duration-150',
                    option.disabled
                      ? 'cursor-not-allowed text-muted-foreground/60'
                      : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
                  )}
                >
                  {option.busy ? (
                    <SpinnerIcon className="mt-0.5 h-4 w-4 flex-shrink-0 animate-spin" />
                  ) : (
                    option.icon && (
                      <option.icon className="mt-0.5 h-4 w-4 flex-shrink-0" />
                    )
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] text-foreground">
                      {option.suffix ? `${option.label} ${option.suffix}` : option.label}
                    </span>
                    {option.description && (
                      <span className="block text-[12px] leading-4 text-muted-foreground">
                        {option.description}
                      </span>
                    )}
                  </span>
                  {option.key === activeKey && (
                    <CheckIcon className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-strong" />
                  )}
                </button>
              ))}
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}
