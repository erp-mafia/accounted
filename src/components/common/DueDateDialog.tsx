'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getErrorMessage, type ErrorContext, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn } from '@/lib/utils'

/**
 * A new due date on an invoice not yet paid: a supplier invoice
 * (components/supplier-invoices/DueDateDialog.tsx) or a sent customer invoice
 * (components/invoices/InvoiceDueDate.tsx). The caller names where the date
 * is saved (body { due_date }) and its own overdue rule; the footer says when
 * the invoice stops or starts being overdue, asked of the stored date and of
 * the new one, and shows the server's refusal when the save is refused. The
 * caller may add a notice about the new date (a supplier invoice's bank
 * payment that keeps its own day), shown under the field before the save;
 * a warning the save answers is shown after it when no notice was.
 * The due date is not on the verifikat, so nothing is booked. Mounted per
 * opening, so the field starts from the stored date each time.
 */
export function DueDateDialog({
  namespace,
  dueDate,
  isOverdue,
  save: target,
  errorContext,
  inputId,
  notice,
  onOpenChange,
  onSaved,
}: {
  /** Message namespace with due_date_label, due_date_dialog_title, due_date_dialog_description, due_date_no_longer_overdue and due_date_becomes_overdue. */
  namespace: 'invoice_detail' | 'supplier_invoice_detail'
  /** The stored due date. */
  dueDate: string
  /** The invoice's overdue rule, asked of a due date on a day. */
  isOverdue: (dueDate: string, today: string) => boolean
  /** Where the new date is sent. */
  save: { url: string; method: 'POST' | 'PUT' }
  errorContext: ErrorContext
  inputId: string
  /** A sentence to read before saving the new date, or null when there is none. */
  notice?: (newDueDate: string) => string | null
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}) {
  const t = useTranslations(namespace)
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [value, setValue] = useState(dueDate)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const changed = value !== '' && value !== dueDate

  const today = todayIsoStockholm()
  const overdueNow = isOverdue(dueDate, today)
  const overdueAfter = changed && isOverdue(value, today)
  const consequence = !changed
    ? null
    : overdueNow && !overdueAfter
      ? t('due_date_no_longer_overdue')
      : !overdueNow && overdueAfter
        ? t('due_date_becomes_overdue')
        : null
  const noticeText = changed && notice ? notice(value) : null

  async function save() {
    if (!changed || saving) return
    setSaving(true)
    setFailure(null)
    try {
      const res = await fetch(target.url, {
        method: target.method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ due_date: value }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setFailure(getErrorMessage(body, { statusCode: res.status, context: errorContext, locale }))
        return
      }
      // The server's warnings beside the save, when the dialog said nothing
      // before it: the page knew of no payment, or the check could not run.
      const warnings = (Array.isArray(body?.warnings) ? body.warnings : [])
        .map((warning: { message_sv?: unknown; message_en?: unknown } | null) =>
          locale === 'en' ? warning?.message_en : warning?.message_sv,
        )
        .filter((text: unknown): text is string => typeof text === 'string')
      onSaved()
      onOpenChange(false)
      if (!noticeText && warnings.length > 0) toast({ description: warnings.join(' ') })
    } catch (err) {
      setFailure(getErrorMessage(err, { context: errorContext, locale }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (saving ? undefined : onOpenChange(open))}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('due_date_dialog_title')}</DialogTitle>
          <DialogDescription>{t('due_date_dialog_description')}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <Label htmlFor={inputId}>{t('due_date_label')}</Label>
          <Input
            id={inputId}
            type="date"
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
              setFailure(null)
            }}
            autoFocus
            className="w-fit"
          />
          {noticeText && <AttnLine className="pt-2">{noticeText}</AttnLine>}
        </form>
        <DialogFooter>
          <DialogConsequence
            role={failure ? 'alert' : undefined}
            aria-live={failure ? undefined : 'polite'}
            className={cn(failure && 'text-destructive')}
          >
            {failure ?? consequence}
          </DialogConsequence>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void save()} loading={saving} disabled={!changed}>
            {tCommon('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
