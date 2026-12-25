'use client'

import { useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { DetailSection } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { Input } from '@/components/ui/input'
import { RowFailure } from '@/components/ui/row-failure'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { parseAmountInput } from '@/lib/money'
import { PAYMENTS_PAGE_PATH } from '@/lib/payments/orders/page-path'
import type { AskedEmployee } from '@/lib/salary/payment/earlier-pay'
import { formatDate } from '@/lib/utils'
import { formatRunAmount } from './types'
import type { EarlierPayState } from './use-earlier-pay'

/** The choice of an amount that is not among the likely ones: it is typed. */
const OTHER = 'other'

/**
 * What a correction has to ask, before it is paid, of the salaries on the runs
 * it replaces (lib/salary/payment/earlier-pay.ts): one row per employee whom
 * the bank payments have not paid all of it, with what is known, how much they
 * have got and what that leaves; one sentence naming the payments the bank has
 * not carried out yet, and one naming those it never answered about. Nothing is
 * shown for a run without any.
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
  const tc = useTranslations('common')
  const tb = useTranslations('bank_payments')
  const locale = useLocale() as ErrorLocale
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [typed, setTyped] = useState<{ employee_id: string; text: string } | null>(null)
  const amountField = useRef<HTMLInputElement>(null)

  if (!url) return null
  if (!data) return <RowFailure>{error?.message}</RowFailure>
  if (data.asked.length === 0 && data.open.length === 0) return null

  const { file_made_at, for_all } = data
  const unanswered = data.asked.filter((employee) => !employee.said)
  const openPays = [
    ['earlier_open', data.open.filter((pay) => !pay.answer_lost)],
    ['earlier_open_lost', data.open.filter((pay) => pay.answer_lost)],
  ] as const

  const save = async (employees: AskedEmployee[], amountOf: (employee: AskedEmployee) => number | null) => {
    setSaving(true)
    setFailure(null)
    try {
      const answers = employees.map((employee) => ({
        payments:
          employee.ended.length > 0
            ? employee.ended.map(({ payment_order_id, answered_at }) => ({ payment_order_id, answered_at }))
            : [{ employee_id: employee.employee_id, answered_at: employee.said?.at ?? null }],
        amount: amountOf(employee),
      }))
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file_made_at, answers }) })
      if (res.ok) {
        setTyped(null)
      } else {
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

  /** What to count, and what not, in how much the employee has got. */
  const known = ({ ended, by_bank, own, files }: AskedEmployee) => [
    ...ended.flatMap((pay) => [
      t(pay.refused ? 'earlier_refused' : pay.unconfirmed ? 'earlier_unconfirmed' : 'earlier_cancelled', {
        amount: formatRunAmount(pay.amount),
        date: formatDate(pay.ended_on),
      }),
      ...(pay.left_account_on ? [t('earlier_left_account', { amount: formatRunAmount(pay.amount), date: formatDate(pay.left_account_on) })] : []),
    ]),
    ...(by_bank > 0 ? [t('earlier_by_bank', { amount: formatRunAmount(by_bank) })] : []),
    ...(files.length > 0 ? [t('earlier_files', { count: files.length, dates: files.map((day) => formatDate(day)).join(', ') })] : []),
    ...(own ? [t('earlier_own', { amount: formatRunAmount(own.amount) })] : []),
  ]

  const outcome = ({ name, ended, own, by_file, left }: AskedEmployee): string | null => {
    if (left === null) return null
    if (left > 0) {
      const byHand = own ? 'earlier_left_by_hand' : data.pays_others ? 'earlier_left_pays_others' : null
      // Without a bank payment that ended, the correction may well be paid by hand: what it pays, not what is still to come.
      return [t(ended.length > 0 || own ? 'earlier_left' : 'earlier_pays', { amount: formatRunAmount(left) }), ...(byHand ? [t(byHand, { name })] : [])].join(' ')
    }
    if (left < 0) return t(own && !own.executed ? 'earlier_too_much_own' : 'earlier_too_much', { amount: formatRunAmount(-left) })
    if (file_made_at && by_file > 0) return t('earlier_by_file', { date: formatDate(file_made_at), amount: formatRunAmount(by_file) })
    return t('earlier_settled')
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
      {data.asked.length > 0 && (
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
            {data.asked.map((employee) => {
              const { employee_id, name, by_bank, said } = employee
              const text = typed?.employee_id === employee_id ? typed.text : null
              const amount = parseAmountInput(text)
              const choices = [...new Set([...employee.likely, ...(said ? [said.amount] : [])])].sort((a, b) => a - b)
              const nameOf = (choice: number) => (choice === 0 ? t('earlier_nothing') : formatRunAmount(choice))
              return (
                <li key={employee_id} className="py-1.5 text-sm">
                  <div className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-1">
                    <span className="min-w-0 flex-1 basis-60">
                      {name}
                      <span className="block text-xs text-muted-foreground">{known(employee).join(' ')}</span>
                    </span>
                    {canWrite ? (
                      <Select
                        value={text !== null ? OTHER : said ? String(said.amount) : ''}
                        onValueChange={(value) => {
                          setTyped(value === OTHER ? { employee_id, text: '' } : null)
                          if (value !== OTHER) void save([employee], () => Number(value))
                        }}
                        disabled={saving}
                      >
                        <SelectTrigger className="h-8 w-full text-sm sm:w-[220px]" aria-label={t('earlier_amount_label', { name })}>
                          <SelectValue placeholder={t('earlier_amount_placeholder')} />
                        </SelectTrigger>
                        <SelectContent
                          onCloseAutoFocus={(event) => {
                            // Back on the select, the first digit typed would pick a likely amount.
                            if (!amountField.current) return
                            event.preventDefault()
                            amountField.current.focus()
                          }}
                        >
                          {choices.map((choice) => (
                            <SelectItem key={choice} value={String(choice)}>
                              {nameOf(choice)}
                            </SelectItem>
                          ))}
                          <SelectItem value={OTHER}>{t('earlier_other')}</SelectItem>
                        </SelectContent>
                      </Select>
                    ) : (
                      <span className="w-full sm:w-auto">{said ? nameOf(said.amount) : t('earlier_not_answered')}</span>
                    )}
                  </div>
                  {text !== null && (
                    <form
                      className="mt-1 flex flex-wrap items-center gap-2 sm:justify-end"
                      onSubmit={(event) => {
                        event.preventDefault()
                        if (amount !== null) void save([employee], () => amount)
                      }}
                    >
                      {by_bank > 0 && <span className="w-full text-xs text-muted-foreground sm:w-auto">{t('earlier_least', { amount: formatRunAmount(by_bank) })}</span>}
                      <Input
                        ref={amountField}
                        inputMode="decimal"
                        value={text}
                        onChange={(event) => setTyped({ employee_id, text: event.target.value })}
                        aria-label={t('earlier_amount_label', { name })}
                        className="h-8 w-32 text-right tabular-nums"
                      />
                      <Button type="submit" size="toolbar" disabled={saving || amount === null || amount < by_bank}>
                        {tc('save')}
                      </Button>
                    </form>
                  )}
                  {text === null && employee.left !== null && <p className="mt-1 text-sm">{outcome(employee)}</p>}
                </li>
              )
            })}
          </ul>
          {canWrite && unanswered.length > 1 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {for_all && (
                <Button variant="outline" disabled={saving} onClick={() => void save(unanswered, (employee) => employee[for_all])}>
                  {t(for_all === 'whole' ? 'earlier_all_whole' : 'earlier_all_paid')}
                </Button>
              )}
              {unanswered.every(({ by_bank }) => by_bank === 0) && (
                <Button variant="outline" disabled={saving} onClick={() => void save(unanswered, () => 0)}>
                  {t('earlier_none_paid')}
                </Button>
              )}
            </div>
          )}
          {canWrite && unanswered.some(({ whole, by_bank }) => whole > by_bank) && <p className="mt-2 text-sm text-muted-foreground">{t('earlier_note')}</p>}
          <RowFailure className="mt-1">{failure}</RowFailure>
        </DetailSection>
      )}
    </>
  )
}
