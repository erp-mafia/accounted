'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { Input } from '@/components/ui/input'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { HelpPopover } from '@/components/ui/help-popover'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { formatWholeKronor, RutaCode } from '@/components/reports/DeclarationRutaRow'
import { DeclarationSection } from '@/components/reports/declaration-parts'
import { awaitsConfirmation, booksGiveAnother, confirmFigurePatch, type Ink2ConfirmedFigure } from '@/lib/reports/ink2/confirmed-figures'

/**
 * The INK2S figures the user confirms or changes (4.21 Pensionskostnader):
 * one row each, Skatteverket's label with its wording behind a "?", what the
 * books give, and the amount saved in the period's INK2 inputs. The file
 * carries only a saved amount. Labels and guidance are Skatteverket's and
 * stay Swedish; the chrome follows the user's language.
 */
export function Ink2ConfirmedFigures({
  periodId,
  figures,
  onSaved,
  onUnsavedChange,
  title,
  intro,
  unconfirmedNote,
  notes,
}: {
  periodId: string
  figures: Ink2ConfirmedFigure[]
  onSaved: () => void
  /** Told whether an amount is typed and not saved, so that the page does not send the return without it. A stable function. */
  onUnsavedChange?: (unsaved: boolean) => void
  /** Overrides for a group whose file waits for the figures (4.7 e and f): its own heading, help and note. */
  title?: string
  intro?: string
  unconfirmedNote?: string
  /** Overrides what a figure entered by the person says before and after it is saved: the bokslut's gåva row says what it does to the tax. */
  notes?: { entered: string; confirmed: string }
}) {
  const t = useTranslations('reports')
  const locale = useLocale() as ErrorLocale
  const { canWrite } = useCanWrite()
  const [drafts, setDrafts] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  /** An amount is typed for the bookings behind the figure: when they are others, the field shows what the books give. */
  const draftKey = ({ code, basis = '' }: Ink2ConfirmedFigure) => `${code} ${basis}`
  const savedAmount = (figure: Ink2ConfirmedFigure) => figure.confirmed ?? figure.proposal
  /** What the field holds, without the spaces between thousands. */
  const typed = (figure: Ink2ConfirmedFigure) => (drafts[draftKey(figure)] ?? String(savedAmount(figure) ?? '')).replace(/\s/g, '')
  /** The field holds another amount than the one that applies. */
  const changed = (figure: Ink2ConfirmedFigure) => (typed(figure) === '' ? null : Number(typed(figure))) !== savedAmount(figure)
  const unsaved = figures.some(changed)
  useEffect(() => {
    onUnsavedChange?.(unsaved)
    return () => onUnsavedChange?.(false)
  }, [unsaved, onUnsavedChange])

  if (figures.length === 0) return null

  const list = (names: readonly string[]) => new Intl.ListFormat(locale, { type: 'conjunction' }).format(names)
  // One filled button: the amount just typed, else the first figure that waits for the person's word.
  const primary = (figures.find(changed) ?? figures.find(awaitsConfirmation))?.code ?? null

  /** What the books give, and what it is read from: the tax plans of the assets named, or the accounts. */
  function proposal(figure: Ink2ConfirmedFigure): string {
    // Entered, not proposed: the books cannot show it (1.16 gåva).
    if (figure.proposal === null) return notes?.entered ?? t('ink2_confirm_entered')
    const amount = formatWholeKronor(figure.proposal)
    if (figure.assets.length > 0) {
      return t('ink2_confirm_proposal_plans', { amount, count: figure.assets.length, names: list(figure.assets) })
    }
    if (figure.accounts.length > 0) {
      return t('ink2_confirm_proposal_accounts', { amount, count: figure.accounts.length, accounts: figure.accounts.join(', ') })
    }
    return t('ink2_confirm_proposal', { amount })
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
        body: JSON.stringify(confirmFigurePatch(figure, amount)),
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
    <DeclarationSection title={title ?? t('ink2_confirm_title')} help={intro ?? t('ink2_confirm_intro')}>
      <div className="text-[13px]">
        {figures.map((figure) => {
          const confirmedAsShown = figure.confirmed !== null && !changed(figure)
          return (
            <div key={figure.code} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b-hairline py-3 last:border-0">
              <div className="min-w-56 flex-1 space-y-0.5">
                <div className="flex items-center gap-1.5">
                  {figure.ruta && <RutaCode code={figure.ruta} />}
                  <span>{figure.label}</span>
                  <HelpPopover>{figure.guidance}</HelpPopover>
                </div>
                {confirmedAsShown && (
                  <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <StatusGlyph tone="ok" />
                    {notes?.confirmed ?? t('ink2_confirm_confirmed', { amount: formatWholeKronor(figure.confirmed ?? 0) })}
                  </p>
                )}
                {(!confirmedAsShown || booksGiveAnother(figure)) && (
                  <p className="text-xs text-muted-foreground">{proposal(figure)}</p>
                )}
                {figure.withoutPlan.length > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {t('ink2_confirm_without_plan', { count: figure.withoutPlan.length, names: list(figure.withoutPlan) })}
                  </p>
                )}
                {figure.confirmed === null && unconfirmedNote && <p className="text-xs text-muted-foreground">{unconfirmedNote}</p>}
              </div>
              <div
                className="flex items-center gap-2"
                // An emptied field is no amount to save: the one that applies comes
                // back, but not on the way to the button, which would confirm it.
                onBlur={({ currentTarget, relatedTarget }) => {
                  if (typed(figure) !== '' || currentTarget.contains(relatedTarget)) return
                  setDrafts((prev) => ({ ...prev, [draftKey(figure)]: undefined }))
                }}
              >
                <Input
                  inputMode="numeric"
                  className="w-32 text-right tabular-nums"
                  aria-label={`${figure.ruta} ${figure.label}`.trim()}
                  value={drafts[draftKey(figure)] ?? String(savedAmount(figure) ?? '')}
                  disabled={!canWrite || saving !== null}
                  onChange={(event) => setDrafts((prev) => ({ ...prev, [draftKey(figure)]: event.target.value }))}
                />
                {!confirmedAsShown && (
                  <Button
                    type="button"
                    variant={figure.code === primary ? 'default' : 'outline'}
                    loading={saving === figure.code}
                    disabled={!canWrite || saving !== null}
                    // Safari gives a clicked button no focus, so the field would be
                    // left for nothing: a click leaves the focus where it is.
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void save(figure)}
                  >
                    {figure.confirmed === null ? t('ink2_confirm_save') : t('ink2_confirm_update')}
                  </Button>
                )}
              </div>
            </div>
          )
        })}
      </div>
      <RowFailure>{error}</RowFailure>
    </DeclarationSection>
  )
}
