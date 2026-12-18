'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { CheckIcon, ChevronDownIcon } from '@/components/icons'
import { useCompany } from '@/contexts/CompanyContext'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { cn, formatDate } from '@/lib/utils'
import { POPOVER_ENTER_CLASS, POPOVER_SURFACE_CLASS } from '@/components/ui/popover-surface'
import { sameWindow, windowFitsPeriod } from '@/lib/reports/report-drilldown'
import {
  clampToPeriod,
  resolveCustomRange,
  resolvePreset,
  restoreRangeChoice,
  serializeRangeChoice,
  type RangePreset,
  type StoredRangeChoice,
} from '@/lib/reports/report-range-preset'
import { todayIsoStockholm } from '@/lib/dates/iso'

export type DateRangeValue = {
  /** Inclusive lower bound. ISO YYYY-MM-DD. `undefined` = period start. */
  fromDate?: string
  /** Inclusive upper bound. ISO YYYY-MM-DD. `undefined` = period end. */
  toDate?: string
}

type Preset = RangePreset

interface Props {
  /** Selected fiscal period: bounds the range. */
  periodStart: string
  periodEnd: string
  value: DateRangeValue
  onChange: (next: DateRangeValue) => void
  /**
   * Preset to open on when this company has no stored choice yet. Defaults to
   * YTD, which matches Fortnox/Visma for the resultat-/balansrapport family.
   * Bank reconciliation passes 'full_year': a reconciliation is carried out
   * over a whole räkenskapsår, and a part-year window makes its difference
   * describe a period the user did not ask about.
   */
  defaultPreset?: Preset
  /**
   * localStorage prefix for the remembered preset (companyId is appended).
   * Defaults to the range shared by the report family. Pass a page-specific
   * prefix where inheriting another report's preset would be wrong rather than
   * merely surprising: bank reconciliation opened on a "Denna månad" carried
   * over from Resultatrapport would show an alarming difference for a window
   * nobody chose.
   */
  storageKeyPrefix?: string
  /**
   * A window to open on instead of the remembered preset: a report
   * drill-down passes the window of the amount that was clicked
   * (lib/reports/report-drilldown.ts). Applied once, on the first
   * resolution, and only when it fits the period; shown as the preset it
   * equals, else as a custom range, and never remembered (it is the other
   * report's window, not this user's default).
   */
  initialValue?: DateRangeValue
  className?: string
}

const STORAGE_KEY_PREFIX = 'Accounted:report-range-preset:'
const MENU_PRESETS: Exclude<Preset, 'custom'>[] = ['full_year', 'ytd', 'this_month', 'last_month', 'this_quarter', 'last_quarter']

/**
 * Period picker for the resultat-/balansrapport family and the reconciliation
 * workspace: one pill that names the range in force and opens a menu with the
 * presets and a custom from/to. Nothing renders inline in the toolbar when a
 * choice is made, so the row keeps one control per axis (design decision
 * 2026-09-09: "dropdowns that are overlays instead of inline").
 *
 * Default = "Hittills i år" (YTD) which matches Fortnox/Visma. A "Hela året"
 * preset clears the range entirely so the API falls back to full-period
 * behaviour. Custom range is clamped to the fiscal period: cross-year
 * ranges are out of scope, and one wholly in another year is refused with a
 * pointer to the year in the menu (resolveCustomRange).
 */
export function ReportDateRange({
  periodStart,
  periodEnd,
  value,
  onChange,
  defaultPreset = 'ytd',
  storageKeyPrefix = STORAGE_KEY_PREFIX,
  initialValue,
  className,
}: Props) {
  const t = useTranslations('reports')
  const { company } = useCompany()
  const [preset, setPreset] = useState<Preset>(defaultPreset)
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<{ from: string; to: string }>({ from: periodStart, to: periodEnd })
  const [outsideYear, setOutsideYear] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ top: 0, left: 0 })
  // Consumed by the first resolution below, whether or not it fits.
  const pendingInitialRef = useRef(initialValue)

  // Restore the last choice per company, then resolve it against the
  // current fiscal period. The period selector lives upstream: when it
  // changes, we re-resolve so the dates always sit inside the visible year.
  // A custom range is restored with its dates; one outside this year falls
  // back to the default (lib/reports/report-range-preset.ts).
  useEffect(() => {
    if (!company?.id || typeof window === 'undefined') return
    const initialWindow = pendingInitialRef.current
    pendingInitialRef.current = undefined
    if (initialWindow && windowFitsPeriod(initialWindow, periodStart, periodEnd)) {
      const today = todayIsoStockholm()
      const match = MENU_PRESETS.find((p) =>
        sameWindow(resolvePreset(p, periodStart, periodEnd, today), initialWindow, periodStart, periodEnd),
      )
      setPreset(match ?? 'custom')
      onChange(match ? resolvePreset(match, periodStart, periodEnd, today) : initialWindow)
      return
    }
    let stored: string | null = null
    try {
      stored = window.localStorage.getItem(storageKeyPrefix + company.id)
    } catch {
      // Storage blocked (private mode, site data disabled): open on the default.
    }
    const restored = restoreRangeChoice(stored, { periodStart, periodEnd, defaultPreset, today: todayIsoStockholm() })
    setPreset(restored.preset)
    onChange(restored.value)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [company?.id, periodStart, periodEnd, storageKeyPrefix, defaultPreset])

  const remember = useCallback(
    (next: StoredRangeChoice) => {
      if (!company?.id || typeof window === 'undefined') return
      try {
        window.localStorage.setItem(storageKeyPrefix + company.id, serializeRangeChoice(next))
      } catch {
        // Storage blocked or full: the choice applies now, it is just not remembered.
      }
    },
    [company?.id, storageKeyPrefix],
  )

  const choosePreset = useCallback(
    (next: Exclude<Preset, 'custom'>) => {
      setPreset(next)
      remember({ preset: next })
      onChange(resolvePreset(next, periodStart, periodEnd, todayIsoStockholm()))
      setOpen(false)
    },
    [onChange, periodEnd, periodStart, remember],
  )

  const applyCustom = useCallback(() => {
    const range = resolveCustomRange(draft.from, draft.to, periodStart, periodEnd)
    if (!range) {
      // Dates in another fiscal year: the year is chosen in the menu, so say
      // so and keep the panel open instead of showing a day of this year.
      setOutsideYear(true)
      return
    }
    setPreset('custom')
    remember({ preset: 'custom', ...range })
    onChange(range)
    setOpen(false)
  }, [draft.from, draft.to, onChange, periodEnd, periodStart, remember])

  const updatePosition = useCallback(() => {
    if (!triggerRef.current || !panelRef.current) return
    const tr = triggerRef.current.getBoundingClientRect()
    const p = panelRef.current.getBoundingClientRect()
    const margin = 8
    // Right-aligned under the pill (it sits far right in the toolbar), clamped to the viewport.
    const left = Math.max(margin, Math.min(tr.right - p.width, window.innerWidth - p.width - margin))
    const top = Math.min(tr.bottom + 4, window.innerHeight - p.height - margin)
    setPos({ top, left })
  }, [])

  useEffect(() => {
    if (!open) return
    setDraft({ from: value.fromDate ?? periodStart, to: value.toDate ?? clampToPeriod(todayIsoStockholm(), periodStart, periodEnd) })
    setOutsideYear(false)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // Placed once the panel has rendered, and again when the outside-year
  // message changes its height, so the apply button stays inside the viewport.
  useEffect(() => {
    if (!open) return
    const raf = requestAnimationFrame(() => updatePosition())
    return () => cancelAnimationFrame(raf)
  }, [open, outsideYear, updatePosition])

  useEffect(() => {
    if (!open) return
    function handleClick(e: MouseEvent) {
      const target = e.target as HTMLElement
      if (!target.isConnected) return
      if (
        (!triggerRef.current || !triggerRef.current.contains(target)) &&
        (!panelRef.current || !panelRef.current.contains(target))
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

  const presetLabels: Record<Preset, string> = useMemo(
    () => ({
      full_year: t('date_range_preset_full_year'),
      ytd: t('date_range_preset_ytd'),
      this_month: t('date_range_preset_this_month'),
      last_month: t('date_range_preset_last_month'),
      this_quarter: t('date_range_preset_this_quarter'),
      last_quarter: t('date_range_preset_last_quarter'),
      custom: t('date_range_preset_custom'),
    }),
    [t],
  )

  const summary =
    preset === 'custom' && (value.fromDate || value.toDate)
      ? t('date_range_custom_summary', { from: formatDate(value.fromDate ?? periodStart), to: formatDate(value.toDate ?? periodEnd) })
      : presetLabels[preset]

  return (
    <div className={cn('inline-flex', className)}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t('date_range_label')}
        className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-background px-3 text-[13px] text-foreground transition-colors duration-150 hover:bg-secondary/60"
      >
        <span className="max-w-[260px] truncate tabular-nums">{summary}</span>
        <ChevronDownIcon className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
      </button>
      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label={t('date_range_label')}
            data-dialog-companion=""
            className={cn('pointer-events-auto fixed z-[60] w-[320px] p-1', POPOVER_SURFACE_CLASS, POPOVER_ENTER_CLASS)}
            style={{ top: pos.top, left: pos.left }}
          >
            <div role="listbox" aria-label={t('date_range_label')}>
              {MENU_PRESETS.map((p) => {
                const active = preset === p
                return (
                  <button
                    key={p}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onClick={() => choosePreset(p)}
                    className={cn(
                      'flex w-full items-center justify-between rounded-sm px-3 py-1.5 text-left text-[13px] transition-colors duration-150 hover:bg-secondary/60',
                      active ? 'text-foreground' : 'text-foreground/90',
                    )}
                  >
                    <span>{presetLabels[p]}</span>
                    {active ? <CheckIcon className="h-3.5 w-3.5 text-muted-foreground" /> : null}
                  </button>
                )
              })}
            </div>
            <div className="my-1 h-px bg-border" />
            <div className="space-y-2 px-3 py-2">
              <p className="text-xs font-medium text-muted-foreground">{presetLabels.custom}</p>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label className="text-xs text-muted-foreground">{t('date_range_from')}</Label>
                  <Input
                    type="date"
                    min={periodStart}
                    max={periodEnd}
                    value={draft.from}
                    onChange={(e) => {
                      setDraft((d) => ({ ...d, from: e.target.value }))
                      setOutsideYear(false)
                    }}
                    className="h-8 tabular-nums"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs text-muted-foreground">{t('date_range_to')}</Label>
                  <Input
                    type="date"
                    min={periodStart}
                    max={periodEnd}
                    value={draft.to}
                    onChange={(e) => {
                      setDraft((d) => ({ ...d, to: e.target.value }))
                      setOutsideYear(false)
                    }}
                    className="h-8 tabular-nums"
                  />
                </div>
              </div>
              {outsideYear ? (
                <p role="alert" className="text-xs text-destructive">
                  {t('date_range_outside_year', { from: formatDate(periodStart), to: formatDate(periodEnd) })}
                </p>
              ) : null}
              <div className="flex justify-end">
                <Button onClick={applyCustom}>
                  {t('date_range_apply')}
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}
