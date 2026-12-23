'use client'

import type { ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { ArrowTopRightOnSquareIcon, ExclamationCircleIcon } from '@/components/icons'
import { DeclarationSection } from '@/components/reports/declaration-parts'
import { timeOfDayStockholm, todayIsoStockholm } from '@/lib/dates/iso'
import type { ErrorLocale } from '@/lib/errors/get-error-message'
import {
  failureFrom,
  filingView,
  STATUS_KEYS,
  type Attempt,
  type Failure,
  type Overview,
  type Received,
  type Refusal,
  type SendQuestions,
  type Sent,
  type StatusRow,
} from '@/components/reports/income-tax-filing'

/**
 * How the send step (IncomeTaxSkatteverketStatus) words an INK2 or INK3 at
 * Skatteverket. The facts are the server's and the rules are filingView's
 * (income-tax-filing.ts); these parts only word them, so every state can be
 * rendered from its facts.
 */

/** The moment in Swedish time, "2026-05-04 12:00": the app's date format, the same in both languages. */
function timeOf(iso: string): string {
  const at = new Date(iso)
  return `${todayIsoStockholm(at)} ${timeOfDayStockholm(at)}`
}

/** Skatteverket's words for the year's status, with the day it gives. */
function useStatusWords(): (row: StatusRow) => string {
  const t = useTranslations('income_tax_filing')
  return (row) => {
    const key = STATUS_KEYS[row.status]
    const status = key ? t(key) : row.status
    return row.statusDatum ? t('status_with_date', { status, date: row.statusDatum }) : status
  }
}

/**
 * The year's return at Skatteverket and the send step: whether it is filed,
 * what waits or went wrong, and what can be done. What the terms want the
 * product to say (Allmänna villkor Inkomstdeklaration 2-4 avsnitt 8) decides
 * what stands here and what stands behind the "?" (FilingHelp). Two points are
 * to be highlighted ("framhävas") and are never hidden: that sending is not
 * filing, and that the return is reviewed and filed with e-legitimation on
 * Mina sidor. So are whether the underlag was saved, why not, and what the
 * deep link is for.
 */
export function FilingPanel({
  overview,
  sent,
  checkFailed,
  loginFailed = null,
  busy,
  unsaved,
  locked,
  lockedTitle,
  onSend,
  onCheck,
  onLogIn,
  otherWay,
  unsavedHint,
}: {
  overview: Overview
  /** The last send of the visit, or null. */
  sent: Sent | null
  /** What went wrong with the last status check, or null. */
  checkFailed: Refusal | null
  /** Why the BankID login the person came back from did not work, or null. */
  loginFailed?: string | null
  busy: 'checking' | 'sending' | null
  /** The page holds figures that are not saved. */
  unsaved: boolean
  /** The person may look and not act (a viewer). */
  locked: boolean
  lockedTitle: string | undefined
  onSend: () => void
  onCheck: () => void
  /** Log in with BankID and come back to go on with what was pressed. */
  onLogIn: () => void
  /** The button for filing without this step, beside the one that sends. */
  otherWay?: ReactNode
  /** Where the figures that are not saved are, after the sentence that asks to save them. */
  unsavedHint?: ReactNode
}) {
  const t = useTranslations('income_tax_filing')
  const locale = useLocale() as ErrorLocale
  const { stored, form, raTom } = overview
  const statusWords = useStatusWords()
  const { received, notFiled, filingMayNotShow, saved, stale, refused, unclear, notSaved, failed, sendIsNext } = filingView(overview, sent)

  const failures: Failure[] = [
    ...(failed?.kind === 'refused' ? [failureFrom(failed.refusal, { locale, fallback: t('send_failed') })] : []),
    ...(failed?.kind === 'lost' ? [{ message: t('send_unclear'), connect: false, errors: [] }] : []),
    ...(checkFailed ? [failureFrom(checkFailed, { locale, fallback: t('check_failed') })] : []),
    ...(loginFailed ? [{ message: loginFailed, connect: true, errors: [] }] : []),
  ]
  const heading =
    stored === null
      ? t('never_checked')
      : !stored.current
        ? t('none_listed')
        : notFiled
          ? t('not_filed')
          : statusWords(stored.current)
  const statusFiled = stored?.current ? STATUS_KEYS[stored.current.status] === 'status_filed' : false
  // An underlag that waits says both highlighted points itself: it is not
  // filed until signed, and its link is where it is signed.
  const saidByUnderlag = saved?.state === 'waiting' && received !== 'final_tax'
  // Without the login nothing else here works, so it is the one filled button.
  const logInFirst = failures.some(({ connect }) => connect)

  return (
    <DeclarationSection title={t('title')} help={<FilingHelp form={form} stored={stored} />}>
      <div className="space-y-4 text-sm">
        {/* What Skatteverket has comes first once it has something; until then
            it is the small line at the end. */}
        {received && (
          <p className="flex items-center gap-2 font-medium">
            {statusFiled && <StatusGlyph tone="ok" size={16} />}
            {heading}
          </p>
        )}

        {saved && (
          <SavedUnderlag saved={saved} stale={stale} refused={refused} received={received} signIsNext={!logInFirst} />
        )}
        {unclear && (
          <p>
            {t('attempt_unclear', { time: timeOf(unclear.createdAt) })} {t('send_replace')}
          </p>
        )}
        {notSaved && <NotSavedAttempt attempt={notSaved} raTom={raTom} />}
        {!saidByUnderlag && <p className="max-w-2xl">{t('send_intro')}</p>}

        {unsaved && (
          <p>
            {t('save_first')} {unsavedHint}
          </p>
        )}
        {failures.map(({ message, errors }) => (
          <div key={message} role="alert" className="space-y-1 text-destructive">
            <div className="flex items-start gap-2">
              <ExclamationCircleIcon className="mt-1 h-4 w-4 shrink-0" />
              {message}
            </div>
            {errors.length > 0 && (
              <div className="pl-5">
                <FindingList items={errors} />
              </div>
            )}
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-2">
          {logInFirst && (
            <Button onClick={onLogIn} disabled={locked || unsaved || busy !== null} title={lockedTitle}>
              {t('connect_action')}
            </Button>
          )}
          <Button
            variant={sendIsNext && !logInFirst ? 'default' : 'outline'}
            onClick={onSend}
            loading={busy === 'sending'}
            disabled={locked || unsaved || busy !== null}
            title={lockedTitle}
          >
            {saved ? t('send_again_action') : t('send_action')}
          </Button>
          {otherWay}
        </div>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <p>
            {!received && <>{heading}. </>}
            {stored && t('checked_on', { time: timeOf(stored.checkedAt) })} {filingMayNotShow && t('filing_may_not_show')}
          </p>
          <Button
            variant="link"
            className="text-xs"
            onClick={onCheck}
            loading={busy === 'checking'}
            disabled={locked || busy !== null}
            title={lockedTitle}
          >
            {t('check_action')}
          </Button>
        </div>
      </div>
    </DeclarationSection>
  )
}

/**
 * What stands behind the panel's "?" (convention 7): what a person can look
 * up and need not read before acting. Skatteverket's audit logging is here
 * too: the user is to be told of it (terms avsnitt 8 d), which is not one of
 * the points to be highlighted, and the Moms page has it in the same place
 * (VatFilingHelp).
 */
export function FilingHelp({ form, stored }: Pick<Overview, 'form' | 'stored'>) {
  const t = useTranslations('income_tax_filing')
  const statusWords = useStatusWords()
  return (
    <div className="space-y-2">
      <p>
        <Topic>{t('help_status')}</Topic>{' '}
        {stored?.current
          ? t('status_at_skatteverket', { status: statusWords(stored.current) })
          : t('updated_nightly')}{' '}
        {t('roles')}
      </p>
      <p>
        <Topic>{t('help_signing')}</Topic> {t('send_signers')} {form === 'INK3' && t('send_signers_ink3')} {t('nobody_is_told')}
      </p>
      <p>
        <Topic>{t('help_content')}</Topic> {t(form === 'INK2' ? 'send_content_ink2' : 'send_content_ink3')} {t('send_replace')}
      </p>
      <p>
        <Topic>{t('help_logging')}</Topic> {t('send_audit')}
      </p>
    </div>
  )
}

/** The word that says what a paragraph of the help is about. */
function Topic({ children }: { children: ReactNode }) {
  return <span className="font-medium">{children}:</span>
}

/**
 * The newest underlag in the company's eget utrymme: when it was saved (terms
 * avsnitt 8), what Skatteverket has received since, and the way to sign it
 * while it waits. One that waits beside a return already filed corrects it,
 * and says so: the panel's heading says the year is filed. Once a return has
 * come in the link is there to look: the status names a day and no underlag
 * (savedUnderlagState), so only Mina sidor shows whether one still waits.
 */
function SavedUnderlag({
  saved,
  stale,
  refused,
  received,
  signIsNext,
}: {
  saved: Attempt
  stale: boolean | null
  refused: string[] | null
  received: Received
  /** False while the BankID login answers what was just pressed: that is the filled button. */
  signIsNext: boolean
}) {
  const t = useTranslations('income_tax_filing')
  const time = timeOf(saved.createdAt)
  const waiting = saved.state === 'waiting'
  const heading =
    saved.state === 'filed'
      ? t('saved_filed', { time })
      : received === 'final_tax'
        ? t('saved_final_tax', { time })
        : !waiting
          ? t('saved_unclear', { time })
          : received === 'filed'
            ? t('saved_correction', { time })
            : t('saved_at', { time })
  return (
    <div className="space-y-2 rounded-lg bg-secondary/25 px-3 py-2 bg-control shadow-raised">
      <p className="text-[13px] font-medium">{heading}</p>
      {saved.signingUrl ? (
        <>
          <p className="text-xs leading-snug">{waiting ? t('sign_purpose') : t('look_purpose')}</p>
          {/* The figures have changed, or what stops a new underlag comes first: not the signature. */}
          <Button
            asChild
            variant={signIsNext && waiting && stale !== true && refused === null ? 'default' : 'outline'}
            className="gap-2"
          >
            <a href={saved.signingUrl} target="_blank" rel="noopener noreferrer">
              <ArrowTopRightOnSquareIcon className="h-4 w-4" />
              {waiting ? t('sign_action') : t('look_action')}
            </a>
          </Button>
        </>
      ) : (
        <p className="text-xs leading-snug">{waiting ? t('no_link') : t('look_no_link')}</p>
      )}
      {stale === true && (
        <p className="text-xs leading-snug text-foreground">{waiting ? t('stale') : t('stale_after_filing')}</p>
      )}
      {refused && (
        <div className="space-y-1 text-xs leading-snug text-foreground">
          <p>{t('refused_today')}</p>
          <FindingList items={refused} />
        </div>
      )}
    </div>
  )
}

/** The newest attempt when Skatteverket answered that it was not saved: that, "tydligt", and why (terms avsnitt 8). */
function NotSavedAttempt({ attempt, raTom }: { attempt: Attempt; raTom: string }) {
  const t = useTranslations('income_tax_filing')
  const time = timeOf(attempt.createdAt)
  const why =
    attempt.outcome === 'refused'
      ? t('not_saved_refused')
      : attempt.outcome === 'not_found'
        ? t('not_saved_not_found', { date: raTom })
        : attempt.outcome === 'not_open'
          ? attempt.opensOn
            ? t('not_saved_opens_on', { date: attempt.opensOn })
            : t('not_saved_not_open')
          : t('not_saved_request')
  return (
    <div className="space-y-1 text-foreground">
      <p>
        {t('last_attempt_not_saved', { time })} {why}
      </p>
      {attempt.outcome === 'refused' && attempt.errors && <FindingList items={attempt.errors} />}
    </div>
  )
}

/** Sentences from Skatteverket or the declaration, one per line. */
function FindingList({ items }: { items: readonly string[] }) {
  return (
    <ul className="list-disc space-y-1 pl-5">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  )
}

/**
 * The dialog that asks before the return is sent, for useDestructiveConfirm:
 * what Skatteverket already has, and the declaration's warnings in full, so
 * the person decides with them in front of them.
 */
export function useSendQuestionsDialog(): (
  questions: SendQuestions,
  form: 'INK2' | 'INK3',
) => {
  title: string
  description: string
  confirmLabel: string
  cancelLabel: string
  variant: 'warning'
  children: ReactNode
} {
  const t = useTranslations('income_tax_filing')
  const tCommon = useTranslations('common')
  const filedKeys = { filed: 'confirm_filed', final_tax: 'confirm_final_tax', unread: 'confirm_unread' } as const
  return ({ filed, warnings }, form) => ({
    title: t('confirm_title'),
    description: [
      ...(filed ? [t(filedKeys[filed])] : []),
      ...(warnings.length > 0
        ? [t(form === 'INK2' ? 'confirm_warnings_ink2' : 'confirm_warnings_ink3', { count: warnings.length })]
        : []),
    ].join('\n\n'),
    confirmLabel: t('confirm_action'),
    cancelLabel: tCommon('cancel'),
    variant: 'warning',
    children:
      warnings.length > 0 ? (
        <div className="text-[13px] leading-5">
          <FindingList items={warnings} />
        </div>
      ) : null,
  })
}
