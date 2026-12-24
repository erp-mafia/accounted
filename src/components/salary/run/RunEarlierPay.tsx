'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { DetailSection } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { RowFailure } from '@/components/ui/row-failure'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { PAYMENTS_PAGE_PATH } from '@/lib/payments/orders/page-path'
import type { EarlierPayAnswer } from '@/lib/payments/orders/status'
import type { EndedEarlierPay } from '@/lib/salary/payment/earlier-pay'
import { formatDate } from '@/lib/utils'
import { formatRunAmount } from './types'
import type { EarlierPayState } from './use-earlier-pay'

const ANSWER_LABEL: Record<EarlierPayAnswer, string> = {
  paid_elsewhere: 'earlier_answer_paid',
  not_paid: 'earlier_answer_not_paid',
}

/**
 * What a correction has to ask, before it is paid, of the salaries on the runs
 * it replaces (lib/salary/payment/earlier-pay.ts): one row per salary whose
 * bank payment ended without paying it, with what is known and whether it is
 * paid; one sentence naming the payments the bank has not carried out yet, and
 * one naming those it never answered about. Nothing is shown for a run without
 * any.
 */
export function RunEarlierPay({
  earlier: { url, data, error, reload },
  canWrite,
  onAnswered,
}: {
  earlier: EarlierPayState
  canWrite: boolean
  /** After an answer, or a refusal of one: the run may have moved to paid, or the page is behind. */
  onAnswered: () => void
}) {
  const t = useTranslations('salary_correction_payment')
  const tb = useTranslations('bank_payments')
  const locale = useLocale() as ErrorLocale
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  if (!url) return null
  if (!data) return <RowFailure>{error?.message}</RowFailure>
  if (data.ended.length === 0 && data.open.length === 0) return null

  const unanswered = data.ended.filter((pay) => pay.answer === null)
  const openPays = [
    ['earlier_open', data.open.filter((pay) => !pay.answer_lost)],
    ['earlier_open_lost', data.open.filter((pay) => pay.answer_lost)],
  ] as const

  async function save(answersAt: string, pays: EndedEarlierPay[], answer: EarlierPayAnswer) {
    setSaving(true)
    setFailure(null)
    try {
      const res = await fetch(answersAt, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payment_order_ids: pays.map((pay) => pay.payment_order_id), paid: answer === 'paid_elsewhere' }),
      })
      if (!res.ok) {
        const result = await res.json().catch(() => ({}))
        setFailure(getErrorMessage(result, { context: 'salary', statusCode: res.status, locale }))
      }
      onAnswered()
      await reload()
    } catch (err) {
      setFailure(getErrorMessage(err, { context: 'salary', locale }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      {openPays.map(
        ([sentence, pays]) =>
          pays.length > 0 && (
            <AttnLine key={sentence} action={{ label: tb('open_payments_page'), href: PAYMENTS_PAGE_PATH }}>
              {t(sentence, { count: pays.length, list: pays.map((pay) => `${pay.name} (${formatRunAmount(pay.amount)})`).join(', ') })}
            </AttnLine>
          ),
      )}
      {data.ended.length > 0 && (
        <DetailSection
          kicker={t('earlier_title')}
          help={
            <HelpPopover>
              <p>{t('earlier_help_known')}</p>
              <p className="mt-2">{t('earlier_help_answer')}</p>
            </HelpPopover>
          }
        >
          <ul>
            {data.ended.map((pay) => (
              <li key={pay.payment_order_id} className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-1 py-1.5 text-sm">
                <span className="min-w-0 flex-1">
                  {pay.name}
                  <span className="block text-xs text-muted-foreground">
                    {t(pay.refused ? 'earlier_refused' : 'earlier_cancelled', { date: formatDate(pay.ended_on) })}
                    {pay.left_account_on &&
                      ` ${t('earlier_left_account', { amount: formatRunAmount(pay.amount), date: formatDate(pay.left_account_on) })}`}
                  </span>
                </span>
                <span className="tabular-nums">{formatRunAmount(pay.amount)}</span>
                {canWrite ? (
                  <Select value={pay.answer ?? ''} onValueChange={(value) => void save(url, [pay], value as EarlierPayAnswer)} disabled={saving}>
                    <SelectTrigger className="h-8 w-full text-sm sm:w-[260px]" aria-label={t('earlier_answer_label', { name: pay.name })}>
                      <SelectValue placeholder={t('earlier_answer_placeholder')} />
                    </SelectTrigger>
                    <SelectContent>
                      {(Object.keys(ANSWER_LABEL) as EarlierPayAnswer[]).map((answer) => (
                        <SelectItem key={answer} value={answer}>
                          {t(ANSWER_LABEL[answer])}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <span className="w-full sm:w-auto">{t(pay.answer ? ANSWER_LABEL[pay.answer] : 'earlier_not_answered')}</span>
                )}
              </li>
            ))}
          </ul>
          {canWrite && unanswered.length > 1 && (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button variant="outline" disabled={saving} onClick={() => void save(url, unanswered, 'paid_elsewhere')}>
                {t('earlier_all_paid')}
              </Button>
              <Button variant="outline" disabled={saving} onClick={() => void save(url, unanswered, 'not_paid')}>
                {t('earlier_none_paid')}
              </Button>
            </div>
          )}
          {canWrite && unanswered.length > 0 && (
            <p className="mt-2 text-sm text-muted-foreground">
              {t('earlier_note')}
              {unanswered.some((pay) => pay.corrected_since) && ` ${t('earlier_note_corrected_since')}`}
            </p>
          )}
          <RowFailure className="mt-1">{failure}</RowFailure>
        </DetailSection>
      )}
    </>
  )
}
