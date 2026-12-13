'use client'

import { useEffect, useState } from 'react'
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
import { AttnLine } from '@/components/ui/attn-line'
import { LoadError } from '@/components/ui/empty-state'
import { HelpPopover } from '@/components/ui/help-popover'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { EmailTextRows, type EmailTextOverride } from '@/components/invoices/editor/EmailTextRows'
import { useNoMailDomains } from '@/components/invoices/use-no-mail-domains'
import { useCompany, useEmailSending } from '@/contexts/CompanyContext'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { resolveInvoiceEmailRecipients } from '@/lib/invoices/email-recipients'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import type { SalesOrder } from '@/types'

interface SendOrderConfirmationDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  order: SalesOrder
  /** When the email went out; null when that could not be saved on the order. */
  onSent: (sentAt: string | null) => void
}

interface EmailText {
  subject: string
  message: string
}

const ROW_CLASS = 'grid min-h-9 grid-cols-[7rem_minmax(0,1fr)_auto] items-center gap-x-4 border-b-hairline py-1.5'
const TEXT_ROW_CLASS = 'grid min-h-9 grid-cols-[7rem_minmax(0,1fr)] items-baseline gap-x-4 border-b-hairline py-2'

/**
 * Emails the order confirmation: who gets it, what the email says (editable
 * for this send) and the PDF it carries, as the invoice send dialog shows it.
 * Nothing is booked. The email text's read refuses what the send refuses
 * about the order, so the dialog says why and holds the send.
 */
export default function SendOrderConfirmationDialog({
  open,
  onOpenChange,
  order,
  onSent,
}: SendOrderConfirmationDialogProps) {
  const t = useTranslations('sales_order_detail')
  const tSend = useTranslations('invoice_send_dialog')
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { role, isSandbox } = useCompany()
  const canEmail = useEmailSending()
  const { settings } = useCompanySettings()
  const [emailText, setEmailText] = useState<EmailText | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [override, setOverride] = useState<EmailTextOverride | null>(null)
  const [isSending, setIsSending] = useState(false)
  // `unclear`: the email may have gone out, so it is not headed as a failure.
  const [sendError, setSendError] = useState<{ text: string; unclear: boolean } | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setEmailText(null)
    setLoadError(null)
    setOverride(null)
    setSendError(null)
    fetch(`/api/sales-orders/${order.id}/confirmation/preview-email`)
      .then(async (response) => {
        const body = await response.json().catch(() => null)
        if (cancelled) return
        if (response.ok && body?.data) setEmailText(body.data as EmailText)
        else setLoadError(getErrorMessage(body, { locale: errorLocale, statusCode: response.status }))
      })
      .catch((err) => {
        if (!cancelled) setLoadError(getErrorMessage(err, { locale: errorLocale }))
      })
    return () => {
      cancelled = true
    }
  }, [open, order.id, errorLocale, loadAttempt])

  const customer = order.customer
  const email = customer?.email?.trim() ?? ''
  // The copies the send adds: the company's fixed ones and the customer's.
  const recipients = resolveInvoiceEmailRecipients({
    to: email,
    configuredCc: settings?.invoice_email_cc_addresses,
    configuredBcc: settings?.invoice_email_bcc_addresses,
    customerCc: customer?.invoice_email_cc_addresses,
    customerBcc: customer?.invoice_email_bcc_addresses,
  })
  const seesBcc = role === 'owner' || role === 'admin'
  const noMailDomains = useNoMailDomains(
    [...recipients.to, ...recipients.cc, ...(seesBcc ? recipients.bcc : [])],
    open,
  )

  async function handleSend() {
    setIsSending(true)
    setSendError(null)
    try {
      const response = await fetch(`/api/sales-orders/${order.id}/confirmation/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(override ? { email_subject: override.subject, email_body: override.body } : {}),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok) {
        // A 4xx is a refusal before anything was sent (a signed-out session
        // too). A server error says nothing went out only as this route's own
        // answer, an error with a code other than the provider's unclear one.
        // Anything else (a gateway's page, a timeout) may come after a send
        // that ran to the end, so it is said like that unclear answer.
        const code: unknown = body?.error?.code
        const ours = typeof code === 'string'
        const unclear = response.status >= 500 && (!ours || code === 'SALES_ORDER_CONFIRMATION_UNCONFIRMED')
        setSendError({
          text:
            unclear && !ours
              ? t('confirmation_send_no_answer')
              : getErrorMessage(body, { locale: errorLocale, statusCode: response.status }),
          unclear,
        })
        return
      }
      const sent = body.data as { sent_to: string; sent_at: string; recorded: boolean }
      onSent(sent.recorded ? sent.sent_at : null)
      onOpenChange(false)
      toast({
        title: t('confirmation_sent_toast'),
        description: t(sent.recorded ? 'confirmation_sent_to' : 'confirmation_sent_not_recorded', { email: sent.sent_to }),
      })
    } catch {
      // The request may have reached the server before the answer was lost.
      setSendError({ text: t('confirmation_send_no_answer'), unclear: true })
    } finally {
      setIsSending(false)
    }
  }

  return (
    // Held open while a send runs (X, Escape, a click outside): its answer,
    // an unclear one above all, must land where it is read.
    <Dialog open={open} onOpenChange={(next) => !isSending && onOpenChange(next)}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>
            {t('action_send_confirmation')}
            {order.order_number && <span data-ph-mask="">{tSend('title_suffix', { number: order.order_number })}</span>}
          </DialogTitle>
          <DialogDescription>{t('confirmation_dialog_description')}</DialogDescription>
        </DialogHeader>

        {loadError ? (
          <LoadError
            title={t('confirmation_unavailable_title')}
            description={loadError}
            onRetry={() => setLoadAttempt((n) => n + 1)}
            className="pt-0"
          />
        ) : (
          <div className="space-y-5">
            {isSandbox ? (
              <AttnLine tone="info">{t('confirmation_sandbox')}</AttnLine>
            ) : !canEmail ? (
              <AttnLine tone="info" action={{ label: t('confirmation_upgrade'), href: '/settings/billing' }}>
                {t('confirmation_free_emails_sent')}
              </AttnLine>
            ) : !email && customer ? (
              <AttnLine action={{ label: tSend('recipient_domain_open_customer'), href: `/customers/${customer.id}` }}>
                {t('confirmation_no_email')}
              </AttnLine>
            ) : null}

            <div className="text-[13px]" data-ph-mask="">
              <dl className="border-t-hairline">
                <div className={ROW_CLASS}>
                  <dt className="text-muted-foreground">{tSend('recipient_to_label')}</dt>
                  <dd className="min-w-0 break-all">{email}</dd>
                  <dd>
                    <HelpPopover>
                      <p>{tSend('recipient_help_fixed')}</p>
                    </HelpPopover>
                  </dd>
                </div>
                {recipients.cc.length > 0 && (
                  <div className={ROW_CLASS}>
                    <dt className="text-muted-foreground">{tSend('recipient_fixed_cc_label')}</dt>
                    <dd className="col-span-2 min-w-0 break-all">{recipients.cc.join(', ')}</dd>
                  </div>
                )}
                {seesBcc && recipients.bcc.length > 0 && (
                  <div className={ROW_CLASS}>
                    <dt className="text-muted-foreground">{tSend('recipient_fixed_bcc_label')}</dt>
                    <dd className="col-span-2 min-w-0 break-all">{recipients.bcc.join(', ')}</dd>
                  </div>
                )}
                <div className={ROW_CLASS}>
                  <dt className="text-muted-foreground">{t('confirmation_attachment_label')}</dt>
                  <dd className="col-span-2 min-w-0">
                    {emailText ? (
                      <a
                        href={`/api/sales-orders/${order.id}/confirmation/pdf?disposition=inline`}
                        target="_blank"
                        rel="noreferrer"
                        className="font-medium text-strong underline decoration-foreground/25 underline-offset-[3px] hover:decoration-foreground/60"
                      >
                        {t('confirmation_show_pdf')}
                      </a>
                    ) : (
                      <Skeleton className="h-4 w-24" />
                    )}
                  </dd>
                </div>
              </dl>
              {emailText ? (
                <EmailTextRows
                  subject={emailText.subject}
                  message={emailText.message}
                  editable={{ subject: emailText.subject, body: emailText.message }}
                  override={override}
                  onOverrideChange={setOverride}
                  rowClassName={TEXT_ROW_CLASS}
                  labelClassName="text-muted-foreground"
                  editLabel={t('confirmation_edit_text')}
                  disabled={isSending}
                />
              ) : (
                <div className={TEXT_ROW_CLASS} aria-busy="true">
                  <Skeleton className="h-4 w-12" />
                  <Skeleton className="h-4 w-2/3" />
                </div>
              )}
            </div>

            {noMailDomains.length > 0 && (
              <AttnLine
                action={
                  customer
                    ? { label: tSend('recipient_domain_open_customer'), href: `/customers/${customer.id}` }
                    : undefined
                }
              >
                <span data-ph-mask="">
                  {noMailDomains.length === 1
                    ? tSend('recipient_domain_no_mail', { domain: noMailDomains[0] })
                    : tSend('recipient_domains_no_mail', { domains: noMailDomains.join(', ') })}
                </span>
              </AttnLine>
            )}
          </div>
        )}

        <DialogFooter>
          {sendError ? (
            <DialogConsequence role="alert" className="text-destructive">
              {!sendError.unclear && (
                <span className="font-medium">{t('confirmation_send_failed_title')}. </span>
              )}
              {sendError.text}
            </DialogConsequence>
          ) : (
            email && (
              <DialogConsequence>
                <span data-ph-mask="">{tSend('consequence_email', { email })}</span>
              </DialogConsequence>
            )
          )}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isSending}>
            {tSend('cancel')}
          </Button>
          <Button
            onClick={handleSend}
            loading={isSending}
            // After an unclear answer the email may be out: no second click
            // here. Opening the dialog again is the deliberate resend.
            disabled={!emailText || !email || isSandbox || !canEmail || sendError?.unclear === true}
          >
            {t('action_send_confirmation')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
