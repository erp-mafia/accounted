'use client'

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useFormat } from '@/lib/hooks/use-format'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { BankIdQrCode } from '@/components/auth/BankIdQrCode'
import { BankIdMark } from '@/components/bankid/BankIdMark'
import { bankIdAutostartHref, detectBankIdDevice } from '@/components/bankid/autostart'
import {
  BANKID_MAX_POLL_MISSES,
  failedHintKey,
  pendingHintKey,
  useBankIdPoll,
  type BankIdMethod as Method,
  type BankIdSession as Session,
} from '@/components/bankid/signing-flow'
import {
  StandaloneFacts,
  StandaloneFrom,
  StandaloneHeading,
  StandaloneOutcome,
  StandalonePage,
  StandaloneSmall,
} from '@/components/standalone/StandalonePage'
import { SigningClientError, signingErrorBody, signingErrorCode } from '@/components/signing/signing-client'
import { attributionWordsFrom, formatActorAttribution } from '@/lib/attribution/format-actor'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { BankIdLinkDecision } from '@/lib/pending-operations/bankid-link/links'
import type { BankIdLinkClosedReason, BankIdLinkPageData, PaymentsLinkPageData } from '@/lib/pending-operations/bankid-link/subject'
import { formatCurrency } from '@/lib/utils'
import { createBankIdLinkClient } from './bankid-link-client'

/** The user agent has no change events: read once, nothing to subscribe to. */
const noSubscription = () => () => {}

interface Failure {
  hint: string | null
  code: string | null
  body: unknown
}

type Stage =
  | { kind: 'ready' }
  | { kind: 'signing'; decision: BankIdLinkDecision; session: Session; hint: string | null; startedAt: string }
  | { kind: 'failed'; failure: Failure }
  /** The link stopped resolving (expired, or it never existed): every call answers 404. */
  | { kind: 'link_gone' }

/** Codes that end a signing: anything else a poll answers is retried a few times. */
const DEFINITIVE_CODES = new Set([
  'BANKID_LINK_NO_ACCOUNT',
  'BANKID_LINK_NOT_ALLOWED',
  'BANKID_LINK_CHANGED',
  'BANKID_LINK_CLOSED',
  'SIGNING_EVIDENCE_INCOMPLETE',
  'SIGNING_SESSION_CONSUMED',
  'SIGNING_UNAVAILABLE',
])

/** Our copy per code; null for a code the server's own sentence covers. */
function codeKey(code: string | null): string | null {
  switch (code) {
    case 'BANKID_LINK_NO_ACCOUNT':
      return 'error_no_account'
    case 'BANKID_LINK_NOT_ALLOWED':
      return 'error_not_allowed'
    case 'BANKID_LINK_CHANGED':
      return 'error_changed'
    case 'SIGNING_EVIDENCE_INCOMPLETE':
    case 'SIGNING_SESSION_CONSUMED':
      return 'error_sign_again'
    case 'SIGNING_UNAVAILABLE':
      return 'error_unavailable'
    case 'SIGNING_RATE_LIMITED':
    case 'RATE_LIMITED':
      return 'error_rate_limited'
    case 'SIGNING_PROVIDER_ERROR':
      return 'error_provider'
    default:
      return null
  }
}

/** The copy of a closed link: the payments' own where they differ, else the shared. */
function closedKeys(kind: BankIdLinkPageData['kind'], reason: BankIdLinkClosedReason): { title: string; body: string } {
  if (kind === 'payment_orders' && (reason === 'approved' || reason === 'rejected' || reason === 'nothing_to_decide')) {
    return { title: `payments_closed_${reason}_title`, body: `payments_closed_${reason}_body` }
  }
  return { title: `closed_${reason}_title`, body: `closed_${reason}_body` }
}

/** A paying account as the page names it (the IBAN masked); empty when the payment states none. */
function payingAccountText(account: PaymentsLinkPageData['payments'][number]['paying_account']): string {
  return [account.name, account.bank_name, account.iban].filter(Boolean).join(' ')
}

/**
 * The payments of a person's approval, each with its account (what the
 * person confirms: in full, except an employee's, which anyone holding the
 * link sees masked, here and in the BankID text, and Accounted shows whole on
 * Att göra to whoever may decide it), why a person approves it, the day and
 * the invoice; then the total and the account they are paid from.
 */
function PaymentsFacts({ data, day }: { data: PaymentsLinkPageData; day: (iso: string) => string }) {
  const t = useTranslations('bankid_link_page')
  // Named once, below the list, when every payment is paid from the same cash
  // account; else on each payment. The server decides it by the account, not
  // by its name (namePayingAccounts), so two accounts that read alike are
  // never shown as one.
  const perPayment = !data.paying_account_shared
  // Numbered where it reads like another account in the approval (paying_account_ordinal).
  const payingLabel = (p: PaymentsLinkPageData['payments'][number]) => {
    const text = payingAccountText(p.paying_account) || t('payments_paying_fallback')
    return p.paying_account_ordinal ? t('payments_paying_numbered', { account: text, number: p.paying_account_ordinal }) : text
  }
  return (
    <>
      <ul className="mt-5 border-t-hairline text-sm" data-ph-mask="">
        {data.payments.map((p) => (
          <li key={p.payment_order_id} className="flex items-start justify-between gap-4 border-b-hairline py-2">
            <span className="min-w-0">
              <span className="block break-words">{p.payee_name || t('payments_payee_fallback')}</span>
              <span translate="no" className="block break-all font-medium tabular-nums text-strong">
                {p.payee_account ?? t('payments_no_account')}
              </span>
              {!p.account_in_full && <span className="block text-xs text-muted-foreground">{t('payments_account_in_app')}</span>}
              <span className="block text-xs text-muted-foreground">
                {[
                  t(`payments_reason_${p.reason}`),
                  p.execution_date ? t('payments_day', { date: day(p.execution_date) }) : null,
                  p.invoice_number ? t('payments_invoice', { number: p.invoice_number }) : null,
                  perPayment ? t('payments_from', { account: payingLabel(p) }) : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </span>
            <span translate="no" className="shrink-0 tabular-nums">
              {formatCurrency(p.amount, p.currency)}
            </span>
          </li>
        ))}
      </ul>
      {data.payments.length > 1 && data.total_amount != null && (
        <div className="flex items-center justify-between border-b-hairline py-2 text-sm" data-ph-mask="">
          <span className="font-medium text-strong">{t('payments_total')}</span>
          <span translate="no" className="font-medium tabular-nums text-strong">
            {formatCurrency(data.total_amount, data.currency)}
          </span>
        </div>
      )}
      {!perPayment && (
        <StandaloneFacts rows={[{ key: 'from', label: t('payments_fact_from'), value: data.payments[0] ? payingLabel(data.payments[0]) : t('payments_paying_fallback') }]} />
      )}
    </>
  )
}

export interface BankIdLinkPageProps {
  token: string
  /** What the server read for this request (lib/pending-operations/bankid-link/subject.ts describeBankIdLink). */
  initial: BankIdLinkPageData
}

/**
 * The page a person opens from a proposal's BankID link, without signing in:
 * what the proposal decides as it is now, either a supplier's new bank
 * details (the supplier, the invoice, the account on the supplier card and
 * the one the invoice states, both in full) or draft bank payments to an
 * account nobody confirmed (each payee, the account, an employee's masked,
 * why a person approves it, the amount, the day, the paying account); the
 * advice to check each account with the payee on a known channel, then
 * approve or reject, each with the person's own BankID (the animated QR, or
 * the BankID app on this device). The decision counts only when the BankID belongs to someone
 * who may approve the proposal; anyone else is told so and nothing is
 * decided. End states: the decision made here, a proposal decided elsewhere,
 * changed or with nothing left to decide, and a link that no longer opens.
 */
export function BankIdLinkPage({ token, initial }: BankIdLinkPageProps) {
  const t = useTranslations('bankid_link_page')
  const tSigning = useTranslations('signing_page')
  const tAttribution = useTranslations('attribution')
  const locale = useLocale() as ErrorLocale
  const { dateTime } = useFormat()
  const client = useMemo(() => createBankIdLinkClient(token), [token])
  const [data, setData] = useState<BankIdLinkPageData>(initial)
  const [stage, setStage] = useState<Stage>(() =>
    initial.state === 'open' && (initial.last_error_code === 'BANKID_LINK_NO_ACCOUNT' || initial.last_error_code === 'BANKID_LINK_NOT_ALLOWED')
      ? { kind: 'failed', failure: { hint: null, code: initial.last_error_code, body: null } }
      : { kind: 'ready' },
  )
  const [busy, setBusy] = useState<BankIdLinkDecision | null>(null)
  // The proposal changed under a signing: no new one until the page shows it as it is now.
  const [stale, setStale] = useState(false)
  // A phone carries the BankID app itself: the same-device button leads there.
  const mobile = useSyncExternalStore(noSubscription, () => detectBankIdDevice().mobile, () => false)
  const [methodChoice, setMethodChoice] = useState<Method | null>(null)
  const method: Method = methodChoice ?? (mobile ? 'same_device' : 'qr')

  const moment = (iso: string) => dateTime(new Date(iso), { dateStyle: 'long', timeStyle: 'short' })
  const day = (iso: string) => dateTime(new Date(iso), { dateStyle: 'long' })
  const platform = data.platform_name
  const payments = data.kind === 'payment_orders' ? data : null
  const onePayment = payments?.payments.length === 1 ? payments.payments[0] : null
  // Who is paid and to which account, as the heading and the BankID dialog name them.
  const supplier = data.kind === 'supplier_payee' ? data.supplier_name || t('supplier_fallback') : ''
  const payee = onePayment ? onePayment.payee_name || t('payments_payee_fallback') : supplier
  const account = data.kind === 'supplier_payee' ? (data.invoice_account ?? '') : (onePayment?.payee_account ?? '')

  // Only the newest read counts: an older answer never replaces newer details or ends `stale`.
  const reads = useRef(0)
  const refresh = useCallback(async () => {
    const read = ++reads.current
    try {
      const next = await client.describe()
      if (read !== reads.current) return
      setData(next)
      setStale(false)
    } catch (error) {
      if (read !== reads.current) return
      if (error instanceof SigningClientError && error.status === 404) setStage({ kind: 'link_gone' })
    }
  }, [client])

  /** A refused call: the link gone, the proposal moved on (read again), or a failure to show. */
  const refused = useCallback(
    (error: unknown): Stage => {
      const code = signingErrorCode(error)
      if (error instanceof SigningClientError && error.status === 404) return { kind: 'link_gone' }
      if (code === 'BANKID_LINK_CLOSED') {
        void refresh()
        return { kind: 'ready' }
      }
      // The proposal changed while BankID was open: no new signing until the page shows it as it is now.
      if (code === 'BANKID_LINK_CHANGED') {
        setStale(true)
        void refresh()
      }
      return { kind: 'failed', failure: { hint: null, code, body: signingErrorBody(error) } }
    },
    [refresh],
  )

  async function begin(decision: BankIdLinkDecision) {
    setBusy(decision)
    try {
      const started = await client.start(decision)
      setStage({
        kind: 'signing',
        decision,
        session: { autoStartToken: started.auto_start_token, qrStartToken: started.qr_start_token, qrStartSecret: started.qr_start_secret },
        hint: null,
        startedAt: started.started_at,
      })
    } catch (error) {
      setStage(refused(error))
    } finally {
      setBusy(null)
    }
  }

  function cancelSigning() {
    // The dialog closes at once and polling stops with it. The stop names this
    // signing, so it never ends one started after it; whether it reaches
    // BankID or not, a new start cancels a running signing first.
    const startedAt = stage.kind === 'signing' ? stage.startedAt : null
    setStage({ kind: 'ready' })
    // A stop that failed, or came after the decision, is answered by reading the link again: the page shows where it stands.
    if (startedAt) void client.cancel(startedAt).catch(() => refresh())
  }

  // A decision another request is still writing: read it again every 2 s, through failed reads too, until its outcome is known.
  const deciding = data.state === 'decided' && data.decision !== null && data.decision.outcome === null && stage.kind !== 'link_gone'
  useEffect(() => {
    if (!deciding) return
    // One read at a time: the next is scheduled when the last has answered or failed.
    let stopped = false
    let timer = 0
    const tick = async () => {
      await refresh()
      if (!stopped) timer = window.setTimeout(() => void tick(), 2000)
    }
    timer = window.setTimeout(() => void tick(), 2000)
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [deciding, refresh])

  // Poll while BankID is open (useBankIdPoll). A pending answer may carry
  // fresh QR tokens; any other ends the signing, and the reread shows where
  // the proposal stands.
  useBankIdPoll(
    stage.kind === 'signing',
    (signal) => client.poll(signal),
    (answer) => {
      if (answer.state === 'pending') {
        setStage((prev) =>
          prev.kind === 'signing'
            ? {
                ...prev,
                hint: answer.hint_code ?? prev.hint,
                session:
                  answer.qr_start_token && answer.qr_start_secret
                    ? { ...prev.session, qrStartToken: answer.qr_start_token, qrStartSecret: answer.qr_start_secret }
                    : prev.session,
              }
            : prev,
        )
        return true
      }
      // A decision shows at once; the reread adds the name in the BankID and the time.
      if (answer.state === 'decided') {
        const { decision, outcome, outcome_code } = answer
        setData((prev) => ({ ...prev, state: 'decided', decision: { decision, outcome, outcome_code, decided_at: new Date().toISOString(), name: null } }))
      }
      setStage(answer.state === 'failed' ? { kind: 'failed', failure: { hint: answer.hint_code, code: answer.code, body: null } } : { kind: 'ready' })
      if (answer.state !== 'failed') void refresh()
      return false
    },
    (error, misses) => {
      const code = signingErrorCode(error)
      const gone = error instanceof SigningClientError && error.status === 404
      if (gone || (code && DEFINITIVE_CODES.has(code))) {
        setStage(refused(error))
        return false
      }
      if (misses < BANKID_MAX_POLL_MISSES) return true
      setStage({ kind: 'failed', failure: { hint: null, code: code ?? 'SIGNING_PROVIDER_ERROR', body: null } })
      return false
    },
  )

  function failureText(failure: Failure): string {
    const key = codeKey(failure.code)
    if (key) return t(key, { platform, company: data.company_name })
    const hintKey = failedHintKey(failure.hint)
    if (hintKey) return tSigning(hintKey)
    return getErrorMessage(failure.body, { locale, fallback: tSigning('error_generic') })
  }

  const proposer = formatActorAttribution(
    {
      actorType: data.proposed_by.actor_type,
      actorLabel: data.proposed_by.actor_label,
      personName: data.proposed_by.person_name,
    },
    attributionWordsFrom((key, values) => tAttribution(key, values)),
  )
  let facts: React.ReactNode
  if (data.kind === 'payment_orders') {
    facts = <PaymentsFacts data={data} day={day} />
  } else {
    const invoiceLabel = data.invoice_number ?? (data.arrival_number != null ? t('invoice_arrival', { number: String(data.arrival_number) }) : null)
    facts = (
      <StandaloneFacts
        className="mt-5"
        rows={[
          { key: 'supplier', label: t('fact_supplier'), value: supplier },
          invoiceLabel ? { key: 'invoice', label: t('fact_invoice'), value: invoiceLabel } : null,
          data.total != null ? { key: 'amount', label: t('fact_amount'), value: formatCurrency(data.total, data.currency) } : null,
          data.due_date ? { key: 'due', label: t('fact_due'), value: day(data.due_date) } : null,
          { key: 'card', label: t('fact_card_account'), value: data.card_account ?? t('no_card_account') },
          {
            key: 'invoice_account',
            label: t('fact_invoice_account'),
            value: <span className="font-medium text-strong">{account}</span>,
          },
          { key: 'updates_card', label: t('fact_updates_card'), value: data.updates_supplier_card ? t('yes') : t('no') },
        ]}
      />
    )
  }
  const count = payments?.payments.length ?? 0

  let body: React.ReactNode
  if (stage.kind === 'link_gone') {
    body = (
      <StandaloneOutcome className="mt-5 border-t-hairline pt-4" title={t('invalid_title')}>
        {t('invalid_body')}
      </StandaloneOutcome>
    )
  } else if (data.state === 'decided' && data.decision) {
    const decided = data.decision
    const by = decided.name ? t('decided_by', { name: decided.name, date: moment(decided.decided_at) }) : t('decided_at', { date: moment(decided.decided_at) })
    if (decided.outcome === 'committed') {
      body = (
        <StandaloneOutcome
          className="mt-5 border-t-hairline pt-4"
          mark={<StatusGlyph tone="ok" size={16} />}
          title={payments ? t('payments_done_approved_title', { count }) : t('done_approved_title')}
        >
          <span data-ph-mask="">
            {payments ? t('payments_done_approved_body', { platform }) : t('done_approved_body')} {by}
          </span>
        </StandaloneOutcome>
      )
    } else if (decided.outcome === 'rejected') {
      body = (
        <StandaloneOutcome className="mt-5 border-t-hairline pt-4" mark={<StatusGlyph tone="ok" size={16} />} title={t('done_rejected_title')}>
          <span data-ph-mask="">
            {payments ? t('payments_done_rejected_body') : t('done_rejected_body')} {by}
          </span>
        </StandaloneOutcome>
      )
    } else if (decided.outcome === null) {
      body = (
        <StandaloneOutcome className="mt-5 border-t-hairline pt-4" title={t('deciding_title')}>
          {t('deciding_body')}
        </StandaloneOutcome>
      )
    } else {
      body = (
        <StandaloneOutcome className="mt-5 border-t-hairline pt-4" title={t('done_refused_title')}>
          {t('done_refused_body', { platform })}
        </StandaloneOutcome>
      )
    }
  } else if (data.state === 'closed') {
    const keys = closedKeys(data.kind, data.closed_reason ?? 'other')
    body = (
      <StandaloneOutcome className="mt-5 border-t-hairline pt-4" title={t(keys.title)}>
        {t(keys.body, { platform })}
      </StandaloneOutcome>
    )
  } else {
    body = (
      <section className="mt-5 flex flex-col gap-3">
        <p className="text-sm text-foreground">{payments ? t('payments_check_advice') : t('check_advice')}</p>
        {stage.kind === 'failed' && (
          <p role="alert" className="text-sm text-destructive">
            {failureText(stage.failure)}
          </p>
        )}
        {stale && (
          <Button variant="outline" className="w-full" onClick={() => void refresh()}>
            {t('reload_details')}
          </Button>
        )}
        <Button size="lg" className="w-full" onClick={() => void begin('approve')} loading={busy === 'approve'} disabled={busy !== null || stale}>
          {t('approve')}
        </Button>
        <Button size="lg" variant="outline" className="w-full" onClick={() => void begin('reject')} loading={busy === 'reject'} disabled={busy !== null || stale}>
          {t('reject')}
        </Button>
        <p className="text-xs text-muted-foreground">{t('who_may', { company: data.company_name, platform })}</p>
      </section>
    )
  }

  const scanned = stage.kind === 'signing' && stage.hint === 'userSign'
  const otherMethod: Method = method === 'qr' ? 'same_device' : 'qr'
  const open = data.state === 'open' && stage.kind !== 'link_gone'

  return (
    <StandalonePage width="link" brand={false}>
      <StandaloneFrom name={data.company_name} logo={data.logo_url} via={tSigning('via', { platform })} />
      <StandaloneHeading
        className="mt-5"
        eyebrow={payments ? t('payments_eyebrow') : t('eyebrow')}
        title={
          payments ? (
            onePayment ? (
              // The payee may be a person (an employee's salary): kept out of session replays.
              <span data-ph-mask="">{t('payments_title_one', { payee })}</span>
            ) : (
              t('payments_title', { count })
            )
          ) : (
            t('title', { supplier })
          )
        }
        sub={
          <span data-ph-mask="">
            {payments ? t('payments_sub', { proposer, date: day(data.proposed_at) }) : t('sub', { proposer, supplier, date: day(data.proposed_at) })}
          </span>
        }
      />
      {facts}
      {body}
      <StandaloneSmall>{open ? t('expires', { date: moment(data.expires_at) }) : t('footer')}</StandaloneSmall>
      <Dialog
        open={stage.kind === 'signing'}
        onOpenChange={(next) => {
          if (!next) cancelSigning()
        }}
      >
        <DialogContent size="confirm">
          {stage.kind === 'signing' && (
            <div className="flex flex-col items-center gap-4 text-center">
              <div className="flex items-center gap-2">
                <BankIdMark />
                <DialogTitle className="text-xl">{tSigning('signing_title')}</DialogTitle>
              </div>
              <DialogDescription className="text-[13px]" data-ph-mask="">
                {payments
                  ? stage.decision === 'approve'
                    ? onePayment
                      ? t('payments_signing_approve_one', { payee, account })
                      : t('payments_signing_approve', { count })
                    : t('payments_signing_reject')
                  : stage.decision === 'approve'
                    ? t('signing_approve', { supplier, account })
                    : t('signing_reject', { supplier, account })}
              </DialogDescription>
              {method === 'qr' && !scanned && <BankIdQrCode qrStartToken={stage.session.qrStartToken} qrStartSecret={stage.session.qrStartSecret} />}
              <p className="text-[13px]" role="status" aria-live="polite">
                {tSigning(pendingHintKey(stage.hint, method))}
              </p>
              {method === 'same_device' && !scanned && (
                <Button asChild size="lg">
                  <a href={bankIdAutostartHref(stage.session.autoStartToken)}>{tSigning('open_bankid')}</a>
                </Button>
              )}
              <Button variant="outline" onClick={cancelSigning}>
                {tSigning('cancel_signing')}
              </Button>
              {!scanned && (
                <button type="button" className={QUIET_LINK_CLASS} onClick={() => setMethodChoice(otherMethod)}>
                  {method === 'qr' ? tSigning('switch_to_same_device') : tSigning('switch_to_qr')}
                </button>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </StandalonePage>
  )
}
