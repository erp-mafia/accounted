'use client'

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { BankIdQrCode } from '@/components/auth/BankIdQrCode'
import { BankIdMark } from '@/components/bankid/BankIdMark'
import { bankIdAutostartHref, detectBankIdDevice } from '@/components/bankid/autostart'
import { BANKID_MAX_POLL_MISSES, useBankIdPoll, type BankIdMethod } from '@/components/bankid/signing-flow'
import { BuildingLibraryIcon } from '@/components/icons'
import {
  StandaloneFrom,
  StandaloneHeading,
  StandaloneOutcome,
  StandalonePage,
  StandaloneSmall,
} from '@/components/standalone/StandalonePage'
import { Button } from '@/components/ui/button'
import { HelpPopover } from '@/components/ui/help-popover'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { Textarea } from '@/components/ui/textarea'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import { useBranding } from '@/lib/branding/brand-context'
import type { ClientLinkStep } from '@/lib/clients/connect-link/steps'
import type { ClientLinkStepView, ClientLinkView } from '@/lib/clients/connect-link/view'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn } from '@/lib/utils'
import { ClientLinkError, createClientLinkClient, type ClientLinkClient, type IdentifyStarted } from './client-link-client'
import { rememberClientLinkReturn } from './return-to-link'

const noSubscription = () => () => {}

/** The connections the page walks after the start, in order; the PEP answer is the start's own question. */
type ConnectionStep = Exclude<ClientLinkStep, 'kyc'>

const STEP_LOGO: Readonly<Record<Exclude<ConnectionStep, 'bank'>, string>> = {
  skatteverket: '/logos/skatteverket_color.svg',
  kivra: '/logos/kivra.png',
}

/** Steps that need the person's hand now: open, or Kivra waiting on its activation. */
function needsPerson(view: ClientLinkStepView): boolean {
  return view.state === 'open' || (view.step === 'kivra' && view.state === 'waiting')
}

function connectionSteps(view: ClientLinkView): Array<ClientLinkStepView & { step: ConnectionStep }> {
  return view.steps.filter((s): s is ClientLinkStepView & { step: ConnectionStep } => s.step !== 'kyc' && s.state !== 'unavailable')
}

/** The BankID hint for an identification that runs. */
function identifyHintKey(hint: string | null, method: BankIdMethod): string {
  switch (hint) {
    case 'userSign':
      return 'hint_user_identify'
    case 'started':
      return 'hint_started'
    case 'userCallConfirm':
    case 'userMrtd':
      return 'hint_follow_app'
    default:
      return method === 'qr' ? 'hint_scan_qr' : 'hint_open_app'
  }
}

type Identify =
  | { kind: 'idle'; failed: string | null }
  | { kind: 'running'; session: IdentifyStarted; hint: string | null }
  /** A BankID started earlier in this browser, found when the page opened: polled, without a QR or a button to open the app. */
  | { kind: 'resuming'; hint: string | null }

/**
 * The client connect link (/anslut/<token>): a company's representative,
 * without an Accounted account, identifies once with BankID, answers the
 * byrå's one question, and connects the bank, Skatteverket and Kivra in
 * order. One heading, one line, one thing to do per screen; a finished step
 * collapses to a check and the next one opens. Coming back to the tab asks
 * where things stand, so a step finished at Skatteverket or Kivra ticks by
 * itself.
 */
export function ClientLinkPage({ token, initial, identifyPending = false }: { token: string; initial: ClientLinkView; identifyPending?: boolean }) {
  const t = useTranslations('anslut')
  const tSigning = useTranslations('signing_page')
  const locale = useLocale() as ErrorLocale
  const { appName } = useBranding()
  const client = useMemo(() => createClientLinkClient(token), [token])
  const [view, setView] = useState<ClientLinkView>(initial)
  const [gone, setGone] = useState(false)

  const refused = useCallback(
    (error: unknown): string | null => {
      if (error instanceof ClientLinkError && error.status === 404) {
        setGone(true)
        return null
      }
      // The sitting ended (four hours, or another browser): back to the start, to identify again.
      if (error instanceof ClientLinkError && error.code === 'CLIENT_LINK_IDENTIFY_FIRST') {
        setView((current) => ({ ...current, person: null }))
        return null
      }
      return getErrorMessage(error instanceof ClientLinkError ? error.body : null, { locale, fallback: t('something_failed') })
    },
    [locale, t],
  )

  const refresh = useCallback(async () => {
    try {
      setView(await client.state())
    } catch (error) {
      refused(error)
    }
  }, [client, refused])

  // Back in the tab (from Skatteverket, Kivra or another app): where does it stand now.
  useEffect(() => {
    if (!view.person || view.finished) return
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [view.person, view.finished, refresh])

  if (gone) {
    return (
      <StandalonePage width="link">
        <StandaloneOutcome title={t('gone_title')}>{t('gone_body')}</StandaloneOutcome>
      </StandalonePage>
    )
  }

  const asksKyc = view.steps.some((s) => s.step === 'kyc' && s.state === 'open')
  const minutes = Math.max(2, connectionSteps(view).filter(needsPerson).length * 2)

  return (
    <StandalonePage width="link" brand={false}>
      <StandaloneFrom name={view.requester} via={tSigning('via', { platform: appName })} />
      {view.finished ? (
        <Done view={view} />
      ) : !view.person ? (
        <Start view={view} client={client} minutes={minutes} identifyPending={identifyPending} onIdentified={setView} refused={refused} />
      ) : asksKyc ? (
        <Question view={view} client={client} onAnswered={setView} refused={refused} />
      ) : (
        <Steps view={view} client={client} onView={setView} refresh={refresh} refused={refused} />
      )}
    </StandalonePage>
  )
}

// ---------------------------------------------------------------------------
// Start: who asks, what it is, BankID
// ---------------------------------------------------------------------------

function Start({
  view,
  client,
  minutes,
  identifyPending,
  onIdentified,
  refused,
}: {
  view: ClientLinkView
  client: ClientLinkClient
  minutes: number
  identifyPending: boolean
  onIdentified: (view: ClientLinkView) => void
  refused: (error: unknown) => string | null
}) {
  const t = useTranslations('anslut')
  const mobile = useSyncExternalStore(noSubscription, () => detectBankIdDevice().mobile, () => false)
  const [methodChoice, setMethodChoice] = useState<BankIdMethod | null>(null)
  const method: BankIdMethod = methodChoice ?? (mobile ? 'same_device' : 'qr')
  const [identify, setIdentify] = useState<Identify>(identifyPending ? { kind: 'resuming', hint: null } : { kind: 'idle', failed: null })
  const [busy, setBusy] = useState(false)
  const steps = connectionSteps(view)

  async function begin(chosen: BankIdMethod) {
    setBusy(true)
    try {
      const session = await client.startIdentify()
      setMethodChoice(chosen)
      setIdentify({ kind: 'running', session, hint: null })
    } catch (error) {
      setIdentify({ kind: 'idle', failed: refused(error) })
    } finally {
      setBusy(false)
    }
  }

  useBankIdPoll(
    identify.kind === 'running' || identify.kind === 'resuming',
    (signal) => client.pollIdentify(signal),
    (answer) => {
      if (answer.status === 'pending') {
        setIdentify((current) =>
          current.kind === 'resuming'
            ? { kind: 'resuming', hint: answer.hintCode }
            : current.kind !== 'running'
            ? current
            : {
                kind: 'running',
                hint: answer.hintCode,
                session: {
                  ...current.session,
                  qrStartToken: answer.qrStartToken ?? current.session.qrStartToken,
                  qrStartSecret: answer.qrStartSecret ?? current.session.qrStartSecret,
                },
              },
        )
        return true
      }
      if (answer.status === 'complete') {
        void client
          .state()
          .then(onIdentified)
          .catch((error) => setIdentify({ kind: 'idle', failed: refused(error) }))
        return false
      }
      // A BankID that is simply gone (expired, or ended in another tab) leaves the start as it was, without a complaint.
      setIdentify({
        kind: 'idle',
        failed: answer.status === 'gone' ? null : t(answer.status === 'failed' && answer.hintCode === 'userCancel' ? 'identify_cancelled' : 'identify_failed'),
      })
      return false
    },
    (error, misses) => {
      if (misses < BANKID_MAX_POLL_MISSES) return true
      setIdentify({ kind: 'idle', failed: refused(error) })
      return false
    },
  )

  if (identify.kind === 'resuming') {
    return (
      <div className="mt-5 flex flex-col items-center gap-4 text-center">
        <div className="flex items-center gap-2">
          <BankIdMark />
          <h1 className="text-xl text-strong">{t('identify_waiting_title')}</h1>
        </div>
        <p className="text-[13px]" role="status" aria-live="polite">
          {t(identify.hint === 'userSign' ? 'hint_user_identify' : 'identify_waiting_body')}
        </p>
        <Button variant="outline" onClick={() => setIdentify({ kind: 'idle', failed: null })}>
          {t('identify_start_over')}
        </Button>
      </div>
    )
  }

  if (identify.kind === 'running') {
    const scanned = identify.hint === 'userSign' || identify.hint === 'started'
    return (
      <div className="mt-5 flex flex-col items-center gap-4 text-center">
        <div className="flex items-center gap-2">
          <BankIdMark />
          <h1 className="text-xl text-strong">{t('identify_title')}</h1>
        </div>
        {method === 'qr' && !scanned && <BankIdQrCode qrStartToken={identify.session.qrStartToken} qrStartSecret={identify.session.qrStartSecret} />}
        <p className="text-[13px]" role="status" aria-live="polite">
          {t(identifyHintKey(identify.hint, method))}
        </p>
        {method === 'same_device' && !scanned && (
          <Button asChild size="lg">
            <a href={bankIdAutostartHref(identify.session.autoStartToken)}>{t('open_bankid')}</a>
          </Button>
        )}
        <Button variant="outline" onClick={() => setIdentify({ kind: 'idle', failed: null })}>
          {t('cancel')}
        </Button>
        {!scanned && (
          <button type="button" className={QUIET_LINK_CLASS} onClick={() => setMethodChoice(method === 'qr' ? 'same_device' : 'qr')}>
            {t(method === 'qr' ? 'switch_to_same_device' : 'switch_to_qr')}
          </button>
        )}
      </div>
    )
  }

  return (
    <>
      <StandaloneHeading
        className="mt-5"
        title={<span data-ph-mask="">{t('title', { company: view.companyName })}</span>}
        sub={<span data-ph-mask="">{t('intro', { requester: view.requester, minutes })}</span>}
      />
      {steps.length > 0 && (
        <ol className="mt-5 border-t-hairline">
          {steps.map((s) => (
            <li key={s.step} className="flex min-h-11 items-center gap-3 border-b-hairline py-2">
              <StepLogo step={s.step} />
              <span className="flex-1 text-sm text-strong">{t(`step_${s.step}`)}</span>
              {s.state === 'done' && <span className="text-xs text-muted-foreground">{t('state_done')}</span>}
            </li>
          ))}
        </ol>
      )}
      <div className="mt-5 flex flex-col gap-3">
        <Button size="lg" onClick={() => begin(method)} loading={busy}>
          {/* The mark is drawn black: white on the primary button, as dark mode draws it. */}
          <BankIdMark size={18} className="mr-1 invert dark:invert-0" />
          {t('start')}
        </Button>
        {identify.failed && (
          <p className="text-[13px] text-foreground" role="alert">
            {identify.failed}
          </p>
        )}
      </div>
      <StandaloneSmall>{t('no_account', { date: view.expiresOn })}</StandaloneSmall>
    </>
  )
}

// ---------------------------------------------------------------------------
// The byrå's one question
// ---------------------------------------------------------------------------

function Question({
  view,
  client,
  onAnswered,
  refused,
}: {
  view: ClientLinkView
  client: ClientLinkClient
  onAnswered: (view: ClientLinkView) => void
  refused: (error: unknown) => string | null
}) {
  const t = useTranslations('anslut')
  const [yes, setYes] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<'no' | 'yes' | null>(null)
  const [failed, setFailed] = useState<string | null>(null)

  async function send(pep: boolean) {
    setBusy(pep ? 'yes' : 'no')
    setFailed(null)
    try {
      onAnswered(await client.answer(pep, pep ? note.trim() : null))
    } catch (error) {
      setFailed(refused(error))
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <StandaloneHeading
        className="mt-5"
        eyebrow={<span data-ph-mask="">{t('hello', { name: view.person?.name ?? '' })}</span>}
        title={t('question_title', { requester: view.requester })}
      />
      <div className="mt-4 flex items-start gap-2">
        <p className="flex-1 text-[15px] leading-[22px] text-strong">{t('question')}</p>
        <HelpPopover className="shrink-0">
          <p>{t('question_help')}</p>
        </HelpPopover>
      </div>
      {yes ? (
        <div className="mt-4 flex flex-col gap-3">
          <label className="block space-y-1.5 text-[13px]">
            <span className="text-muted-foreground">{t('which_post')}</span>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={3} autoFocus />
          </label>
          <Button size="lg" onClick={() => send(true)} loading={busy === 'yes'} disabled={note.trim().length === 0 || busy !== null}>
            {t('send_answer')}
          </Button>
          <button type="button" className={cn(QUIET_LINK_CLASS, 'self-center text-[13px]')} onClick={() => setYes(false)}>
            {t('back')}
          </button>
        </div>
      ) : (
        <div className="mt-5 grid grid-cols-2 gap-3">
          <Button size="lg" onClick={() => send(false)} loading={busy === 'no'} disabled={busy !== null}>
            {t('answer_no')}
          </Button>
          <Button size="lg" variant="outline" onClick={() => setYes(true)} disabled={busy !== null}>
            {t('answer_yes')}
          </Button>
        </div>
      )}
      {failed && (
        <p className="mt-3 text-[13px] text-foreground" role="alert">
          {failed}
        </p>
      )}
    </>
  )
}

// ---------------------------------------------------------------------------
// The connections, one after the other
// ---------------------------------------------------------------------------

function Steps({
  view,
  client,
  onView,
  refresh,
  refused,
}: {
  view: ClientLinkView
  client: ClientLinkClient
  onView: (view: ClientLinkView) => void
  refresh: () => Promise<void>
  refused: (error: unknown) => string | null
}) {
  const t = useTranslations('anslut')
  const { appName } = useBranding()
  const { toast } = useToast()
  const steps = connectionSteps(view)
  const current = steps.find(needsPerson)?.step ?? null
  const left = steps.filter(needsPerson).length
  const [busy, setBusy] = useState<ConnectionStep | null>(null)
  const [opened, setOpened] = useState<Partial<Record<ConnectionStep, true>>>({})
  const [failed, setFailed] = useState<{ step: ConnectionStep; message: string } | null>(null)
  const checking = useRef(false)

  async function run(step: ConnectionStep) {
    setFailed(null)
    setBusy(step)
    if (step === 'bank') {
      try {
        const { url } = await client.bank()
        rememberClientLinkReturn(window.location.pathname)
        window.location.assign(url)
        return
      } catch (error) {
        const message = refused(error)
        if (message) setFailed({ step, message })
        setBusy(null)
        return
      }
    }
    // A new tab opened in the click itself, so a popup blocker lets it through; pointed at the link once it is made.
    const tab = window.open('', '_blank')
    if (tab) tab.opener = null
    try {
      const url = step === 'skatteverket' ? await skatteverketUrl() : (await client.kivra()).url
      if (!url) {
        tab?.close()
        await refresh()
      } else {
        if (tab) tab.location.href = url
        else window.location.assign(url)
        setOpened((o) => ({ ...o, [step]: true }))
      }
    } catch (error) {
      tab?.close()
      const message = refused(error)
      if (message) setFailed({ step, message })
    } finally {
      setBusy(null)
    }
  }

  async function skatteverketUrl(): Promise<string | null> {
    const answer = await client.skatteverket()
    return answer.already_appointed ? null : (answer.url ?? null)
  }

  async function check(step: ConnectionStep) {
    if (checking.current) return
    checking.current = true
    setBusy(step)
    try {
      onView(step === 'skatteverket' ? await client.checkSkatteverket() : await client.checkKivra())
    } catch (error) {
      const message = refused(error)
      if (message) setFailed({ step, message })
    } finally {
      checking.current = false
      setBusy(null)
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(window.location.href)
      toast({ title: t('copied') })
    } catch {
      toast({ title: t('copy_failed'), variant: 'destructive' })
    }
  }

  return (
    <>
      <StandaloneHeading
        className="mt-5"
        eyebrow={<span data-ph-mask="">{t('hello', { name: view.person?.name ?? '' })}</span>}
        title={t('left', { count: left })}
      />
      <ol className="mt-5 border-t-hairline">
        {steps.map((s) => {
          const isCurrent = s.step === current
          const needsSignatory = s.step === 'kivra' && view.person && !view.person.signatory
          return (
            <li key={s.step} className={cn('border-b-hairline py-3', isCurrent && 'pb-4')}>
              <div className="flex min-h-7 items-center gap-3">
                <StepLogo step={s.step} />
                <span className={cn('flex-1 text-sm', isCurrent || s.state === 'done' ? 'text-strong' : 'text-muted-foreground')}>{t(`step_${s.step}`)}</span>
                {s.state === 'done' && (
                  <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <StatusGlyph tone="ok" size={14} />
                    {t('state_done')}
                  </span>
                )}
                {s.state === 'waiting' && s.step === 'skatteverket' && <span className="text-xs text-muted-foreground">{t('state_waiting_skatteverket')}</span>}
                {!isCurrent && needsPerson(s) && <span className="text-xs text-muted-foreground">{t('state_next')}</span>}
              </div>
              {isCurrent && (
                <div className="mt-3 flex flex-col gap-3 pl-9">
                  {needsSignatory ? (
                    <>
                      <p className="text-[13px] text-foreground">{t('needs_signatory')}</p>
                      <Button variant="outline" onClick={copyLink} className="self-start">
                        {t('copy_link')}
                      </Button>
                    </>
                  ) : (
                    <>
                      <p className="text-[13px] text-foreground">{t(`step_${s.step}_body`, { appName })}</p>
                      {opened[s.step] ? (
                        <div className="flex flex-wrap items-center gap-3">
                          <Button onClick={() => check(s.step)} loading={busy === s.step}>
                            {t('check_again')}
                          </Button>
                          <button type="button" className={cn(QUIET_LINK_CLASS, 'text-[13px]')} onClick={() => run(s.step)} disabled={busy !== null}>
                            {t(`step_${s.step}_reopen`)}
                          </button>
                        </div>
                      ) : (
                        <Button onClick={() => run(s.step)} loading={busy === s.step} disabled={busy !== null && busy !== s.step} className="self-start">
                          {t(`step_${s.step}_action`)}
                        </Button>
                      )}
                    </>
                  )}
                  {failed?.step === s.step && (
                    <p className="text-[13px] text-foreground" role="alert">
                      {failed.message}
                    </p>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ol>
      <StandaloneSmall>{t('steps_small', { date: view.expiresOn })}</StandaloneSmall>
    </>
  )
}

function Done({ view }: { view: ClientLinkView }) {
  const t = useTranslations('anslut')
  const skatteverketWaiting = view.steps.some((s) => s.step === 'skatteverket' && s.state === 'waiting')
  return (
    <div className="mt-5">
      <StandaloneOutcome mark={<StatusGlyph tone="ok" size={16} />} title={t('done_title')}>
        <span data-ph-mask="">{t('done_body', { requester: view.requester, company: view.companyName })}</span>
        {skatteverketWaiting && <span className="mt-1 block text-muted-foreground">{t('done_skatteverket_waiting')}</span>}
      </StandaloneOutcome>
    </div>
  )
}

function StepLogo({ step }: { step: ConnectionStep }) {
  if (step === 'bank') {
    return (
      <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-secondary" aria-hidden="true">
        <BuildingLibraryIcon className="h-3.5 w-3.5 text-foreground" />
      </span>
    )
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={STEP_LOGO[step]} alt="" width={24} height={24} className="h-6 w-6 shrink-0 rounded-md object-contain" />
  )
}
