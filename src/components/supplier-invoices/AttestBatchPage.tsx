'use client'

import { useTranslations } from 'next-intl'
import { useBranding } from '@/lib/branding/brand-context'
import {
  StandaloneFrom,
  StandaloneHeading,
  StandaloneOutcome,
  StandalonePage,
  StandaloneSmall,
} from '@/components/standalone/StandalonePage'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import type { AttestBatchPageData } from '@/lib/supplier-invoices/attest-batch-route'
import { formatCurrency, formatDate } from '@/lib/utils'
import { AttestInvoiceList, supplierOf, useAttestAnswers } from './AttestInvoiceList'

/**
 * The page the batched attest mail opens, without a login: every invoice the
 * mail listed, each ticked, with the account it lands on and its document a
 * click away. One button attests them all; an invoice can be left for later
 * (untick it) or rejected with a reason. The answers go through the link's
 * token route as the attester's own, invoice by invoice, and the page shows
 * how each went.
 */
export function AttestBatchPage({ token, initial }: { token: string; initial: AttestBatchPageData }) {
  const t = useTranslations('attest_batch_page')
  const tView = useTranslations('attest_view')
  const tSigning = useTranslations('signing_page')
  const { appName } = useBranding()
  const answers = useAttestAnswers({ initial, url: `/api/attest/lista/${encodeURIComponent(token)}/decisions` })
  const { page: data, open, answered, error } = answers

  const [only] = data.invoices
  // Said once above the list where one person registered them all, else on each row.
  const sameRegistrant = data.invoices.every((i) => i.registered_by === only?.registered_by) ? (only?.registered_by ?? null) : null
  const title =
    data.invoices.length === 1 && only
      ? t('title_one', { supplier: supplierOf(only, tView), amount: formatCurrency(only.total, only.currency) })
      : t('title_many', { count: data.invoices.length })

  return (
    <StandalonePage width="form" brand={false}>
        <StandaloneFrom name={data.company_name} via={tSigning('via', { platform: appName })} />
        <StandaloneHeading
          className="mt-5"
          title={<span data-ph-mask="">{title}</span>}
          sub={[sameRegistrant && t('registered_by_all', { name: sameRegistrant }), data.kind === 'reminder' ? t('lead_reminder') : t('lead')].filter(Boolean).join(' ')}
        />

        <AttestInvoiceList
          className="mt-5"
          answers={answers}
          registrantSaid={sameRegistrant !== null}
          documentHref={(id) => `/api/attest/lista/${encodeURIComponent(token)}/document/${encodeURIComponent(id)}`}
        />

        {answered && (
          <StandaloneOutcome className="mt-4" mark={<StatusGlyph tone="ok" size={16} />} title={t('done_title')}>
            {t('done_counts', { approved: answered.approved, rejected: answered.rejected })}
          </StandaloneOutcome>
        )}

        {open.length > 0 && (
          <section className="mt-4 flex flex-col gap-3">
            {error && <AttnLine>{error}</AttnLine>}
            <Button
              type="button"
              size="lg"
              className="w-full"
              onClick={() => void answers.submit()}
              loading={answers.busy}
              disabled={!answers.canSubmit}
            >
              {answers.submitLabel}
            </Button>
            <StandaloneSmall className="mt-0">{t('expires', { date: formatDate(data.expires_at) })}</StandaloneSmall>
          </section>
        )}
    </StandalonePage>
  )
}
