'use client'

import { memo, useLayoutEffect, useRef, type RefObject } from 'react'
import { useTranslations } from 'next-intl'
import {
  BookOpenIcon,
  ChartBarIcon,
  Cog6ToothIcon,
  DocumentTextIcon,
  HomeIcon,
  UserIcon,
} from '@/components/icons'
import { cn, formatKronor } from '@/lib/utils'
import { paletteStyle, type PaletteTokens } from '@/lib/theme/custom-palette'
import { PREVIEW_INVOICES } from '@/lib/theme/preview-sample'
import './look.css'

const NAV = [
  { key: 'home', Icon: HomeIcon },
  { key: 'bookkeeping', Icon: BookOpenIcon },
  { key: 'invoices', Icon: DocumentTextIcon },
  { key: 'reports', Icon: ChartBarIcon },
  { key: 'salary', Icon: UserIcon },
  { key: 'settings', Icon: Cog6ToothIcon },
] as const

/** The figures across the top of Hem, sample amounts. */
const FIGURES = [
  { key: 'bank', amount: formatKronor(184220) },
  { key: 'unpaid', amount: formatKronor(36500) },
  { key: 'vat', amount: formatKronor(12840) },
] as const

const INVOICES = PREVIEW_INVOICES.map((row) => ({ ...row, amount: formatKronor(row.amount) }))

const WIDTH = 640

/**
 * A small picture of the app's Hem in a palette: the side menu, the figures,
 * a notice and the latest invoices, sample data throughout. It is drawn 640px
 * wide and zoomed to its box, whatever the box's height; the invoice list
 * shows the rows that fit. Without `tokens` it draws in the page's own palette.
 */
export function PalettePreview({
  tokens,
  companyName,
}: {
  /** A palette's generated tokens (one a person made, or the maker's draft). */
  tokens?: PaletteTokens
  /** The name in the corner of the side menu; the brand mark's own colour comes from the palette. */
  companyName?: string
}) {
  const t = useTranslations('look')
  const boxRef = useRef<HTMLDivElement | null>(null)
  const uiRef = useRef<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    const box = boxRef.current
    const ui = uiRef.current
    if (!box || !ui) return
    const fit = () => {
      const w = box.clientWidth
      const h = box.clientHeight
      if (!w || !h) return
      const z = w / WIDTH
      ui.style.zoom = String(z)
      ui.style.height = `${h / z}px`
      const rows = Array.from(ui.querySelectorAll<HTMLElement>('[data-preview-row]'))
      for (const row of rows) row.hidden = false
      const panel = ui.querySelector<HTMLElement>('[data-preview-panel]')
      if (!panel) return
      const limit = panel.getBoundingClientRect().bottom - 14 * z
      let cut = false
      for (const row of rows) {
        if (!cut && row.getBoundingClientRect().bottom > limit) cut = true
        row.hidden = cut
      }
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(box)
    void document.fonts?.ready.then(fit)
    return () => observer.disconnect()
  }, [])

  return (
    <div
      ref={boxRef}
      role="img"
      aria-label={t('preview_label')}
      className="lk-pv"
      style={tokens ? paletteStyle(tokens) : undefined}
    >
      <PreviewPicture uiRef={uiRef} companyName={companyName} />
    </div>
  )
}

/**
 * The app itself, drawn once: a new palette only changes the variables on the
 * box around it, so a drag in the maker never redraws it.
 */
const PreviewPicture = memo(function PreviewPicture({
  uiRef,
  companyName,
}: {
  uiRef: RefObject<HTMLDivElement | null>
  companyName?: string
}) {
  const t = useTranslations('look')
  return (
    <div ref={uiRef} className="lk-ui" aria-hidden="true">
      <div className="lk-side">
        <div className="lk-brand">
          <i />
          <span>{companyName || t('preview_company')}</span>
        </div>
        {NAV.map(({ key, Icon }, i) => (
          <div key={key} className={cn('lk-nav', i === 0 && 'is-on')}>
            <Icon className="size-[13px]" />
            {t(`preview_nav_${key}`)}
          </div>
        ))}
      </div>
      <div className="lk-panel" data-preview-panel="">
        <div className="lk-top">
          <span className="lk-h">{t('preview_nav_home')}</span>
          <span className="lk-btn">{t('preview_new_invoice')}</span>
        </div>
        <div className="lk-figs">
          {FIGURES.map(({ key, amount }) => (
            <div key={key}>
              <div className="lk-fl">{t(`preview_${key}`)}</div>
              <div className="lk-fv">{amount}</div>
              <div className="lk-fn">{t(`preview_${key}_note`)}</div>
            </div>
          ))}
        </div>
        <div className="lk-notice">
          <i />
          {t('preview_notice')}
        </div>
        <div className="lk-list">
          <div className="lk-lh">
            <span>{t('preview_latest')}</span>
            <span>{t('preview_see_all')}</span>
          </div>
          {INVOICES.map((row) => (
            <div key={row.no} className="lk-iv" data-preview-row="">
              <span className="lk-n">
                {row.no} · {row.name}
              </span>
              <span className={`lk-chip is-${row.status}`}>{t(`preview_status_${row.status}`)}</span>
              <span className="lk-amt">{row.amount}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
})
