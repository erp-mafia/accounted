'use client'

import { useTranslations } from 'next-intl'
import { useFormat } from '@/lib/hooks/use-format'
import { ArrowTopRightOnSquareIcon, ChevronRightIcon } from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { DetailSection } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { useBranding } from '@/lib/branding/brand-context'
import { DIGITAL_MAILBOX_PROVIDER_NAMES } from '@/lib/digital-mailboxes/sending-status'
import {
  isDestructiveDeliveryStatus,
  showsRecipientBreakdown,
} from '@/lib/invoices/delivery-recipient-statuses'
import { mergeDeliveryHistory, type MailboxDispatchView } from '@/lib/invoices/digital-mailbox-view'
import { invoiceArchivedPdfUrl, type DeliveryHistoryEmptyState } from '@/lib/invoices/invoice-pdf-source'
import { PROVIDER_DISPLAY_NAMES } from '@/lib/providers/unfinished-connect'
import type { ProviderName } from '@/lib/providers/types'
import type { InvoiceDelivery, InvoiceDeliveryProviderStatus } from '@/types'

export type InvoiceDeliveryView = Pick<
  InvoiceDelivery,
  | 'id'
  | 'channel'
  | 'to_addresses'
  | 'cc_addresses'
  | 'provider'
  | 'provider_status'
  | 'provider_status_at'
  | 'provider_status_detail'
  | 'provider_recipient_statuses'
  | 'error_code'
  | 'document_attachment_id'
  | 'attachment_filename'
  | 'sent_at'
  | 'failed_at'
  | 'created_at'
> & {
  status: 'pending' | 'sent' | 'failed' | 'marked_sent'
}

interface InvoiceDeliveryHistoryProps {
  deliveries: InvoiceDeliveryView[]
  /** Sends to the customer's Kivra or Billo mailbox, merged in by time. */
  mailboxDispatches?: MailboxDispatchView[]
  /** What an empty history says (deliveryHistoryEmptyState); null hides the section when it is empty. */
  emptyState: DeliveryHistoryEmptyState | null
  /** Set for the invoicing-only role: a delivery's file is linked through this invoice, not through /api/documents. */
  pdfThroughInvoiceId?: string
}

/**
 * What the row actually says happened. The send status alone stops at
 * "handed to the provider", which is why an accepted-but-bounced invoice used
 * to read as a plain success. When the provider has reported back, its
 * outcome is what the row shows.
 */
type DeliveryOutcome =
  | 'pending'
  | 'sent'
  | 'failed'
  | 'marked_sent'
  | InvoiceDeliveryProviderStatus

function outcomeOf(delivery: InvoiceDeliveryView): DeliveryOutcome {
  if (delivery.status === 'sent' && delivery.provider_status) return delivery.provider_status
  return delivery.status
}

// Chips mark exceptions (convention 5): a confirmed arrival, a plain handoff
// and a manual mark read as muted text; only the outcomes that need a second
// look get a chip. Green is never chrome here.
const outcomeVariant: Partial<Record<DeliveryOutcome, 'warning' | 'destructive'>> = {
  delayed: 'warning',
  complained: 'warning',
  // The send got no clear answer from the provider (or is still running).
  pending: 'warning',
  bounced: 'destructive',
  failed: 'destructive',
  suppressed: 'destructive',
}

const EMPTY_STATE_KEYS = {
  predates_history: 'delivery_history_legacy_description',
  not_emailed: 'delivery_history_not_emailed_description',
  credit_note_not_emailed: 'delivery_history_credit_note_not_emailed_description',
} as const satisfies Record<DeliveryHistoryEmptyState, string>

export function InvoiceDeliveryHistory({
  deliveries,
  mailboxDispatches = [],
  emptyState,
  pdfThroughInvoiceId,
}: InvoiceDeliveryHistoryProps) {
  const t = useTranslations('invoice_detail')
  // The invoicing-only role reads a delivery's file through the invoice; it
  // never reaches /api/documents (lib/auth/invoicer-role.ts).
  const pdfHref = (deliveryId: string, documentId: string) =>
    pdfThroughInvoiceId ? invoiceArchivedPdfUrl(pdfThroughInvoiceId, deliveryId) : `/api/documents/${documentId}/inline`
  const { dateTime } = useFormat()
  const { appName } = useBranding()

  const entries = mergeDeliveryHistory(
    deliveries,
    (delivery) => delivery.sent_at || delivery.failed_at || delivery.created_at,
    mailboxDispatches,
  )
  if (entries.length === 0 && !emptyState) return null

  const formatTimestamp = (value: string) =>
    dateTime(new Date(value), {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      // A 24-hour clock in both languages, like every other time in the app.
      hourCycle: 'h23',
    })

  return (
    <DetailSection
      kicker={t('delivery_history_title')}
      help={<HelpPopover>{t('delivery_history_description')}</HelpPopover>}
    >
      {entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t(EMPTY_STATE_KEYS[emptyState ?? 'predates_history'])}</p>
      ) : (
        <div className="divide-y-hairline">
          {entries.map((entry) => {
            if (entry.kind === 'mailbox') {
              // A mailbox send: provider, time and outcome on one line. A
              // failure carries the chip (convention 5).
              const { dispatch } = entry
              return (
                <div key={`mailbox-${dispatch.id}`} className="flex min-h-11 items-center gap-3 py-2 text-sm">
                  <span className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="tabular-nums text-muted-foreground">{formatTimestamp(entry.at)}</span>
                  <span className="min-w-0 flex-1 truncate">
                    {t('delivery_channel_mailbox', { provider: DIGITAL_MAILBOX_PROVIDER_NAMES[dispatch.provider] })}
                  </span>
                  {dispatch.status === 'failed' ? (
                    <Badge variant="destructive">{t('delivery_status_failed')}</Badge>
                  ) : (
                    <span className="text-xs text-muted-foreground">{t('delivery_status_sent')}</span>
                  )}
                </div>
              )
            }
            const { delivery } = entry
            const occurredAt = entry.at
            const isManual = delivery.channel === 'manual'
            // The invoice's own PDF from the previous system: no recipients,
            // no message and no send by us, only the archived copy.
            const isImport = delivery.channel === 'import'
            const importProvider = isImport
              ? PROVIDER_DISPLAY_NAMES[delivery.provider as ProviderName] ?? delivery.provider ?? ''
              : ''
            const outcome = outcomeOf(delivery)
            const outcomeChip = isImport ? undefined : outcomeVariant[outcome]
            const isEmailSend = delivery.channel === 'email' && delivery.status === 'sent'
            const recipientCount =
              delivery.to_addresses.length + delivery.cc_addresses.length
            const recipientStatuses = delivery.provider_recipient_statuses ?? {}
            const hasRecipientStatuses = Object.keys(recipientStatuses).length > 0
            const showRecipientRows = showsRecipientBreakdown(outcome, recipientStatuses, recipientCount)
            const recipientRows = [
              ...delivery.to_addresses.map((address, index) => ({
                address,
                label: t('delivery_to_label'),
                reference: `to:${index + 1}`,
                outcome: recipientStatuses[`to:${index + 1}`],
              })),
              ...delivery.cc_addresses.map((address, index) => ({
                address,
                label: t('delivery_cc_label'),
                reference: `cc:${index + 1}`,
                outcome: recipientStatuses[`cc:${index + 1}`],
              })),
            ]
            // A destructive outcome that no listed recipient carries came for
            // an address outside the send (a forward target, typically). Say
            // so, or the row reads "bounced" over two delivered recipients.
            const outcomeNamesNoRecipient =
              isEmailSend
              && hasRecipientStatuses
              && isDestructiveDeliveryStatus(outcome)
              && !recipientRows.some((recipient) => recipient.outcome?.status === outcome)

            return (
              <details key={delivery.id} className="group">
                <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 py-2 text-sm transition-colors duration-150 hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                  <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-90" />
                  <span className="tabular-nums text-muted-foreground">{formatTimestamp(occurredAt)}</span>
                  <span className="min-w-0 flex-1 truncate">
                    {isImport
                      ? t('delivery_channel_import', { provider: importProvider })
                      : isManual ? t('delivery_channel_manual') : t('delivery_channel_email')}
                  </span>
                  {outcomeChip ? (
                    <Badge variant={outcomeChip}>{t(`delivery_status_${outcome}`)}</Badge>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {isImport ? t('delivery_status_imported') : t(`delivery_status_${outcome}`)}
                    </span>
                  )}
                </summary>

                <div className="pb-4 pl-6 pt-1">
                  {isManual ? (
                    <p className="text-sm text-muted-foreground">
                      {t('delivery_manual_unknown_details', { appName })}
                    </p>
                  ) : isImport ? (
                    <div className="space-y-2 text-sm">
                      <p className="text-muted-foreground">
                        {t('delivery_import_details', { provider: importProvider, appName })}
                      </p>
                      {delivery.document_attachment_id && (
                        <a
                          href={pdfHref(delivery.id, delivery.document_attachment_id)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex max-w-full items-center gap-1 hover:underline"
                        >
                          <span className="truncate">
                            {delivery.attachment_filename || t('delivery_pdf_fallback')}
                          </span>
                          <ArrowTopRightOnSquareIcon className="h-3 w-3 shrink-0 text-muted-foreground" />
                        </a>
                      )}
                    </div>
                  ) : (
                    <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]">
                      <dt className="text-muted-foreground">{t('delivery_to_label')}</dt>
                      <dd className="break-words">{delivery.to_addresses.join(', ')}</dd>
                      {delivery.cc_addresses.length > 0 && (
                        <>
                          <dt className="text-muted-foreground">{t('delivery_cc_label')}</dt>
                          <dd className="break-words">{delivery.cc_addresses.join(', ')}</dd>
                        </>
                      )}
                      {(isEmailSend || (delivery.channel === 'email' && outcome === 'pending')) && (
                        <>
                          <dt className="text-muted-foreground">{t('delivery_provider_status_label')}</dt>
                          <dd>
                            <span className="flex flex-wrap items-center gap-2">
                              <span>{t(`delivery_status_${outcome}`)}</span>
                              {delivery.provider_status_at && (
                                <span className="text-xs text-muted-foreground tabular-nums">
                                  {formatTimestamp(delivery.provider_status_at)}
                                </span>
                              )}
                            </span>
                            <p className="mt-1 text-xs text-muted-foreground">
                              {showRecipientRows
                                ? t('delivery_recipient_statuses_summary')
                                : t(`delivery_status_explanation_${outcome}`)}
                            </p>
                            {delivery.provider_status_detail && (
                              <p className="mt-1 break-words text-xs text-muted-foreground">
                                {t('delivery_provider_reason_label')}: {delivery.provider_status_detail}
                              </p>
                            )}
                            {recipientCount > 1
                              && delivery.provider_status
                              && !hasRecipientStatuses && (
                              <p className="mt-1 text-xs text-muted-foreground">
                                {t('delivery_status_whole_send_note')}
                              </p>
                            )}
                          </dd>
                        </>
                      )}
                      {isEmailSend && showRecipientRows && (
                        <>
                          <dt className="text-muted-foreground">{t('delivery_recipient_statuses_label')}</dt>
                          <dd>
                            <ul className="space-y-1">
                              {recipientRows.map((recipient) => (
                                <li
                                  key={recipient.reference}
                                  className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs"
                                >
                                  <span className="min-w-0 break-all">
                                    <span className="text-muted-foreground">{recipient.label}:</span>{' '}
                                    {recipient.address}
                                  </span>
                                  {recipient.outcome ? (
                                    <span className="flex items-center gap-2">
                                      {outcomeVariant[recipient.outcome.status] ? (
                                        <Badge variant={outcomeVariant[recipient.outcome.status]}>
                                          {t(`delivery_status_${recipient.outcome.status}`)}
                                        </Badge>
                                      ) : (
                                        <span className="text-muted-foreground">
                                          {t(`delivery_status_${recipient.outcome.status}`)}
                                        </span>
                                      )}
                                      <span className="text-muted-foreground tabular-nums">
                                        {formatTimestamp(recipient.outcome.status_at)}
                                      </span>
                                    </span>
                                  ) : (
                                    <span className="text-muted-foreground">
                                      {t('delivery_recipient_status_unknown')}
                                    </span>
                                  )}
                                </li>
                              ))}
                            </ul>
                            {outcomeNamesNoRecipient && (
                              <p className="mt-1 text-xs text-muted-foreground">
                                {t('delivery_status_unmatched_recipient_note')}
                              </p>
                            )}
                          </dd>
                        </>
                      )}
                      {delivery.document_attachment_id && (
                        <>
                          <dt className="text-muted-foreground">{t('delivery_pdf_label')}</dt>
                          <dd>
                            <a
                              href={pdfHref(delivery.id, delivery.document_attachment_id)}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex max-w-full items-center gap-1 hover:underline"
                            >
                              <span className="truncate">
                                {delivery.attachment_filename || t('delivery_pdf_fallback')}
                              </span>
                              <ArrowTopRightOnSquareIcon className="h-3 w-3 shrink-0 text-muted-foreground" />
                            </a>
                          </dd>
                        </>
                      )}
                      {delivery.error_code && (
                        <>
                          <dt className="text-muted-foreground">{t('delivery_error_label')}</dt>
                          <dd className="text-muted-foreground">{delivery.error_code}</dd>
                        </>
                      )}
                    </dl>
                  )}
                </div>
              </details>
            )
          })}
        </div>
      )}
    </DetailSection>
  )
}
