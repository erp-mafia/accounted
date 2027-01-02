'use client'

import { useTranslations } from 'next-intl'
import { CheckCircleIcon, ClipboardDocumentCheckIcon } from '@/components/icons'
import { StandaloneOutcome } from '@/components/standalone/StandalonePage'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { HelpPopover } from '@/components/ui/help-popover'
import { PageHeader } from '@/components/ui/page-header'
import { StatusGlyph } from '@/components/ui/status-glyph'
import type { AttestBatchInvoiceView } from '@/lib/supplier-invoices/attest-batch-route'
import type { AttestQueuePageData } from '@/lib/supplier-invoices/attest-queue'
import { AttestInvoiceList, useAttestAnswers } from './AttestInvoiceList'

const API = '/api/supplier-invoices/attest-queue'

/** The door records no answer to a round that has ended since: it is told which rejection was on the screen. */
const seenRejection = (invoice: AttestBatchInvoiceView) => ({ seen_rejection_at: invoice.rejection?.at ?? null })

/**
 * The attest page (/att-attestera): every supplier invoice that waits for the
 * signed-in person's attest, ticked for approval, with its document a click
 * away. The list and its answers are the batched attest mail's page
 * (AttestInvoiceList); an answered invoice leaves this one, since the page is
 * what waits, not what a mail listed.
 */
export function AttestQueue({ initial }: { initial: AttestQueuePageData }) {
  const t = useTranslations('attest_queue')
  const tList = useTranslations('attest_batch_page')
  const answers = useAttestAnswers({ initial, url: `${API}/decisions`, decisionFields: seenRejection })
  const { page, answered, missed } = answers
  const listed = page.invoices.length > 0
  const counts = answered ? tList('done_counts', { approved: answered.approved, rejected: answered.rejected }) : null

  return (
    <>
      <PageHeader
        title={t('title')}
        help={<HelpPopover>{t('help')}</HelpPopover>}
        failure={answers.error}
        action={
          listed ? (
            <Button type="button" size="toolbar" onClick={() => void answers.submit()} loading={answers.busy} disabled={!answers.canSubmit}>
              {answers.submitLabel}
            </Button>
          ) : undefined
        }
      />
      <div className="space-y-4">
        {missed.length > 0 && (
          <div className="space-y-1" data-ph-mask="">
            {missed.map((m) => (
              <AttnLine key={m.id}>{t('missed', { supplier: m.supplier, message: m.message })}</AttnLine>
            ))}
          </div>
        )}
        {listed ? (
          <>
            {answered && (answered.approved > 0 || answered.rejected > 0) && (
              <StandaloneOutcome mark={<StatusGlyph tone="ok" size={16} />} title={tList('done_title')}>
                <p>{counts}</p>
              </StandaloneOutcome>
            )}
            <AttestInvoiceList answers={answers} documentHref={(id) => `${API}/document/${encodeURIComponent(id)}`} />
            {page.waiting > page.invoices.length && (
              <p className="text-xs text-muted-foreground">{t('first_of', { shown: page.invoices.length, count: page.waiting })}</p>
            )}
          </>
        ) : answered && (answered.approved > 0 || answered.rejected > 0) ? (
          <EmptyState tone="done" icon={CheckCircleIcon} title={tList('done_title')} description={counts} />
        ) : page.attests ? (
          <EmptyState tone="done" icon={CheckCircleIcon} title={t('empty_title')} description={t('empty_body')} />
        ) : (
          <EmptyState icon={ClipboardDocumentCheckIcon} title={t('not_chosen_title')} description={t('not_chosen_body')} />
        )}
      </div>
    </>
  )
}
