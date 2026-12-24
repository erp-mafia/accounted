'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ClipboardDocumentCheckIcon } from '@/components/icons'
import { FiscalYearLink } from '@/components/common/FiscalYearLink'
import { Checkbox } from '@/components/ui/checkbox'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { QUIET_LINK_CLASS, HOVER_REVEAL_CLASS } from '@/components/ui/dry-table'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { cn, formatDate } from '@/lib/utils'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import type { BokslutChecklist as Checklist, ChecklistGroup, ChecklistItem, ChecklistState } from '@/lib/bokslut/checklist'

/**
 * The bokslut checklist on the wizard's Kontroll step: every closing step
 * grouped as the work goes, the system-judged ones read-only with their
 * computed state, the manual ones ticked here and stored per period
 * (bokslut_checklist_items). Any step can be marked not applicable.
 */

const GROUP_ORDER: ChecklistGroup[] = ['avstamning', 'periodisering', 'vardering', 'dispositioner', 'kontroll', 'rapportering']

interface BokslutChecklistProps {
  periodId: string
}

export function BokslutChecklist({ periodId }: BokslutChecklistProps) {
  const t = useTranslations('bokslut_checklist')
  const { canWrite, lockedTitle } = useViewerLock()
  const locale = useLocale()
  const [checklist, setChecklist] = useState<Checklist | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  // A tick that could not be saved says so under its item (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const base = `/api/bookkeeping/fiscal-periods/${periodId}/bokslut-checklist`

  const load = useCallback(async () => {
    try {
      const res = await fetch(base)
      if (!res.ok) {
        setFailed(true)
        return
      }
      const json = await res.json()
      setChecklist(json.data as Checklist)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [base])

  useEffect(() => {
    void load()
  }, [load])

  async function set(item: ChecklistItem, state: ChecklistState) {
    clearRowFailure()
    setBusy(item.key)
    try {
      const res = await fetch(base, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ item_key: item.key, state }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        failRow(item.key, `${t('save_failed')}: ${getUserErrorMessage(json, { statusCode: res.status })}`)
        return
      }
      setChecklist(json.data as Checklist)
    } finally {
      setBusy(null)
    }
  }

  if (failed && !checklist) return <LoadError title={t('load_failed')} onRetry={() => void load()} />
  if (!checklist) {
    return (
      <LateReveal className="space-y-2">
        <Skeleton className="h-4 w-1/3" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-2/3" />
      </LateReveal>
    )
  }

  const label = (item: ChecklistItem) => (locale === 'en' ? item.label_en : item.label_sv)

  return (
    <section>
      <div className="mb-1 flex items-center gap-2 px-1">
        <ClipboardDocumentCheckIcon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        <h3 className="font-sans text-xs font-medium text-muted-foreground">{t('heading')}</h3>
        <span className="text-xs tabular-nums text-muted-foreground" data-ph-mask>
          {t('progress', { done: checklist.summary.done + checklist.summary.not_applicable, total: checklist.summary.total })}
        </span>
        <div className="h-px flex-1 bg-border/60" />
      </div>
      {GROUP_ORDER.map((group) => {
        const items = checklist.items.filter((i) => i.group === group)
        if (items.length === 0) return null
        return (
          <div key={group} className="px-1 pt-2">
            <p className="text-xs font-medium text-muted-foreground">{t(`group_${group}`)}</p>
            <ul>
              {items.map((item) => {
                const done = item.effective_state === 'done'
                const na = item.effective_state === 'not_applicable'
                // Auto items are judged by the system; the stored override
                // (typically "ej tillämpligt") is the only thing to toggle.
                const toggleable = !item.auto || item.stored_state != null
                return (
                  <li
                    key={item.key}
                    className="group flex flex-wrap items-start gap-x-3 gap-y-1 border-b-hairline py-2.5 text-[13px] leading-5 last:border-b-0"
                  >
                    <Checkbox
                      checked={done}
                      disabled={!canWrite || busy !== null || na || (item.auto && item.stored_state == null)}
                      title={lockedTitle}
                      onCheckedChange={(v) => void set(item, v === true ? 'done' : 'open')}
                      aria-label={label(item)}
                      className="mt-0.5"
                    />
                    <span className={cn('min-w-0 flex-1', na && 'text-muted-foreground line-through')}>
                      {label(item)}
                      {item.auto && item.stored_state == null && (
                        <span className="ml-1.5 rounded-md bg-muted px-1.5 py-px text-xs text-muted-foreground no-underline">
                          {t('auto_chip')}
                        </span>
                      )}
                      {item.done_at && !item.auto && (
                        <span className="ml-1.5 text-xs text-muted-foreground">{t('done_at', { date: formatDate(item.done_at) })}</span>
                      )}
                    </span>
                    <span className="flex shrink-0 items-center gap-3">
                      {item.href && !done && !na && (
                        <FiscalYearLink periodId={periodId} href={item.href} className={QUIET_LINK_CLASS}>
                          {t('open')}
                        </FiscalYearLink>
                      )}
                      {na ? (
                        <button type="button" onClick={() => void set(item, 'open')} disabled={!canWrite || busy !== null} title={lockedTitle} className={QUIET_LINK_CLASS}>
                          {t('reopen')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void set(item, 'not_applicable')}
                          disabled={!canWrite || busy !== null}
                          title={lockedTitle}
                          className={cn(QUIET_LINK_CLASS, HOVER_REVEAL_CLASS)}
                        >
                          {t('not_applicable')}
                        </button>
                      )}
                      {toggleable && item.auto && item.stored_state != null && !na && (
                        <button type="button" onClick={() => void set(item, 'open')} disabled={!canWrite || busy !== null} title={lockedTitle} className={cn(QUIET_LINK_CLASS, HOVER_REVEAL_CLASS)}>
                          {t('use_auto')}
                        </button>
                      )}
                    </span>
                    <RowFailure className="basis-full pl-7">{failureFor(item.key)}</RowFailure>
                  </li>
                )
              })}
            </ul>
          </div>
        )
      })}
    </section>
  )
}
