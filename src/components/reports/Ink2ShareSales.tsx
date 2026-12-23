'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { formatWholeKronor } from '@/components/reports/DeclarationRutaRow'
import { Ink2ConfirmedFigures } from '@/components/reports/Ink2ConfirmedFigures'
import {
  SHARE_SALE_ANSWER_RULES,
  SHARE_SALE_ANSWERS,
  SHARE_SALE_DEFINITIONS,
  type ShareSaleAnswer,
} from '@/lib/reports/ink2/share-sale-answers'
import type { Ink2ShareSales as Ink2ShareSalesData } from '@/lib/reports/ink2/share-sales'

/**
 * INK2S 4.7: each verifikat that books a result on a share-sale account, and
 * the company's answer to what was sold, with Skatteverket's definitions.
 * Nothing is preselected: Accounted never decides whether shares are
 * näringsbetingade or kapitalplacering. Then 4.7 e and f to confirm when a
 * sale is taxed. Skatteverket's texts stay Swedish; the chrome follows the
 * user's language.
 */
export function Ink2ShareSales({
  periodId,
  shareSales,
  onSaved,
  onUnsavedChange,
}: {
  periodId: string
  shareSales: Ink2ShareSalesData
  onSaved: () => void
  /** Told whether an answer or an amount here is not saved, so that the page does not send the return without it. A stable function. */
  onUnsavedChange?: (unsaved: boolean) => void
}) {
  const t = useTranslations('reports')
  const locale = useLocale() as ErrorLocale
  const { canWrite } = useCanWrite()
  const [drafts, setDrafts] = useState<Record<string, ShareSaleAnswer>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [figuresUnsaved, setFiguresUnsaved] = useState(false)

  const changed = shareSales.sales.filter((sale) => drafts[sale.entryId] && drafts[sale.entryId] !== sale.answer)
  const unsaved = changed.length > 0 || figuresUnsaved
  useEffect(() => {
    onUnsavedChange?.(unsaved)
    return () => onUnsavedChange?.(false)
  }, [unsaved, onUnsavedChange])

  if (shareSales.sales.length === 0) return null

  const answerOf = (entryId: string, saved: ShareSaleAnswer | null) => drafts[entryId] ?? saved ?? undefined
  const unanswered = shareSales.sales.filter((sale) => answerOf(sale.entryId, sale.answer) === undefined)

  function setAllUnanswered(answer: ShareSaleAnswer) {
    setDrafts((prev) => {
      const next = { ...prev }
      for (const sale of shareSales.sales) {
        if (answerOf(sale.entryId, sale.answer) === undefined) next[sale.entryId] = answer
      }
      return next
    })
  }

  async function save() {
    setSaving(true)
    setError(null)
    try {
      // A patch: only the sales answered here are set, every other saved value stays.
      const res = await fetch(`/api/reports/ink2/inputs?period_id=${periodId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ share_sales: Object.fromEntries(changed.map((sale) => [sale.entryId, drafts[sale.entryId]])) }),
      })
      if (!res.ok) {
        const json = await res.json().catch(() => null)
        setError(getErrorMessage(json?.error ?? json, { locale, fallback: t('ink2_shares_failed') }))
        return
      }
      setDrafts({})
      onSaved()
    } catch {
      // No answer: the picked answers stay on screen to save again.
      setError(t('ink2_shares_failed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-3">
      <p className="font-medium text-foreground">{t('ink2_shares_title')}</p>
      <p>{t('ink2_shares_intro')}</p>
      <details className="rounded-md border p-3">
        <summary className="cursor-pointer text-foreground">{t('ink2_shares_definitions')}</summary>
        <div className="mt-2 space-y-2">
          <p>{SHARE_SALE_DEFINITIONS}</p>
          {SHARE_SALE_ANSWERS.map((answer) => (
            <p key={answer}>
              <span className="text-foreground">{t(`ink2_shares_answer_${answer}`)}: </span>
              {SHARE_SALE_ANSWER_RULES[answer]}
            </p>
          ))}
        </div>
      </details>
      <div className="space-y-2">
        {shareSales.sales.map((sale) => (
          <div key={sale.entryId} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border p-3">
            <div className="min-w-48 flex-1">
              <p className="text-foreground">
                {sale.voucher ? t('ink2_shares_voucher', { voucher: sale.voucher, date: sale.date }) : sale.date}
                {sale.description && `: ${sale.description}`}
              </p>
              <p>
                {t('ink2_shares_accounts', { accounts: sale.accounts.join(', ') })},{' '}
                {sale.result > 0
                  ? t('ink2_shares_gain', { amount: formatWholeKronor(sale.result) })
                  : t('ink2_shares_loss', { amount: formatWholeKronor(-sale.result) })}
              </p>
            </div>
            <Select
              value={answerOf(sale.entryId, sale.answer)}
              onValueChange={(value) => setDrafts((prev) => ({ ...prev, [sale.entryId]: value as ShareSaleAnswer }))}
              disabled={!canWrite || saving}
            >
              <SelectTrigger className="w-full sm:w-96" aria-label={t('ink2_shares_col_answer')}>
                <SelectValue placeholder={t('ink2_shares_choose')} />
              </SelectTrigger>
              <SelectContent>
                {SHARE_SALE_ANSWERS.map((answer) => (
                  <SelectItem key={answer} value={answer}>
                    {t(`ink2_shares_answer_${answer}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {unanswered.length > 0 && shareSales.sales.length > 1 && (
          <Select onValueChange={(value) => setAllUnanswered(value as ShareSaleAnswer)} disabled={!canWrite || saving}>
            <SelectTrigger className="w-full sm:w-96" aria-label={t('ink2_shares_set_all')}>
              <SelectValue placeholder={t('ink2_shares_set_all')} />
            </SelectTrigger>
            <SelectContent>
              {SHARE_SALE_ANSWERS.map((answer) => (
                <SelectItem key={answer} value={answer}>
                  {t(`ink2_shares_answer_${answer}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <Button type="button" size="toolbar" disabled={!canWrite || saving || changed.length === 0} onClick={() => void save()}>
          {t('ink2_shares_save')}
        </Button>
        {unanswered.length > 0 && <span>{t('ink2_shares_unanswered', { count: unanswered.length })}</span>}
      </div>
      <RowFailure>{error}</RowFailure>
      {shareSales.figures.length > 0 && (
        <Ink2ConfirmedFigures
          periodId={periodId}
          figures={shareSales.figures}
          onSaved={onSaved}
          onUnsavedChange={setFiguresUnsaved}
          title={t('ink2_shares_figures_title')}
          intro={t('ink2_shares_figures_intro')}
          unconfirmedNote={t('ink2_shares_figures_unconfirmed')}
        />
      )}
    </div>
  )
}
