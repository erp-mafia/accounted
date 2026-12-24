'use client'

import { useState } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { DetailSection } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { RowFailure } from '@/components/ui/row-failure'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { PAYMENTS_PAGE_PATH } from '@/lib/payments/orders/page-path'
import type { CorrectionEarlierPay, EndedEarlierPay } from '@/lib/salary/payment/earlier-pay'
import type { EarlierPayAnswer } from '@/lib/salary/payment/payable'
import { formatDate } from '@/lib/utils'
import { formatRunAmount, type RunDetail } from './types'

const ANSWER_LABEL: Record<EarlierPayAnswer, string> = {
  paid_elsewhere: 'earlier_answer_paid',
  not_paid: 'earlier_answer_not_paid',
}

/**
 * What a correction has to ask, before it is paid, of the salaries on the runs
 * it replaces (lib/salary/payment/earlier-pay.ts): one row per salary whose
 * bank payment ended without paying it, with what is known and whether it is
 * paid, and one sentence naming the payments the bank has not carried out yet.
 * Nothing is shown for a run without either.
 */
export function RunEarlierPay({ run, canWrite }: { run: RunDetail; canWrite: boolean }) {
  const t = useTranslations('salary_correction_payment')
  const tb = useTranslations('bank_payments')
  const locale = useLocale() as ErrorLocale
  const { mutate: mutateOthers } = useSWRConfig()
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const payments = `/api/salary/runs/${encodeURIComponent(run.id)}/payment/`
  const url = `${payments}earlier-pay`
  const asks = Boolean(run.corrects_run_id) && run.status !== 'corrected'
  const { data, error, mutate } = useSWR<CorrectionEarlierPay, Error>(asks ? url : null, async (key: string) => {
    const res = await fetch(key)
    const json = await res.json().catch(() => null)
    if (!res.ok) throw new Error(getErrorMessage(json, { context: 'salary', statusCode: res.status, locale }))
    return (json as { data: CorrectionEarlierPay }).data
  })

  if (!asks) return null
  if (!data) return <RowFailure>{error?.message}</RowFailure>
  if (data.ended.length === 0 && data.open.length === 0) return null

  const unanswered = data.ended.filter((pay) => pay.answer === null)

  async function save(pays: EndedEarlierPay[], answer: EarlierPayAnswer) {
    setSaving(true)
    setFailure(null)
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payment_order_ids: pays.map((pay) => pay.payment_order_id), paid: answer === 'paid_elsewhere' }),
      })
      if (!res.ok) {
        const result = await res.json().catch(() => ({}))
        setFailure(getErrorMessage(result, { context: 'salary', statusCode: res.status, locale }))
      }
      // The answer decides what the payment file and its list pay; a refusal means the page is behind.
      await Promise.all([mutate(), mutateOthers((key) => typeof key === 'string' && key !== url && key.startsWith(payments))])
    } catch (err) {
      setFailure(getErrorMessage(err, { context: 'salary', locale }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      {data.open.length > 0 && (
        <AttnLine action={{ label: tb('open_payments_page'), href: PAYMENTS_PAGE_PATH }}>
          {t('earlier_open', {
            count: data.open.length,
            list: data.open.map((pay) => `${pay.name} (${formatRunAmount(pay.amount)})`).join(', '),
          })}
        </AttnLine>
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
                  <Select value={pay.answer ?? ''} onValueChange={(value) => void save([pay], value as EarlierPayAnswer)} disabled={saving}>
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
              <Button variant="outline" disabled={saving} onClick={() => void save(unanswered, 'paid_elsewhere')}>
                {t('earlier_all_paid')}
              </Button>
              <Button variant="outline" disabled={saving} onClick={() => void save(unanswered, 'not_paid')}>
                {t('earlier_none_paid')}
              </Button>
            </div>
          )}
          {canWrite && unanswered.length > 0 && <p className="mt-2 text-sm text-muted-foreground">{t('earlier_note')}</p>}
          <RowFailure className="mt-1">{failure}</RowFailure>
        </DetailSection>
      )}
    </>
  )
}
