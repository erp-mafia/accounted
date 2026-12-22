'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { Input } from '@/components/ui/input'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { formatWholeKronor } from '@/components/reports/DeclarationRutaRow'
import type { Ink2ConfirmedFigure } from '@/lib/reports/ink2/confirmed-figures'

/**
 * The INK2S figures the user confirms or changes (4.21 Pensionskostnader):
 * Skatteverket's label and wording, the proposal from the books, and the
 * amount saved in the period's INK2 inputs. The file carries only a saved
 * amount. Labels and guidance are Skatteverket's and stay Swedish; the
 * chrome follows the user's language.
 */
export function Ink2ConfirmedFigures({
  periodId,
  figures,
  onSaved,
  onUnsavedChange,
  title,
  intro,
  unconfirmedNote,
}: {
  periodId: string
  figures: Ink2ConfirmedFigure[]
  onSaved: () => void
  /** Told whether an amount is typed and not saved, so that the page does not send the return without it. A stable function. */
  onUnsavedChange?: (unsaved: boolean) => void
  /** Overrides for a group whose file waits for the figures (4.7 e and f): its own heading and notes. */
  title?: string
  intro?: string
  unconfirmedNote?: string
}) {
  const t = useTranslations('reports')
  const locale = useLocale() as ErrorLocale
  const { canWrite } = useCanWrite()
  const [drafts, setDrafts] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const savedAmount = (figure: Ink2ConfirmedFigure) => figure.confirmed ?? figure.proposal
  /** What the field holds, without the spaces between thousands. */
  const typed = (figure: Ink2ConfirmedFigure) => (drafts[figure.code] ?? String(savedAmount(figure) ?? '')).replace(/\s/g, '')
  const unsaved = figures.some((figure) => (typed(figure) === '' ? null : Number(typed(figure))) !== savedAmount(figure))
  useEffect(() => {
    onUnsavedChange?.(unsaved)
    return () => onUnsavedChange?.(false)
  }, [unsaved, onUnsavedChange])

  if (figures.length === 0) return null

  const list = (names: readonly string[]) => new Intl.ListFormat(locale, { type: 'conjunction' }).format(names)

  /** What the proposal is read from: the tax plans of the assets named, or the accounts. */
  function source(figure: Ink2ConfirmedFigure): string | null {
    if (figure.assets.length > 0) {
      return t('ink2_confirm_from_plans', { count: figure.assets.length, names: list(figure.assets) })
    }
    return figure.accounts.length > 0 ? figure.accounts.join(', ') : null
  }

  async function save(figure: Ink2ConfirmedFigure) {
    const raw = typed(figure)
    const amount = Number(raw)
    if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(amount)) {
      setError(t('ink2_confirm_whole_kronor'))
      return
    }
    setSaving(figure.code)
    setError(null)
    try {
      // A patch: only this figure's code is set, every other saved value stays.
      const res = await fetch(`/api/reports/ink2/inputs?period_id=${periodId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ field_values: { [figure.code]: amount } }),
      })
      if (!res.ok) {
        const json = await res.json().catch(() => null)
        setError(getErrorMessage(json?.error ?? json, { locale, fallback: t('ink2_confirm_failed') }))
        return
      }
      onSaved()
    } catch {
      // No answer: said where the figure is, with the typed amount kept.
      setError(t('ink2_confirm_failed'))
    } finally {
      setSaving(null)
    }
  }

  return (
    <div className="space-y-3">
      <p className="font-medium text-foreground">{title ?? t('ink2_confirm_title')}</p>
      <p>{intro ?? t('ink2_confirm_intro')}</p>
      {figures.map((figure) => (
        <div key={figure.code} className="space-y-2 rounded-md border p-3">
          <p className="text-foreground">
            {figure.ruta} {figure.label}
          </p>
          <p>{figure.guidance}</p>
          {figure.proposal === null ? (
            // Entered, not proposed: the books cannot show it (1.16 gåva).
            <p>{t('ink2_confirm_entered')}</p>
          ) : (
            <p>
              {t('ink2_confirm_proposal', { amount: formatWholeKronor(figure.proposal) })}
              {source(figure) && ` (${source(figure)})`}
            </p>
          )}
          {figure.withoutPlan.length > 0 && (
            <p>
              {t('ink2_confirm_without_plan', { count: figure.withoutPlan.length, names: list(figure.withoutPlan) })}
            </p>
          )}
          <div
            className="flex items-center gap-2"
            // An emptied field is no amount to save: the one that applies comes
            // back, but not on the way to the button, which would confirm it.
            onBlur={({ currentTarget, relatedTarget }) => {
              if (typed(figure) !== '' || currentTarget.contains(relatedTarget)) return
              setDrafts((prev) => ({ ...prev, [figure.code]: undefined }))
            }}
          >
            <Input
              inputMode="numeric"
              className="w-40 tabular-nums"
              aria-label={`${figure.ruta} ${figure.label}`}
              value={drafts[figure.code] ?? String(savedAmount(figure) ?? '')}
              disabled={!canWrite || saving !== null}
              onChange={(event) => setDrafts((prev) => ({ ...prev, [figure.code]: event.target.value }))}
            />
            <Button
              type="button"
              size="toolbar"
              disabled={!canWrite || saving !== null}
              // Safari gives a clicked button no focus, so the field would be
              // left for nothing: a click leaves the focus where it is.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void save(figure)}
            >
              {figure.confirmed === null ? t('ink2_confirm_save') : t('ink2_confirm_update')}
            </Button>
          </div>
          <p>
            {figure.confirmed === null
              ? (unconfirmedNote ?? t('ink2_confirm_unconfirmed'))
              : t('ink2_confirm_confirmed', { amount: formatWholeKronor(figure.confirmed) })}
          </p>
        </div>
      ))}
      <RowFailure>{error}</RowFailure>
    </div>
  )
}
