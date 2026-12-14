'use client'

import { useTranslations } from 'next-intl'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import {
  INVOICE_EMAIL_BODY_MAX_LENGTH,
  INVOICE_EMAIL_SUBJECT_MAX_LENGTH,
} from '@/lib/invoices/invoice-email-limits'

export interface EmailTextOverride {
  subject: string
  body: string
}

interface EmailTextRowsProps {
  /** The subject as it goes out. */
  subject: string
  /**
   * The message as the customer reads it. The editor leaves it out: the
   * whole email renders under the rows there.
   */
  message?: string
  /** What editing starts from: this send's texts with the placeholders left in. */
  editable: EmailTextOverride
  /** This send's own subject and message; null = the company's or the stock texts. */
  override: EmailTextOverride | null
  onOverrideChange: (override: EmailTextOverride | null) => void
  rowClassName: string
  labelClassName: string
  /** The edit link's text when the document is not an invoice. */
  editLabel?: string
  disabled?: boolean
}

/**
 * The subject, the message and "Redigera text för den här fakturan": the part
 * of the Mejl tab the send dialog on the invoice page shows too, so both edit
 * one send's texts the same way (sent back as email_subject / email_body).
 */
export function EmailTextRows({
  subject,
  message,
  editable,
  override,
  onOverrideChange,
  rowClassName,
  labelClassName,
  editLabel,
  disabled = false,
}: EmailTextRowsProps) {
  const t = useTranslations('invoice_editor_shell')
  return (
    <>
      <div className={rowClassName}>
        <span className={labelClassName}>{t('email_subject')}</span>
        {override ? (
          <Input
            value={override.subject}
            maxLength={INVOICE_EMAIL_SUBJECT_MAX_LENGTH}
            onChange={(event) => onOverrideChange({ ...override, subject: event.target.value })}
            aria-label={t('email_subject')}
            disabled={disabled}
            className="h-9 text-[13px]"
          />
        ) : (
          <span className="font-medium">{subject}</span>
        )}
      </div>
      {(override || message !== undefined) && (
        <div className={rowClassName}>
          <span className={labelClassName}>{t('email_message')}</span>
          {override ? (
            <Textarea
              value={override.body}
              maxLength={INVOICE_EMAIL_BODY_MAX_LENGTH}
              onChange={(event) => onOverrideChange({ ...override, body: event.target.value })}
              aria-label={t('email_message')}
              disabled={disabled}
              className="min-h-24 text-[13px]"
            />
          ) : (
            <span className="whitespace-pre-line">{message}</span>
          )}
        </div>
      )}
      <div className="flex justify-end pt-1">
        {override ? (
          <button type="button" className={QUIET_LINK_CLASS} onClick={() => onOverrideChange(null)} disabled={disabled}>
            {t('email_edit_reset')}
          </button>
        ) : (
          <button
            type="button"
            className={QUIET_LINK_CLASS}
            onClick={() => onOverrideChange({ ...editable })}
            disabled={disabled}
          >
            {editLabel ?? t('email_edit')}
          </button>
        )}
      </div>
    </>
  )
}
