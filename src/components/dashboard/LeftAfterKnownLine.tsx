'use client'

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { QUIET_LINK_CLASS, TOTAL_TD_CLASS, VTD_CLASS } from '@/components/ui/dry-table'
import { POPOVER_ENTER_CLASS, POPOVER_SURFACE_CLASS } from '@/components/ui/popover-surface'
import { StatusGlyph } from '@/components/ui/status-glyph'
import type { KnownPaymentRow, LeftAfterKnownPayments } from '@/lib/forecast/known-left'
import { cn, formatCurrency, formatDate, formatRowAmount } from '@/lib/utils'

/** A mouse resting on the line opens the breakdown after this long; leaving it closes it after the second. */
const HOVER_OPEN_MS = 300
const HOVER_CLOSE_MS = 150
/** Space between the line and the panel, and between the panel and the window's edge. */
const GAP = 6
const MARGIN = 8

const DATE_CELL = cn(VTD_CLASS, 'whitespace-nowrap text-muted-foreground date-figures')
const AMOUNT_CELL = cn(VTD_CLASS, 'pr-0 text-right tabular-nums whitespace-nowrap')

/**
 * Hem's facts line in the top bar (PageHeader meta): what is left in the bank
 * after the payments the company already knows it must make
 * (lib/forecast/known-left.ts), with the amber glyph when that is below zero.
 * A click (a tap on touch) opens the breakdown anchored under the line and
 * keeps it open; a mouse resting on the line opens it too, and moving away
 * closes it again. Esc and a click outside close it.
 */
export function LeftAfterKnownLine({ left }: { left: LeftAfterKnownPayments }) {
  const t = useTranslations('hem')
  const [open, setOpen] = useState<'hover' | 'pinned' | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const panelId = useId()

  const clearTimer = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }, [])
  useEffect(() => clearTimer, [clearTimer])

  const close = useCallback(() => {
    clearTimer()
    setOpen(null)
    setPos(null)
  }, [clearTimer])

  // Under the line, kept inside the window; placed again as the page scrolls
  // (the line scrolls with the page on a phone) or the window resizes.
  const place = useCallback(() => {
    const trigger = triggerRef.current?.getBoundingClientRect()
    const panel = panelRef.current?.getBoundingClientRect()
    if (!trigger || !panel) return
    setPos({
      top: Math.max(MARGIN, Math.min(trigger.bottom + GAP, window.innerHeight - panel.height - MARGIN)),
      left: Math.max(MARGIN, Math.min(trigger.left, window.innerWidth - panel.width - MARGIN)),
    })
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    // Measured after the panel mounts and placed before the first paint, so it never shows at the corner.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [open, place])

  useEffect(() => {
    if (!open) return
    function onMouseDown(e: MouseEvent) {
      const target = e.target as Node
      if (!target.isConnected) return
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return
      close()
    }
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      close()
      if (open === 'pinned') triggerRef.current?.focus()
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKey)
    // Opened on purpose: focus moves into the panel, so the link is the next Tab.
    const raf = open === 'pinned' ? requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true })) : null
    return () => {
      if (raf !== null) cancelAnimationFrame(raf)
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, close])

  // Only a mouse hovers: a touch press is the click.
  const onPointerEnter = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return
    clearTimer()
    if (!open) timer.current = setTimeout(() => setOpen('hover'), HOVER_OPEN_MS)
  }
  const onPointerLeave = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return
    clearTimer()
    if (open === 'hover') timer.current = setTimeout(close, HOVER_CLOSE_MS)
  }

  const paymentLabel = (row: KnownPaymentRow): string => {
    switch (row.group) {
      case 'vat':
        return t('left_vat', { period: row.period ?? '' }).trim()
      case 'supplier_invoices':
        return t('left_supplier_invoices', { count: row.count ?? 0 })
      case 'salary':
        return t('left_salary')
      case 'tax':
        return t('left_tax')
      case 'payment_orders':
        return t('left_payment_orders', { count: row.count ?? 0 })
    }
  }

  // The bank's own date shows only when its balance is old.
  const bankDate = left.bank.source === 'bank' && left.bank.stale ? left.bank.reported_on : null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open !== null}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          clearTimer()
          if (open === 'pinned') close()
          else setOpen('pinned')
        }}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        className={cn(
          // The ::after widens the hit area to 44px for touch without moving the line.
          'group relative rounded-sm text-muted-foreground transition-colors duration-150 hover:text-foreground',
          'after:absolute after:inset-x-0 after:-inset-y-3',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70',
        )}
      >
        <span className="inline-flex items-center gap-1.5">
          {left.left < 0 && <StatusGlyph tone="warning" />}
          <span>
            {t.rich('left_line', {
              amount: formatCurrency(left.left),
              num: (chunks) => (
                <span data-ph-mask="" className="tabular-nums group-hover:underline group-hover:underline-offset-[3px]">
                  {chunks}
                </span>
              ),
            })}
          </span>
        </span>
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            id={panelId}
            role="dialog"
            aria-label={t('left_title')}
            tabIndex={-1}
            onPointerEnter={onPointerEnter}
            onPointerLeave={onPointerLeave}
            className={cn(
              'fixed z-[60] w-[360px] max-w-[calc(100vw-1rem)] p-4 text-[13px] outline-none',
              POPOVER_SURFACE_CLASS,
              POPOVER_ENTER_CLASS,
              !pos && 'invisible',
            )}
            style={{ top: pos?.top ?? 0, left: pos?.left ?? 0 }}
          >
            <table className="w-full border-collapse">
              <tbody data-ph-mask="">
                <tr>
                  <td className={VTD_CLASS}>{left.bank.source === 'booked' ? t('left_bank_booked') : t('left_bank')}</td>
                  <td className={DATE_CELL}>{bankDate ? formatDate(bankDate) : null}</td>
                  <td className={AMOUNT_CELL}>{formatRowAmount(left.bank.amount)}</td>
                </tr>
                {left.payments.map((row) => (
                  <tr key={`${row.group}:${row.date ?? ''}:${row.period ?? ''}`}>
                    <td className={VTD_CLASS}>{paymentLabel(row)}</td>
                    <td className={DATE_CELL}>{row.date ? formatDate(row.date) : null}</td>
                    <td className={AMOUNT_CELL}>{formatRowAmount(-row.amount)}</td>
                  </tr>
                ))}
                <tr>
                  <td colSpan={2} className={TOTAL_TD_CLASS}>{t('left_total')}</td>
                  <td className={cn(TOTAL_TD_CLASS, 'pr-0 text-right whitespace-nowrap')}>{formatCurrency(left.left)}</td>
                </tr>
              </tbody>
            </table>
            <p className="mt-3 text-[12px] leading-4 text-muted-foreground">
              {t('left_note', { date: formatDate(left.through) })}
            </p>
            <Link href="/reports/likviditetsprognos" onClick={close} className={cn(QUIET_LINK_CLASS, 'mt-2 inline-block')}>
              {t('left_open_forecast')}
            </Link>
          </div>,
          document.body,
        )}
    </>
  )
}
