'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useBranding } from '@/lib/branding/brand-context'
import {
  StandaloneFile,
  StandaloneFrom,
  StandaloneHeading,
  StandaloneOutcome,
  StandalonePage,
  StandaloneSmall,
} from '@/components/standalone/StandalonePage'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { AttestLinkPageData } from '@/lib/supplier-invoices/attest-link-route'
import { NO_REJECTION, rejectionComment, type AttestRejection } from '@/lib/supplier-invoices/attest-reject-reason'
import { formatCurrency, formatDate } from '@/lib/utils'
import { AttestFacts } from './attest/AttestFacts'
import { RejectFields } from './attest/RejectFields'

/**
 * The page an attester opens from the attest mail, without an Accounted
 * login: the invoice with its PDF, the same facts as the attest view in the
 * app, and the same two answers. The decision goes through the link's token
 * route as the attester's own.
 */
export function AttestLinkPage({
  token,
  initial: data,
  preselected,
}: {
  token: string
  initial: AttestLinkPageData
  /** The button the mail's link came from: it only chooses which answer is offered first. */
  preselected: 'approve' | 'reject' | null
}) {
  const t = useTranslations('attest_link_page')
  const tView = useTranslations('attest_view')
  const tSigning = useTranslations('signing_page')
  const tCommon = useTranslations('common')
  const { appName } = useBranding()
  const locale = useLocale() as ErrorLocale
  // An attester whose limit does not cover the invoice may still say no: only the no is offered then.
  const [rejection, setRejection] = useState<AttestRejection | null>(
    data.may_reject && (preselected === 'reject' || !data.may_approve) ? NO_REJECTION : null,
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<{ decision: 'approved' | 'rejected'; attested: boolean; remaining: number } | null>(null)

  const { invoice } = data
  const overLimit = data.reason === 'limit' || data.reason === 'key_limit'
  const comment = rejection && rejectionComment(rejection, (reason) => tView(`reject_${reason}`))

  async function submit() {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/attest/${encodeURIComponent(token)}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: rejection ? 'reject' : 'approve', comment }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok || !body?.data) {
        setError(getErrorMessage(body, { statusCode: res.status, locale, context: 'supplier_invoice' }))
        return
      }
      setDone({ decision: body.data.decision, attested: !!body.data.attested, remaining: Number(body.data.remaining_count ?? 0) })
    } catch (err) {
      setError(getErrorMessage(err, { locale, context: 'supplier_invoice' }))
    } finally {
      setBusy(false)
    }
  }

  const documentHref = `/api/attest/${encodeURIComponent(token)}/document`
  const open = !done && data.state === 'open'

  let decisionBlock: React.ReactNode
  if (done) {
    decisionBlock = (
      <StandaloneOutcome
        className="mt-5"
        mark={done.decision === 'approved' ? <StatusGlyph tone="ok" size={16} /> : undefined}
        title={
          done.decision === 'rejected'
            ? tView('done_rejected')
            : done.attested
              ? tView('done_attested')
              : tView('done_waiting', { count: done.remaining })
        }
      />
    )
  } else if (!open || (!data.may_approve && !data.may_reject)) {
    const state =
      data.state === 'attested'
        ? t('state_attested')
        : data.state === 'closed'
          ? t('state_closed')
          : data.reason === 'already_given'
            ? t('state_already_given')
            : data.reason === 'registrant'
              ? t('state_registrant')
              : overLimit
                ? tView('over_limit')
                : data.reason === 'other_step'
                  ? t('state_other_step')
                  : t('state_not_allowed')
    decisionBlock = <StandaloneOutcome className="mt-5" title={state} />
  } else {
    const note = !data.may_approve && overLimit ? tView('over_limit') : data.acts_for_name ? tView('acts_for', { name: data.acts_for_name }) : null
    decisionBlock = (
      <section className="mt-5 flex flex-col gap-3">
        {note && (
          <p className="text-sm text-muted-foreground" data-ph-mask="">
            {note}
          </p>
        )}
        {rejection && <RejectFields value={rejection} onChange={setRejection} disabled={busy} />}
        {error && <AttnLine>{error}</AttnLine>}
        <Button type="button" size="lg" className="w-full" onClick={() => void submit()} loading={busy} disabled={rejection !== null && !comment}>
          {rejection ? tView('reject') : tView('approve')}
        </Button>
        {/* The other answer, quiet: the no opens its reasons, and back again. */}
        {data.may_approve && data.may_reject && (
          <Button type="button" variant="ghost" size="lg" className="w-full" disabled={busy} onClick={() => setRejection(rejection ? null : NO_REJECTION)}>
            {rejection ? tCommon('cancel') : tView('reject')}
          </Button>
        )}
      </section>
    )
  }

  return (
    <StandalonePage width="link" brand={false}>
      <StandaloneFrom name={data.company_name} via={tSigning('via', { platform: appName })} />
      <StandaloneHeading
        className="mt-5"
        title={<span data-ph-mask="">{t('title', { supplier: invoice.supplier_name ?? tView('supplier'), amount: '' }).trim()}</span>}
      />
      <p className="mt-2 font-display text-2xl tabular-nums text-strong" data-ph-mask="">
        {formatCurrency(invoice.total, invoice.currency)}
      </p>
      <p className="mt-1 text-xs text-muted-foreground" data-ph-mask="">
        {[
          invoice.supplier_invoice_number ? tView('invoice', { number: invoice.supplier_invoice_number }) : tView('arrival', { number: invoice.arrival_number }),
          data.facts?.what,
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
      <AttestFacts className="mt-5" facts={data.facts} due={invoice.due_date} registeredBy={data.registered_by} />
      {(data.stage || data.remaining_names.length > 0) && open && (
        <p className="mt-2 text-xs text-muted-foreground" data-ph-mask="">
          {[
            data.stage ? t(data.stage === 'pre' ? 'stage_pre' : 'stage_final') : null,
            data.remaining_names.length > 0 ? t(data.mode === 'all' ? 'waiting_all' : 'waiting_any', { names: data.remaining_names.join(', ') }) : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}
      <div className="mt-4">
        {invoice.has_document ? (
          <StandaloneFile name={t('document_title')} href={documentHref} openLabel={tCommon('open')} />
        ) : (
          <p className="text-xs text-muted-foreground">{t('no_document')}</p>
        )}
      </div>
      {decisionBlock}
      {open && <StandaloneSmall>{t('expires', { date: formatDate(data.expires_at) })}</StandaloneSmall>}
      {/* The file itself, inline where a screen has room for it: on a phone
          the row above opens it in the phone's own viewer. */}
      {invoice.has_document && (
        <iframe
          src={documentHref}
          title={t('document_title')}
          className="mt-5 hidden h-[560px] w-full rounded-lg bg-control shadow-raised sm:block"
        />
      )}
    </StandalonePage>
  )
}
