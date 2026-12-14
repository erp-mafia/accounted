'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatCurrency, formatDate } from '@/lib/utils'
import { parseDecimalInput } from '@/lib/money'
import type { NamedPayInputReportRow, ReportablePayType } from '@/lib/salary/pay-input-reports'
import { OwnReportsList } from './own-reports-list'

/** What /api/account/employments/[id]/pay-input-reports answered; failed when the last load did not. */
export interface PayInputReportsState {
  reports: NamedPayInputReportRow[]
  payTypes: ReportablePayType[]
  failed: boolean
}

/**
 * The employee's own tillägg (restid, mattillägg): a quantity of a pay type
 * the employer opened to employees, on one date, with what it was for. The
 * page around it loads the list and the pay types (it shows this part only
 * when the employer opened one); this part reports and withdraws through
 * /api/account/employments/[id]/pay-input-reports, which answers for the
 * signed-in person alone, and asks the page to load again.
 */
export function EmployeePayInputSection({
  employmentId,
  state,
  reload,
}: {
  employmentId: string
  state: PayInputReportsState
  reload: () => Promise<void>
}) {
  const t = useTranslations('employee_pay_inputs')
  const locale = useLocale() as ErrorLocale
  const [payTypeId, setPayTypeId] = useState(state.payTypes[0]?.id ?? '')
  const [inputDate, setInputDate] = useState(todayIsoStockholm())
  const [quantity, setQuantity] = useState('')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formMessage, setFormMessage] = useState<{ text: string; sent: boolean } | null>(null)
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null)

  // A pay type the employer closed since the page loaded is not offered any more.
  const selected = state.payTypes.find((p) => p.id === payTypeId) ?? state.payTypes[0]

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!selected) return
    const quantityValue = parseDecimalInput(quantity)
    if (quantityValue === null || !(quantityValue > 0 && quantityValue <= 10000)) {
      setFormMessage({ text: t('form_quantity_invalid'), sent: false })
      return
    }
    if (note.trim() === '') {
      setFormMessage({ text: t('form_note_missing'), sent: false })
      return
    }
    setSubmitting(true)
    setFormMessage(null)
    try {
      const res = await fetch(`/api/account/employments/${employmentId}/pay-input-reports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pay_type_id: selected.id,
          input_date: inputDate,
          quantity: quantityValue,
          note: note.trim(),
        }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        setFormMessage({ text: getErrorMessage(body, { statusCode: res.status, locale }), sent: false })
        return
      }
      setFormMessage({ text: t('form_sent'), sent: true })
      setQuantity('')
      setNote('')
      await reload()
    } catch (error) {
      // The request never got an answer: what was typed stays in the form.
      setFormMessage({ text: getErrorMessage(error, { locale }), sent: false })
    } finally {
      setSubmitting(false)
    }
  }

  const withdraw = async (report: NamedPayInputReportRow) => {
    setWithdrawingId(report.id)
    setFormMessage(null)
    try {
      const res = await fetch(`/api/account/employments/${employmentId}/pay-input-reports/${report.id}`, {
        method: 'DELETE',
      })
      if (!res.ok) {
        // Most often the employer has just decided it: the list shows that.
        const body = await res.json().catch(() => null)
        setFormMessage({ text: getErrorMessage(body, { statusCode: res.status, locale }), sent: false })
      }
      await reload()
    } catch (error) {
      setFormMessage({ text: getErrorMessage(error, { locale }), sent: false })
    } finally {
      setWithdrawingId(null)
    }
  }

  return (
    <>
      {state.payTypes.length === 0 ? (
        // The employer closed every pay type since: the reports stay to follow.
        <div className="mt-5 space-y-2 text-sm">
          <p className="text-muted-foreground">{t('closed')}</p>
          {formMessage && <p role="alert">{formMessage.text}</p>}
        </div>
      ) : (
      <form className="mt-5 flex flex-col gap-4" onSubmit={(event) => void submit(event)}>
        <div className="space-y-1.5">
          <Label htmlFor="pay-type">{t('form_pay_type')}</Label>
          <Select value={selected?.id ?? ''} onValueChange={setPayTypeId}>
            <SelectTrigger id="pay-type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {state.payTypes.map((payType) => (
                <SelectItem key={payType.id} value={payType.id}>
                  {payType.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="pay-input-date">{t('form_date')}</Label>
            <Input
              id="pay-input-date"
              type="date"
              value={inputDate}
              onChange={(e) => setInputDate(e.target.value)}
              className="tabular-nums"
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pay-input-quantity">{t('form_quantity')}</Label>
            <Input
              id="pay-input-quantity"
              inputMode="decimal"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              className="tabular-nums"
              required
            />
          </div>
        </div>
        {selected && (
          <p className="-mt-2 text-xs text-muted-foreground tabular-nums">
            {t('form_price_hint', { price: formatCurrency(selected.unit_price) })}
          </p>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="pay-input-note">{t('form_note')}</Label>
          <Textarea
            id="pay-input-note"
            value={note}
            maxLength={200}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t('form_note_placeholder')}
            rows={2}
            required
          />
        </div>
        {formMessage && (
          <p role={formMessage.sent ? 'status' : 'alert'} className="text-sm text-foreground">
            {formMessage.text}
          </p>
        )}
        <Button type="submit" size="lg" loading={submitting}>
          {t('form_submit')}
        </Button>
      </form>
      )}

      <OwnReportsList
        title={t('list_title')}
        empty={t('list_empty')}
        reports={state.reports}
        failedText={state.failed ? t('load_failed') : null}
        withdrawingId={withdrawingId}
        onWithdraw={(report) => void withdraw(report)}
        summary={(report) => (
          <>
            <span className="date-figures">{formatDate(report.input_date)}</span>
            <span className="text-muted-foreground tabular-nums">
              {' · '}
              {t('quantity_value', { quantity: report.quantity })}
            </span>
            {/* The pay type rides with the note: on a phone the status and withdraw take the row's width. */}
            <span className="block truncate text-xs text-muted-foreground">
              {report.pay_type_name}
              {' · '}
              {report.note}
            </span>
          </>
        )}
      />
    </>
  )
}
