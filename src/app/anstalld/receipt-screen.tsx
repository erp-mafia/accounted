'use client'

import { useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DoneChip } from '@/components/ui/done-chip'
import { PhotoIcon } from '@/components/icons'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { parseDecimalInput } from '@/lib/money'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { BottomBar, PHONE_BUTTON, PHONE_FIELD, PHONE_LEAD, PHONE_TEXT, PhoneNotice, QuietRow } from './phone'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { dayInWords } from './days'
import { answerReceipt, claimMoneyWords, paidByCompanyCard, readingNow, shownAmount, withdrawReceipt, type ExpenseReport } from './receipts'

/**
 * One receipt, from the moment its picture is taken: on its way, sent and
 * being read, read (with what the reading found), and the one question its
 * report may need. The picture is the whole report: it is sent before this
 * screen asks anything, so closing the page loses nothing, and a question
 * that is not answered here waits on the start page.
 */
export function ReceiptScreen({
  employmentId,
  company,
  report,
  file,
  sending,
  refusal,
  note,
  earlierAnswers,
  onReport,
  onRetake,
  onWithdrawn,
  onNext,
  onDone,
  onLater,
}: {
  employmentId: string
  company: string
  /** The report as the server last answered it; null while the receipt is on its way, or was refused. */
  report: ExpenseReport | null
  /** The picture just taken, for the small picture beside the figures; null for a report opened from the list. */
  file: File | null
  sending: boolean
  /** Why the receipt was not taken, in the reader's language. */
  refusal: string | null
  /** Something the person should know about this receipt (the old picture of a retake that could not be taken away). */
  note?: string | null
  /** What this person answered before, newest first: one press gives the same answer again. */
  earlierAnswers: string[]
  /** The report after an answer, as the server gave it back. */
  onReport: (report: ExpenseReport) => void
  /** A new picture for a receipt that could not be read, or that the employer sent back. */
  onRetake: (file: File) => void
  onWithdrawn: () => void
  /** Take the next receipt. */
  onNext: () => void
  onDone: () => void
  /** Leave a question for later: it waits on the start page. */
  onLater: () => void
}) {
  const t = useTranslations('employee_page')
  const locale = useLocale() as ErrorLocale
  const retakeInput = useRef<HTMLInputElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [drawn, setDrawn] = useState(false)
  const [answer, setAnswer] = useState('')
  const [amountOpen, setAmountOpen] = useState(false)
  const [amount, setAmount] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  // The picture just taken, drawn small from the file itself: the person sees
  // it is the right receipt. A file the browser cannot draw (a PDF) shows as a mark.
  useEffect(() => {
    setDrawn(false)
    if (!file || !file.type.startsWith('image/')) return
    let stale = false
    void createImageBitmap(file, { resizeWidth: 192, resizeQuality: 'low' })
      .then((bitmap) => {
        const target = canvas.current
        const context = target?.getContext('2d')
        if (!stale && target && context) {
          const scale = Math.max(target.width / bitmap.width, target.height / bitmap.height)
          const width = bitmap.width * scale
          const height = bitmap.height * scale
          context.clearRect(0, 0, target.width, target.height)
          context.drawImage(bitmap, (target.width - width) / 2, (target.height - height) / 2, width, height)
          setDrawn(true)
        }
        bitmap.close()
      })
      .catch(() => setDrawn(false))
    return () => {
      stale = true
    }
  }, [file])

  const reading = report !== null && readingNow(report)
  /** The receipt was shown as being read on this screen: its "sent" has been said. */
  const sawReading = useRef(false)
  if (reading) sawReading.current = true
  const waits = report?.status === 'pending' || report?.status === 'approving'
  const question = report && !reading ? report.question : null
  const shown = report ? shownAmount(report) : null
  const date = report ? (report.claim?.expense_date ?? report.expense_date) : null
  const pulse = sending || reading

  const say = async (said: { description?: string; stated_amount_sek?: number }) => {
    if (!report) return
    setBusy(true)
    setProblem(null)
    try {
      const result = await answerReceipt(employmentId, report.id, said)
      if (!result.ok) {
        setProblem('body' in result.refusal ? getErrorMessage(result.refusal.body, { statusCode: result.refusal.status, locale }) : t('failed'))
        return
      }
      setAnswer('')
      setAmountOpen(false)
      setAmount('')
      onReport(result.report)
    } catch (error) {
      setProblem(getErrorMessage(error, { locale }))
    } finally {
      setBusy(false)
    }
  }

  const sayAmount = () => {
    const value = parseDecimalInput(amount)
    if (value === null || !(value > 0)) return setProblem(t('receipt_amount_invalid'))
    void say({ stated_amount_sek: value })
  }

  const undo = async () => {
    if (!report) return
    setBusy(true)
    setProblem(null)
    try {
      const result = await withdrawReceipt(employmentId, report.id)
      if (result.ok) return onWithdrawn()
      setProblem('body' in result.refusal ? getErrorMessage(result.refusal.body, { statusCode: result.refusal.status, locale }) : t('failed'))
    } catch (error) {
      setProblem(getErrorMessage(error, { locale }))
    } finally {
      setBusy(false)
    }
  }

  /** A rejected receipt may be sent again with a better picture; one the company's card paid is done. */
  const wantsNewPicture = !!report && report.status === 'rejected' && !paidByCompanyCard(report)

  const statusLine = () => {
    if (!report) return null
    if (report.status === 'approved') {
      if (!report.claim) return t('status_removed', { company })
      return claimMoneyWords(report.claim, t, (day) => dayInWords(day, locale), todayIsoStockholm())
    }
    if (report.status === 'rejected') return paidByCompanyCard(report) ? t('status_company_card') : t('status_rejected')
    if (report.status === 'withdrawn') return t('status_withdrawn')
    return t('status_waiting', { company })
  }

  return (
    <>
      <input
        ref={retakeInput}
        type="file"
        accept="image/*"
        capture="environment"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const picked = event.target.files?.[0]
          event.target.value = ''
          if (picked) onRetake(picked)
        }}
      />

      <div className="flex items-start gap-4">
        <div className={cn('flex h-32 w-24 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-secondary text-muted-foreground', pulse && 'animate-pulse')}>
          <canvas ref={canvas} width={192} height={256} aria-hidden="true" className={drawn ? 'h-full w-full' : 'hidden'} />
          {!drawn && <PhotoIcon className="h-7 w-7" />}
        </div>
        <div className="min-w-0 flex-1 pt-1">
          {sending && <div className="text-xl text-strong">{t('receipt_sending')}</div>}
          {refusal && (
            <>
              <div className="text-xl text-strong">{t('receipt_refused_title')}</div>
              <div className={cn('mt-1', PHONE_LEAD)}>{refusal}</div>
            </>
          )}
          {report && reading && (
            <div key="reading" className="animate-rise">
              {/* The moment it is sent: the check draws itself once. */}
              <DoneChip>{t('receipt_sent_title', { company })}</DoneChip>
              <div className={cn('mt-2', PHONE_LEAD)}>{t('receipt_reading')}</div>
            </div>
          )}
          {report && !reading && question === 'retake' && (
            <div key="retake" className="animate-rise">
              <div className="text-xl text-strong">{t('retake_title')}</div>
              <div className={cn('mt-1', PHONE_LEAD)}>{t('retake_body')}</div>
            </div>
          )}
          {report && !reading && question !== 'retake' && (
            <div key="read" className="animate-rise">
              {/* Sent in this sitting and never shown as being read (no reading is made): the confirmation comes here. */}
              {file && !sawReading.current && waits && <DoneChip className="mb-2">{t('receipt_sent_title', { company })}</DoneChip>}
              {shown !== null && <div className="font-display text-2xl text-strong">{formatCurrency(shown)}</div>}
              <div className={cn('truncate', PHONE_TEXT)} data-ph-mask="">
                {[report.merchant ?? report.description ?? t('row_receipt'), date ? formatDate(date) : null].filter(Boolean).join(' · ')}
              </div>
              <div className={cn('mt-1', PHONE_TEXT)}>{statusLine()}</div>
              {report.merchant && report.description && (
                <div className={cn('mt-1', PHONE_LEAD)} data-ph-mask="">
                  {report.description}
                </div>
              )}
              {report.decision_note && <div className={cn('mt-1 whitespace-pre-wrap break-words', PHONE_TEXT)}>{report.decision_note}</div>}
            </div>
          )}
        </div>
      </div>

      {note && <PhoneNotice alert>{note}</PhoneNotice>}
      {problem && <PhoneNotice alert>{problem}</PhoneNotice>}

      {/* The one question this receipt needs: asked after it is sent, never before. */}
      {report && (question === 'trip' || question === 'meal' || question === 'purpose') && (
        <div className="mt-6 animate-rise">
          <div className="text-base font-medium text-strong">
            {question === 'meal' ? t('q_meal_title') : question === 'trip' ? t('q_trip_title') : t('q_purpose_title')}
          </div>
          <div className={PHONE_LEAD}>{t('q_why')}</div>
          {question !== 'meal' && earlierAnswers.length > 0 && (
            <div className="mt-3 flex flex-col gap-2">
              {earlierAnswers.map((text) => (
                <Button
                  key={text}
                  size="lg"
                  variant="outline"
                  className={cn(PHONE_BUTTON, 'justify-start')}
                  disabled={busy}
                  onClick={() => void say({ description: text })}
                  data-ph-mask=""
                >
                  <span className="truncate">{text}</span>
                </Button>
              ))}
            </div>
          )}
          <form
            className="mt-2 flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              if (answer.trim() !== '') void say({ description: answer.trim() })
            }}
          >
            <Input
              value={answer}
              maxLength={300}
              enterKeyHint="done"
              autoCapitalize="sentences"
              onChange={(event) => setAnswer(event.target.value)}
              placeholder={
                question === 'meal' ? t('q_meal_placeholder') : earlierAnswers.length > 0 ? t('q_other_placeholder') : t('q_purpose_placeholder')
              }
              aria-label={question === 'meal' ? t('q_meal_title') : question === 'trip' ? t('q_trip_title') : t('q_purpose_title')}
              className={PHONE_FIELD}
            />
            <Button type="submit" size="lg" loading={busy} disabled={answer.trim() === ''}>
              {t('save')}
            </Button>
          </form>
          <QuietRow onClick={onLater}>{t('q_later')}</QuietRow>
          <QuietRow onClick={() => void undo()} disabled={busy}>
            {t('receipt_undo')}
          </QuietRow>
        </div>
      )}

      {/* A picture that cannot be read is retaken from the bar below, or the receipt is dropped. */}
      {report && !reading && question === 'retake' && report.status === 'pending' && (
        <div className="mt-4">
          <QuietRow onClick={() => void undo()} disabled={busy}>
            {t('receipt_undo')}
          </QuietRow>
        </div>
      )}

      {/* Read, and nothing to ask: what happens next, and the two ways to say it is wrong. */}
      {report && !reading && !question && waits && (
        <div className="mt-5 animate-rise">
          <div className={PHONE_TEXT}>{t('receipt_waiting', { company })}</div>
          {shown === null && <div className={PHONE_LEAD}>{t('receipt_amount_later')}</div>}
          {amountOpen ? (
            <form
              className="mt-3 flex animate-rise items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                sayAmount()
              }}
            >
              <Input
                inputMode="decimal"
                enterKeyHint="done"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                placeholder={t('receipt_amount_placeholder')}
                aria-label={t('receipt_amount_placeholder')}
                className={cn(PHONE_FIELD, 'tabular-nums')}
              />
              <Button type="submit" size="lg" variant="outline" loading={busy} disabled={amount.trim() === ''}>
                {t('save')}
              </Button>
            </form>
          ) : (
            <div className="mt-2">
              {report.status === 'pending' && report.stated_amount_sek === null && (
                <QuietRow onClick={() => setAmountOpen(true)}>{shown === null ? t('receipt_state_amount') : t('receipt_fix_amount')}</QuietRow>
              )}
              {report.stated_amount_sek !== null && <div className={PHONE_LEAD}>{t('receipt_amount_stated')}</div>}
              {report.status === 'pending' && (
                <QuietRow onClick={() => void undo()} disabled={busy}>
                  {t('receipt_undo')}
                </QuietRow>
              )}
            </div>
          )}
        </div>
      )}

      {/* The screen's one main button, by where the receipt stands. */}
      {(refusal || (report && !reading && (question === 'retake' || wantsNewPicture))) && (
        <BottomBar>
          <Button size="lg" className={PHONE_BUTTON} onClick={() => (refusal ? onNext() : retakeInput.current?.click())}>
            <PhotoIcon className="h-5 w-5" /> {refusal ? t('retry') : t('retake_button')}
          </Button>
        </BottomBar>
      )}
      {report && !amountOpen && (reading || (!question && !wantsNewPicture)) && (
        <BottomBar>
          <div className="grid grid-cols-[1fr_2fr] gap-2">
            <Button size="lg" variant="outline" className={PHONE_BUTTON} onClick={onDone}>
              {t('receipt_done')}
            </Button>
            <Button size="lg" className={PHONE_BUTTON} onClick={onNext}>
              <PhotoIcon className="h-5 w-5" /> {t('receipt_next')}
            </Button>
          </div>
        </BottomBar>
      )}
    </>
  )
}
