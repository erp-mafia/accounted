'use client'

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { BankIdQrCode } from '@/components/auth/BankIdQrCode'
import { BankIdMark } from '@/components/bankid/BankIdMark'
import { bankIdAutostartHref, detectBankIdDevice } from '@/components/bankid/autostart'
import { BANKID_MAX_POLL_MISSES, useBankIdPoll, type BankIdMethod } from '@/components/bankid/signing-flow'
import { BankTiles } from '@/components/bank-feed/BankTiles'
import { BuildingLibraryIcon } from '@/components/icons'
import {
  StandaloneFrom,
  StandaloneHeading,
  StandaloneOutcome,
  StandalonePage,
  StandaloneSmall,
} from '@/components/standalone/StandalonePage'
import { Button } from '@/components/ui/button'
import { DrawnCheck } from '@/components/ui/done-chip'
import { HelpPopover } from '@/components/ui/help-popover'
import { Textarea } from '@/components/ui/textarea'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import { useBranding } from '@/lib/branding/brand-context'
import type { PopularBank } from '@/lib/cash-accounts/popular-banks'
import type { ClientLinkStep } from '@/lib/clients/connect-link/steps'
import type { ClientLinkStepView, ClientLinkView } from '@/lib/clients/connect-link/view'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn } from '@/lib/utils'
import { ClientLinkError, createClientLinkClient, type ClientLinkClient, type IdentifyStarted } from './client-link-client'
import { rememberClientLinkReturn } from './return-to-link'
import { useNewlyDone } from './seen-steps'
import './client-link.css'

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
 * itself. It moves as the onboarding does (client-link.css): each screen
 * rises in, the open step unfolds in place, a ring turns around a step's mark
 * while the person is away at it, and a step done since they last looked
 * lands its check (seen-steps.ts).
 */
export function ClientLinkPage({ token, initial, identifyPending = false }: { token: string; initial: ClientLinkView; identifyPending?: boolean }) {
  const t = useTranslations('anslut')
  const tSigning = useTranslations('signing_page')
  const locale = useLocale() as ErrorLocale
  const { appName } = useBranding()
  const client = useMemo(() => createClientLinkClient(token), [token])
  const [view, setView] = useState<ClientLinkView>(initial)
  const [gone, setGone] = useState(false)
  const landing = useNewlyDone(
    token,
    connectionSteps(view)
      .filter((s) => s.state === 'done')
      .map((s) => s.step),
  )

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
        <div key="done" className="cl-screen">
          <Done view={view} landing={landing} />
        </div>
      ) : !view.person ? (
        <Start view={view} client={client} minutes={minutes} identifyPending={identifyPending} onIdentified={setView} refused={refused} />
      ) : asksKyc ? (
        <div key="question" className="cl-screen">
          <Question view={view} client={client} onAnswered={setView} refused={refused} />
        </div>
      ) : (
        <div key="steps" className="cl-screen">
          <Steps view={view} client={client} landing={landing} onView={setView} refresh={refresh} refused={refused} />
        </div>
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
      <div key="resuming" className="cl-screen mt-5 flex flex-col items-center gap-4 text-center">
        <div className="flex items-center gap-2">
          <BankIdMark />
          <h1 className="text-xl text-strong">{t('identify_waiting_title')}</h1>
        </div>
        <p className="text-[13px]" role="status" aria-live="polite">
          <HintLine text={t(identify.hint === 'userSign' ? 'hint_user_identify' : 'identify_waiting_body')} />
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
      <div key="identify" className="cl-screen mt-5 flex flex-col items-center gap-4 text-center">
        <div className="flex items-center gap-2">
          <BankIdMark />
          <h1 className="text-xl text-strong">{t('identify_title')}</h1>
        </div>
        {method === 'qr' && !scanned && <BankIdQrCode qrStartToken={identify.session.qrStartToken} qrStartSecret={identify.session.qrStartSecret} />}
        <p className="text-[13px]" role="status" aria-live="polite">
          <HintLine text={t(identifyHintKey(identify.hint, method))} />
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
    <div key="start" className="cl-screen">
      <StandaloneHeading
        className="mt-5"
        title={<span data-ph-mask="">{t('title', { company: view.companyName })}</span>}
        sub={<span data-ph-mask="">{t('intro', { requester: view.requester, minutes })}</span>}
      />
      {steps.length > 0 && (
        <ol className="stagger-enter mt-5 border-t-hairline">
          {steps.map((s) => (
            <li key={s.step} className="flex min-h-12 items-center gap-3 border-b-hairline py-2">
              <StepMark step={s.step} done={s.state === 'done'} />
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
    </div>
  )
}

/** A BankID hint that rises in as it changes, inside the live region that stays. */
function HintLine({ text }: { text: string }) {
  return (
    <span key={text} className="animate-rise block">
      {text}
    </span>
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
  landing,
  onView,
  refresh,
  refused,
}: {
  view: ClientLinkView
  client: ClientLinkClient
  /** The steps done since the person last looked: they land their check. */
  landing: ReadonlySet<string>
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
  // The bank tile whose choice is on its way: its BIC, or 'other' for Annan bank.
  const [bankChoice, setBankChoice] = useState<string | null>(null)
  const [opened, setOpened] = useState<Partial<Record<ConnectionStep, true>>>({})
  const [failed, setFailed] = useState<{ step: ConnectionStep; message: string } | null>(null)
  const checking = useRef(false)

  // Back from the bank with the browser's own Back: the browser can show the
  // page as it was left, a tile still on its way. The tiles are free again.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      setBusy(null)
      setBankChoice(null)
      void refresh()
    }
    window.addEventListener('pageshow', onShow)
    return () => window.removeEventListener('pageshow', onShow)
  }, [refresh])

  /** Start a step. The bank goes with the bank chosen on its tiles (null: Annan bank, the list), and opens at its BankID. */
  async function run(step: ConnectionStep, bank: PopularBank | null = null) {
    setFailed(null)
    setBusy(step)
    if (step === 'bank') {
      setBankChoice(bank?.bic ?? 'other')
      try {
        const { url } = await client.bank(bank?.bic ?? null)
        rememberClientLinkReturn(window.location.pathname)
        window.location.assign(url)
        return
      } catch (error) {
        const message = refused(error)
        if (message) setFailed({ step, message })
        setBusy(null)
        setBankChoice(null)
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

  /** What the open step asks of the person: a line and its one action. */
  function stepBody(step: ConnectionStep) {
    const needsSignatory = step === 'kivra' && view.person && !view.person.signatory
    if (needsSignatory) {
      return (
        <>
          <p className="text-[13px] text-foreground">{t('needs_signatory')}</p>
          <Button variant="outline" onClick={copyLink} className="self-start">
            {t('copy_link')}
          </Button>
        </>
      )
    }
    if (step === 'bank') {
      return (
        <>
          <p className="text-[13px] text-foreground">{t('step_bank_body')}</p>
          <BankTiles
            label={t('choose_bank')}
            bankLabel={(bank) => t('bank_tile', { bank: bank.name })}
            otherLabel={t('other_bank')}
            onPick={(bank) => run('bank', bank)}
            busy={bankChoice}
            className="grid-cols-2 sm:grid-cols-3"
          />
          <p className="text-xs text-muted-foreground">{t('step_bank_read_only')}</p>
        </>
      )
    }
    return (
      <>
        <p className="text-[13px] text-foreground">{t(`step_${step}_body`, { appName })}</p>
        {opened[step] ? (
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => check(step)} loading={busy === step}>
              {t('check_again')}
            </Button>
            <button type="button" className={cn(QUIET_LINK_CLASS, 'text-[13px]')} onClick={() => run(step)} disabled={busy !== null}>
              {t(`step_${step}_reopen`)}
            </button>
          </div>
        ) : (
          <Button onClick={() => run(step)} loading={busy === step} disabled={busy !== null && busy !== step} className="self-start">
            {t(`step_${step}_action`)}
          </Button>
        )}
      </>
    )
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
          const done = s.state === 'done'
          // Away at the step: opened in another tab, or Skatteverket confirming.
          const away = !done && (opened[s.step] === true || s.state === 'waiting')
          // A step's body stays laid out while it can open or has just folded away, so both move.
          const folds = needsPerson(s) || landing.has(s.step)
          return (
            <li key={s.step} className="border-b-hairline py-3">
              <div className="flex min-h-8 items-center gap-3">
                <StepMark step={s.step} done={done} away={away} landing={landing.has(s.step)} />
                <span className={cn('flex-1 text-sm', isCurrent || done ? 'text-strong' : 'text-muted-foreground')}>{t(`step_${s.step}`)}</span>
                {done && <span className="text-xs text-muted-foreground">{t('state_done')}</span>}
                {s.state === 'waiting' && s.step === 'skatteverket' && <span className="text-xs text-muted-foreground">{t('state_waiting_skatteverket')}</span>}
                {!isCurrent && needsPerson(s) && <span className="text-xs text-muted-foreground">{t('state_next')}</span>}
              </div>
              {folds && (
                <div className={cn('cl-fold', isCurrent && 'is-open')}>
                  {/* Out of reach while folded: nothing in a closed step takes focus. */}
                  <div inert={!isCurrent}>
                    <div className="flex flex-col gap-3 pb-1 pl-10 pt-3">
                      {stepBody(s.step)}
                      {failed?.step === s.step && (
                        <p className="text-[13px] text-foreground" role="alert">
                          {failed.message}
                        </p>
                      )}
                    </div>
                  </div>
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

/** The end: a check that draws itself, what the byrå now sees, and each connection with its mark. */
function Done({ view, landing }: { view: ClientLinkView; landing: ReadonlySet<string> }) {
  const t = useTranslations('anslut')
  const skatteverketWaiting = view.steps.some((s) => s.step === 'skatteverket' && s.state === 'waiting')
  const connected = connectionSteps(view).filter((s) => s.state === 'done' || s.state === 'waiting')
  return (
    <div className="mt-5">
      <StandaloneOutcome mark={<DrawnCheck />} title={t('done_title')}>
        <span data-ph-mask="">{t('done_body', { requester: view.requester, company: view.companyName })}</span>
        {skatteverketWaiting && <span className="mt-1 block text-muted-foreground">{t('done_skatteverket_waiting')}</span>}
      </StandaloneOutcome>
      {connected.length > 0 && (
        <ul className="stagger-enter mt-5 flex flex-wrap gap-x-6 gap-y-3 pl-[26px]">
          {connected.map((s) => (
            <li key={s.step} className="flex items-center gap-2.5">
              <StepMark step={s.step} done={s.state === 'done'} away={s.state === 'waiting'} landing={landing.has(s.step)} />
              <span className="text-sm text-strong">{t(`step_${s.step}`)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * A step's mark on a white plate, with what it is doing: a slow ring turns
 * around it while the person is away at the step, a check sits on its corner
 * when it is done, and a step done since the person last looked draws a ring
 * around the mark and lands the check (client-link.css, the onboarding's
 * stamp).
 */
function StepMark({ step, done = false, away = false, landing = false }: { step: ConnectionStep; done?: boolean; away?: boolean; landing?: boolean }) {
  return (
    <span className={cn('cl-mark', away && 'is-away', done && landing && 'is-new')} aria-hidden="true">
      {step === 'bank' ? (
        <span className="plate is-glyph">
          <BuildingLibraryIcon className="h-3.5 w-3.5 text-foreground" />
        </span>
      ) : (
        <span className="plate">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={STEP_LOGO[step]} alt="" width={20} height={20} />
        </span>
      )}
      <svg className="rings" width="40" height="40" viewBox="0 0 40 40">
        <circle className="wait" cx="20" cy="20" r="18" />
        <circle className="ring" cx="20" cy="20" r="18" pathLength={1} />
      </svg>
      {done && (
        <span className="badge">
          <DrawnCheck delayMs={landing ? 650 : undefined} />
        </span>
      )}
    </span>
  )
}
