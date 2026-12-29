'use client'

import { useContext, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { CheckIcon } from '@/components/icons'
import { SendClientLink, useOffersClientLink } from '@/components/client-link/SendClientLink'
import { HemPrimaryTaken } from '@/components/dashboard/need-count'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import JourneyOrb from '@/components/onboarding/journey/JourneyOrb'
import { cn } from '@/lib/utils'
import { BankStateLine } from '@/components/bank-feed/BankStateLine'
import { unfinishedBank, unfinishedBankHref, type CompanyBankState } from '@/lib/bank-sync/company-bank-state'
import { bankLogoUrl } from '@/lib/cash-accounts/bank-logos'
import { POPULAR_BANKS } from '@/lib/cash-accounts/popular-banks'
import { useErrorToast } from '@/lib/hooks/use-error-toast'
import { useFormat } from '@/lib/hooks/use-format'
import { captureAnalyticsEvent } from '@/lib/analytics/client'
import {
  canRecordInitialSetup,
  checklistNumbers,
  claudeConnectorLink,
  completionPatchBody,
  SIDE_DOORS,
  sideDoorServerUrl,
  type SideDoor,
  type SkippableSetupStep,
  type VatDeadlineLine,
} from '@/lib/onboarding/checklist'
import { persistUiState } from '@/lib/ui-state/client'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { useAssistantAvailable, useCompanyOptional, useInboxHref } from '@/contexts/CompanyContext'
import { ADD_COMPANY_HREF } from '@/components/settings/company-deletion'
import { PROVIDER_DISPLAY_NAMES } from '@/lib/providers/unfinished-connect'
import type { UnfinishedMove } from '@/lib/onboarding-books/move-stop'
import type { ProviderName } from '@/lib/providers/types'
import type { InitialSetupPath, InitialSetupState } from '@/types'
import { useBranding } from '@/lib/branding/brand-context'
import { useOmbudAppointWithToasts } from '@/components/skatteverket/ombud-appoint'

interface NewUserChecklistProps {
  initialState: InitialSetupState
  className?: string
  hasBookkeepingImported?: boolean
  hasBankConnected?: boolean
  /** How far the bank connection has come: one that stopped part way is named by the bank step, which goes on there. */
  bankState?: CompanyBankState | null
  hasSkatteverketConnected?: boolean
  /**
   * Accounted can be the company's ombud (system auth on): the Skatteverket
   * step appoints it instead of starting an hourly BankID session.
   */
  skvOmbudEnabled?: boolean
  /**
   * The company appointed it and Skatteverket's register does not list the
   * grant yet: the step says it is waiting and offers the link again.
   */
  skvOmbudWaiting?: boolean
  hasInboxItems?: boolean
  /** The user holds a live OAuth-minted MCP key, i.e. a Claude (or other
   *  MCP client) connection completed its first sign-in. This is the only
   *  signal that means "connected to Claude"; the in-app AI-profile flag
   *  used to tick this step and never corresponded to it (issue #2133). */
  hasMcpKey?: boolean
  /** Steps this user skipped for this company (ui_state.setup_skipped). A
   *  skipped step counts as done for the thread and for completion. */
  skippedSteps?: SkippableSetupStep[]
  /** Personalized VAT-deadline line for the Skatteverket step (null = say nothing). */
  vatLine?: VatDeadlineLine
  /** Latest SIE reconciliation-sweep outcome: surfaces "X matchade, Y att
   *  granska" on the bank step so a migrator sees what the sweep did with
   *  their history. Null = no sweep has run, say nothing. A sweep with
   *  errors > 0 was incomplete (a whole account may have been skipped), so it
   *  also says nothing rather than presenting partial numbers as the result. */
  sieSweep?: { auto_linked: number; suggested: number; unmatched: number; errors: number } | null
  /** A move of the books that waits on its login or SIE file
   *  (lib/onboarding-books/move-stop unfinishedMove): the books step names
   *  where it stopped and Fortsätt opens the act there. Null = the step as
   *  it reads without one. */
  unfinishedMove?: UnfinishedMove | null
}

/**
 * Activation funnel events, mirroring the one existing product-event site
 * (lib/support/submit-feedback.ts): guarded, try/caught, no PII in
 * properties. Sandbox companies never render this block (their
 * initial_setup is seeded completed+dismissed), so no sandbox gate needed.
 */
function captureSetup(event: string, properties?: Record<string, unknown>) {
  captureAnalyticsEvent(event, properties)
}

/**
 * First-run getting-started block on Hem, in the chosen stepped
 * shape: a numbered thread (get the books in, connect the bank, connect
 * Skatteverket, get receipts flowing, connect Claude) on a hairline
 * spine.
 * Only the step you are on argues its case: it carries the description and
 * the partner marks next to a filled action. Steps you have not reached yet
 * drop the pitch but keep a quiet outline action, so any step stays one
 * click away (connect Skatteverket before the bank, if that is your order).
 * Done steps collapse to their title.
 * The persisted state machine is unchanged (path / completedAt /
 * dismissedAt via /api/onboarding/state); "Starta från början" records the
 * fresh path and simply checks off step one.
 */
export default function NewUserChecklist({
  initialState,
  className,
  hasBookkeepingImported = false,
  hasBankConnected = false,
  bankState = null,
  hasSkatteverketConnected = false,
  skvOmbudEnabled = false,
  skvOmbudWaiting = false,
  hasInboxItems = false,
  hasMcpKey = false,
  skippedSteps = [],
  vatLine = null,
  sieSweep = null,
  unfinishedMove = null,
}: NewUserChecklistProps) {
  const t = useTranslations('initial_setup')
  const tBankState = useTranslations('bank_state')
  const locale = useLocale()
  const { appName } = useBranding()
  const router = useRouter()
  const showError = useErrorToast()
  const { formatDateLong } = useFormat()
  const assistantAvailable = useAssistantAvailable()
  // Only owner/admin can record the setup state (company_settings RLS). A
  // member still gets every step as plain navigation: see
  // canRecordInitialSetup.
  const companyContext = useCompanyOptional()
  const inboxPageHref = useInboxHref()
  const canRecord = canRecordInitialSetup(companyContext?.role)
  const companyId = companyContext?.company?.id ?? null
  const [state, setState] = useState(initialState)
  const [skipped, setSkipped] = useState<SkippableSetupStep[]>(skippedSteps)
  const [saving, setSaving] = useState<InitialSetupPath | 'dismiss' | 'complete' | null>(null)
  // The completion signature: 'verdict' shows the orb check-morph and the
  // verdict line, 'closing' fades the block, 'done' keeps it retired for the
  // rest of the session. Plays only in the session that finishes the last
  // step (companies whose completedAt arrives from the server never see it).
  const [retiring, setRetiring] = useState<'verdict' | 'closing' | 'done' | null>(null)
  const retireStartedRef = useRef(false)
  // A completion PATCH the server rejected (4xx: no write role, no settings
  // row) must not be retried in a loop: `saving` is a dependency of the
  // completion effect, so without this latch every rejection re-armed the
  // effect and re-raised the error toast forever. The next visit tries once
  // more from server truth.
  const completeRejectedRef = useRef(false)
  // The ChatGPT and Grok side doors on the Claude step: collapsed by default
  // so the one-click Claude path stays the visual primary; at most one open.
  const [sideDoor, setSideDoor] = useState<SideDoor | null>(null)
  const [serverUrlCopied, setServerUrlCopied] = useState(false)
  const tOmbud = useTranslations('skatteverket_ombud')
  const tClients = useTranslations('clients')
  // In a byrå's client the bank is the client's to sign for: the step offers the link beside its button.
  const linkOffered = useOffersClientLink(bankState) && ENABLED_EXTENSION_IDS.has('enable-banking')
  // Every finished check re-renders: granted ticks the step, a wait shows it.
  const ombud = useOmbudAppointWithToasts(() => router.refresh())

  const hasMigration = ENABLED_EXTENSION_IDS.has('arcim-migration')
  const hasBanking = ENABLED_EXTENSION_IDS.has('enable-banking')
  const hasSkatteverket = ENABLED_EXTENSION_IDS.has('skatteverket')
  const hasInbox = ENABLED_EXTENSION_IDS.has('invoice-inbox')
  const hasWhatsApp = ENABLED_EXTENSION_IDS.has('whatsapp-inbox')
  // The Claude step is a pitch for running the books with Claude over the MCP
  // server. It goes when either half is missing: no mcp-server extension (the
  // connector URL would 404) or a deployment whose AI runs on another provider
  // (getAiStatus().assistantAvailable false, #2204), where steering every new
  // user to claude.ai contradicts the operator's own choice. Settings → API &
  // MCP keeps the connector for anyone who wants it anyway.
  const hasClaudeStep = assistantAvailable && ENABLED_EXTENSION_IDS.has('mcp-server')
  // Which step closes the thread (carries no spine below it).
  const lastStep = hasClaudeStep
    ? 'assistant'
    : hasInbox
      ? 'receipts'
      : hasSkatteverket
        ? 'skv'
        : 'bank'

  const persist = async (
    body: Record<string, unknown>,
    pending: InitialSetupPath | 'dismiss' | 'complete',
  ): Promise<InitialSetupState | null> => {
    setSaving(pending)
    try {
      const response = await fetch('/api/onboarding/state', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        await showError(response, { context: 'settings' })
        return null
      }
      const payload = await response.json() as { data: InitialSetupState }
      setState(payload.data)
      return payload.data
    } catch (error) {
      await showError(error, { context: 'settings' })
      return null
    } finally {
      setSaving(null)
    }
  }

  const step1Done = hasBookkeepingImported || state.path === 'fresh'
  const step2Done = hasBankConnected
  // Companies built without the skatteverket/inbox extensions skip those
  // steps; so does the Claude step where it does not render.
  // A skipped step (lib/onboarding/checklist SKIPPABLE_SETUP_STEPS) counts
  // as done; it shows as skipped only while the data does not say done.
  const skvSkipped = skipped.includes('skatteverket') && !hasSkatteverketConnected
  const receiptsSkipped = skipped.includes('receipts') && !hasInboxItems
  const claudeSkipped = skipped.includes('claude') && !hasMcpKey
  const step3Done = !hasSkatteverket || hasSkatteverketConnected || skvSkipped
  // A done step collapses to its title, so the wait shows only before that.
  const ombudWaiting = skvOmbudEnabled && skvOmbudWaiting && !step3Done
  const step4Done = !hasInbox || hasInboxItems || receiptsSkipped
  const step5Done = !hasClaudeStep || hasMcpKey || claudeSkipped

  useEffect(() => {
    // The block retires itself once every step is done; Dölj remains the
    // manual way out. The signature beat latches via retireStartedRef so a
    // failed persist can retry the PATCH without replaying the beat.
    if (
      canRecord &&
      !state.completedAt &&
      step1Done && step2Done && step3Done && step4Done && step5Done &&
      saving === null &&
      !completeRejectedRef.current
    ) {
      if (!retireStartedRef.current) {
        retireStartedRef.current = true
        setRetiring('verdict')
      }
      // completionPatchBody supplies a path when none was recorded: the route
      // refuses completed:true without one, and this cohort looped on a 400.
      void persist(completionPatchBody(state.path), 'complete').then((updated) => {
        if (updated) captureSetup('onboarding_setup_completed', { path: updated.path })
        else completeRejectedRef.current = true
      })
    }
  // persist intentionally stays out: its identity follows the toast hook and
  // would retrigger this completion sync after every render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canRecord, step1Done, step2Done, step3Done, step4Done, step5Done, saving, state.completedAt])

  // Beat timing: hold the verdict, then fade, then stay retired.
  useEffect(() => {
    if (retiring !== 'verdict') return
    const toClosing = window.setTimeout(() => setRetiring('closing'), 2600)
    const toGone = window.setTimeout(() => setRetiring('done'), 3200)
    return () => {
      window.clearTimeout(toClosing)
      window.clearTimeout(toGone)
    }
  }, [retiring])

  const numbers = checklistNumbers({ hasSkatteverket, hasInbox, hasAssistant: hasClaudeStep })
  const stepCount = numbers.count

  // A read-only member can do none of the steps (connect, import, start): not offered.
  if (companyContext?.role === 'viewer') return null
  if (state.dismissedAt) return null
  // After the beat, stay retired even while the completion PATCH is still in
  // flight or retrying: falling through to the full checklist here would
  // flash it after the verdict already played. A rejected PATCH is not
  // retried this session (completeRejectedRef); the next visit renders from
  // server truth either way.
  if (retiring === 'done') return null
  if (state.completedAt && !retiring) return null
  // Every step done, but this member cannot record the completion: nothing
  // left to offer. The block retires for good on an owner's or admin's next
  // visit to Hem.
  if (!canRecord && step1Done && step2Done && step3Done && step4Done && step5Done) return null

  if (retiring) {
    return (
      <section className={className} aria-label={t('title', { count: stepCount })}>
        <div
          role="status"
          className={cn(
            'flex flex-col items-center py-4 text-center transition-opacity duration-300',
            retiring === 'closing' ? 'opacity-0' : 'opacity-100',
          )}
        >
          {/* The orb draws at the top quarter of its canvas (CY = height/4),
              so a 100px canvas clipped to 52px shows exactly the check. */}
          <div className="relative h-[52px] w-28 overflow-hidden" aria-hidden="true">
            <JourneyOrb state="check" targetX={0.5} height={100} />
          </div>
          <p className="mt-2 text-sm font-medium">{t('completed_verdict')}</p>
        </div>
      </section>
    )
  }

  // Recording the chosen path is owner/admin only; the step itself is not.
  // A member skips the write and goes straight to the step. A move that
  // stopped part way is resumed in the books act instead (unfinishedMove).
  const goMigration = async () => {
    const updated = canRecord ? await persist({ path: 'migration' }, 'migration') : state
    if (updated) {
      captureSetup('onboarding_setup_step_started', { step: 'books', path: 'migration' })
      router.push(!hasMigration ? '/import?mode=sie' : '/import?mode=migration')
    }
  }
  const goFresh = () =>
    void persist({ path: 'fresh' }, 'fresh').then((updated) => {
      if (updated) captureSetup('onboarding_setup_step_started', { step: 'books', path: 'fresh' })
    })
  const unfinished = unfinishedBank(bankState)
  const goBank = async () => {
    const updated = canRecord ? await persist({ path: state.path ?? 'bank' }, 'bank') : state
    if (updated) {
      captureSetup('onboarding_setup_step_started', { step: 'bank', ...(unfinished ? { resumed: unfinished.kind } : {}) })
      const connectHref = hasBanking ? '/import?mode=psd2' : '/import?mode=bank'
      router.push(unfinished ? unfinishedBankHref(unfinished, connectHref) : connectHref)
    }
  }
  const goReceipts = () => {
    captureSetup('onboarding_setup_step_started', { step: 'receipts' })
    router.push(inboxPageHref)
  }
  // Product call 2026-08-27: the closing CTA is "Anslut till Claude".
  // A user who finishes the hosted onboarding lands in Claude with everything
  // already connected, where the MCP onboarding skill opens with findings and
  // the Att göra-list instead of setup. The connector URL is built from the
  // page origin so self-hosted and white-label domains link to themselves.
  const goClaude = () => {
    captureSetup('onboarding_setup_step_started', { step: 'claude' })
    window.open(
      claudeConnectorLink({ origin: window.location.origin, appName }),
      '_blank',
      'noopener',
    )
  }
  /**
   * Open one side door (closing any other) or close it when it is already
   * open. Neither ChatGPT nor Grok has an add-connector deep link (the user
   * pastes the server URL into the client manually), so the side doors copy
   * the URL instead. Telemetry fires once per open, never on close.
   */
  const toggleSideDoor = (door: SideDoor) => {
    setSideDoor((open) => {
      if (open !== door) captureSetup('onboarding_setup_step_started', { step: door })
      return open === door ? null : door
    })
  }
  const copyServerUrl = async (door: SideDoor) => {
    const serverUrl = sideDoorServerUrl({ origin: window.location.origin, door })
    try {
      await navigator.clipboard.writeText(serverUrl)
      setServerUrlCopied(true)
      window.setTimeout(() => setServerUrlCopied(false), 2000)
    } catch {
      // Clipboard access can be denied; the button simply stays on "Kopiera".
    }
  }
  // Skipping is the user's own preference (ui_state), so any member may.
  // Without a company id (outside a CompanyProvider) there is nothing to key
  // it on and the step offers no skip.
  const skipStep = companyId
    ? (step: SkippableSetupStep) => {
        if (skipped.includes(step)) return
        const next = [...skipped, step]
        setSkipped(next)
        persistUiState({ setup_skipped: { [companyId]: next } })
        captureSetup('onboarding_setup_step_skipped', { step })
      }
    : undefined
  const skippedNote = <span>{t('step_skipped')}</span>
  const providerName = (provider: ProviderName) => PROVIDER_DISPLAY_NAMES[provider] ?? provider
  // Where the move stopped, in one sentence: the login at the old system, or its SIE file.
  const moveSentence = !unfinishedMove
    ? null
    : unfinishedMove.step === 'provider' && unfinishedMove.provider
      ? t('step_books_move_login', { provider: providerName(unfinishedMove.provider) })
      : unfinishedMove.provider
        ? t('step_books_move_file', { provider: providerName(unfinishedMove.provider) })
        : t('step_books_move_file_any')
  const dismiss = () =>
    void persist({ dismissed: true }, 'dismiss').then((updated) => {
      if (!updated) return
      captureSetup('onboarding_setup_dismissed', {})
      // The blocks below that waited for the steps are read now: they are the way to connect from here on.
      router.refresh()
    })

  const activeStep = !step1Done ? 1 : !step2Done ? 2 : !step3Done ? 3 : !step4Done ? 4 : 5

  return (
    <section className={className} aria-label={t('title', { count: stepCount })}>
      <div className="flex items-center justify-between gap-3">
        {/* A section of Hem like Först and Rutin: the same 15px title. */}
        <h2 className="text-[15px] font-medium text-strong">{t('title', { count: stepCount })}</h2>
        {canRecord && (
          <button
            type="button"
            disabled={saving !== null}
            onClick={dismiss}
            className="inline-flex min-h-7 shrink-0 items-center text-xs text-muted-foreground underline decoration-foreground/25 underline-offset-[3px] transition-colors hover:text-foreground pointer-coarse:min-h-10"
          >
            {t('dismiss')}
          </button>
        )}
      </div>

      <ol className="mt-3" role="list">
        <Step
          number={1}
          done={step1Done}
          active={activeStep === 1}
          title={t('step_books_title')}
          action={(variant) =>
            unfinishedMove ? (
              // Back into the books act, on the step the move stopped at.
              <Button variant={variant} asChild>
                <Link
                  href={unfinishedMove.href}
                  onClick={() => captureSetup('onboarding_setup_step_started', { step: 'books', path: 'migration', resumed: unfinishedMove.step })}
                >
                  {t('step_books_resume')}
                </Link>
              </Button>
            ) : (
              <Button
                variant={variant}
                disabled={saving !== null}
                onClick={() => void goMigration()}
              >
                {t('step_books_action')}
              </Button>
            )
          }
          marks={
            unfinishedMove ? undefined : (
              <>
                <LogoMark src="/logos/fortnox.svg" name="Fortnox" />
                <LogoMark src="/logos/visma.jpeg" name="Visma" />
                <LogoMark src="/logos/bokio.png" name="Bokio" />
                <span className="text-xs text-muted-foreground">{t('step_books_sie')}</span>
              </>
            )
          }
        >
          {canRecord ? (
            <>
              {moveSentence ? `${moveSentence} ${t('step_books_fresh_question')}` : t('step_books_description')}{' '}
              <button
                type="button"
                disabled={saving !== null}
                onClick={goFresh}
                className="underline decoration-foreground/25 underline-offset-[3px] transition-colors hover:text-foreground"
              >
                {t('step_books_fresh_link')}
              </button>{' '}
              {t('step_books_fresh_suffix')}
            </>
          ) : (
            // "Starta från början" only records the path, which a member
            // cannot do: say who can, instead of offering a dead link.
            moveSentence ?? t('step_books_description_member')
          )}
        </Step>

        <Step
          number={2}
          done={step2Done}
          active={activeStep === 2}
          title={t('step_bank_title')}
          last={lastStep === 'bank'}
          action={(variant) => (
            <>
              <Button
                variant={variant}
                disabled={saving !== null}
                onClick={() => void goBank()}
              >
                {unfinished ? tBankState(`action_${unfinished.kind}`) : t('step_bank_action')}
              </Button>
              {linkOffered && (
                <SendClientLink
                  trigger={(open) => (
                    <Button
                      variant="outline"
                      onClick={() => {
                        captureSetup('onboarding_setup_step_started', { step: 'bank', path: 'client_link' })
                        open()
                      }}
                    >
                      {tClients('connect_send_to_client')}
                    </Button>
                  )}
                />
              )}
            </>
          )}
          // The three banks companies here connect most, as step 1 shows three systems.
          marks={unfinished ? undefined :
            <>
              {POPULAR_BANKS.slice(0, 3).map((bank) => (
                <LogoMark key={bank.bic} src={bankLogoUrl(bank.name) ?? undefined} name={bank.name} />
              ))}
            </>
          }
          doneNote={
            step2Done &&
            sieSweep &&
            sieSweep.errors === 0 &&
            (sieSweep.auto_linked > 0 || sieSweep.suggested > 0) ? (
              <Link
                href="/transactions"
                className="underline decoration-foreground/25 underline-offset-[3px] transition-colors hover:text-foreground"
              >
                {t('step_bank_sweep_note', {
                  matched: sieSweep.auto_linked,
                  toReview: sieSweep.suggested,
                })}
              </Link>
            ) : undefined
          }
        >
          {unfinished ? <BankStateLine state={unfinished} /> : t('step_bank_description')}
          {linkOffered && ` ${t('step_bank_client_link')}`}
        </Step>

        {hasSkatteverket && (
          <Step
            number={numbers.skv}
            done={step3Done}
            active={activeStep === 3}
            title={t('step_skv_title')}
            badge={ombudWaiting ? tOmbud('waiting') : undefined}
            last={lastStep === 'skv'}
            onSkip={skipStep && (() => skipStep('skatteverket'))}
            skipLabel={t('step_skip')}
            doneNote={skvSkipped ? skippedNote : undefined}
            marks={<LogoMark src="/logos/skatteverket_color.svg" name="Skatteverket" />}
            action={(variant) =>
              skvOmbudEnabled ? (
                <Button
                  variant={variant}
                  loading={ombud.linking || ombud.checking}
                  onClick={() => {
                    captureSetup('onboarding_setup_step_started', { step: 'skatteverket' })
                    void ombud.appoint()
                  }}
                >
                  {ombudWaiting ? tOmbud('reopen') : t('step_skv_action')}
                </Button>
              ) : (
                <Button variant={variant} asChild>
                  {/* The authorize endpoint redirects off-site to Skatteverket. */}
                  {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
                  <a
                    href="/api/extensions/ext/skatteverket/authorize?return_to=/"
                    onClick={() => captureSetup('onboarding_setup_step_started', { step: 'skatteverket' })}
                  >
                    {t('step_skv_action')}
                  </a>
                </Button>
              )
            }
          >
            {ombudWaiting
              ? tOmbud('waiting_hint', { appName })
              : skvOmbudEnabled
                ? t('step_skv_description_ombud', { appName })
                : t('step_skv_description')}
            {vatLine?.kind === 'date' && (
              <>
                {' '}
                <span className="text-foreground">
                  {t('step_skv_next_vat', { date: formatDateLong(vatLine.dueDate) })}
                </span>
              </>
            )}
            {vatLine?.kind === 'missing_period' && (
              <>
                {' '}
                <Link
                  href="/settings/tax"
                  className="underline decoration-foreground/25 underline-offset-[3px] transition-colors hover:text-foreground"
                >
                  {t('step_skv_choose_period')}
                </Link>
              </>
            )}
          </Step>
        )}

        {hasInbox && (
          <Step
            number={numbers.receipts}
            done={step4Done}
            active={activeStep === 4}
            title={t('step_receipts_title')}
            last={lastStep === 'receipts'}
            onSkip={skipStep && (() => skipStep('receipts'))}
            skipLabel={t('step_skip')}
            doneNote={receiptsSkipped ? skippedNote : undefined}
            action={(variant) => (
              <Button variant={variant} onClick={goReceipts}>
                {t('step_receipts_action')}
              </Button>
            )}
            marks={
              <span className="text-xs text-muted-foreground">
                {hasWhatsApp ? t('step_receipts_channels') : t('step_receipts_channels_no_wa')}
              </span>
            }
          >
            {t('step_receipts_description')}
          </Step>
        )}

        {hasClaudeStep && (
        <Step
          number={numbers.assistant}
          done={step5Done}
          active={activeStep === 5}
          title={t('step_claude_title')}
          last
          onSkip={skipStep && (() => skipStep('claude'))}
          skipLabel={t('step_skip')}
          doneNote={claudeSkipped ? skippedNote : undefined}
          action={(variant) => (
            <Button variant={variant} onClick={goClaude}>
              {t('step_claude_action')}
            </Button>
          )}
          marks={<LogoMark src="/logos/claude.webp" name="Claude" />}
          footnote={
            <div className="mt-2">
              {/* What the click leads to on Claude's side: the link carries
                  auth=required, so adding the connector opens the sign-in,
                  and the connection then waits for a first question in a new
                  chat (the sign-in ends on Claude's settings page). The guide
                  carries the full sequence; one language per URL, see
                  ApiKeysPanel. */}
              <p className="mb-2 max-w-prose text-xs leading-5 text-muted-foreground">
                {t('step_claude_expectation')}{' '}
                <a
                  href={locale === 'sv' ? '/docs/api/anslut-claude' : '/docs/api/connect-claude'}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline decoration-foreground/25 underline-offset-[3px] transition-colors hover:text-foreground"
                >
                  {t('step_claude_guide_link')}
                </a>
              </p>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {SIDE_DOORS.map((door) => (
                  <button
                    key={door}
                    type="button"
                    onClick={() => toggleSideDoor(door)}
                    aria-expanded={sideDoor === door}
                    className="text-xs text-muted-foreground underline decoration-foreground/25 underline-offset-[3px] transition-colors hover:text-foreground"
                  >
                    {t(`step_claude_${door}_link`)}
                  </button>
                ))}
              </div>
              {sideDoor && (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
                  <p className="max-w-prose text-xs leading-5 text-muted-foreground">
                    {t(`step_claude_${sideDoor}_steps`, { appName })}
                  </p>
                  <Button variant="outline" onClick={() => void copyServerUrl(sideDoor)}>
                    {serverUrlCopied
                      ? t('step_claude_chatgpt_copied')
                      : t('step_claude_chatgpt_copy')}
                  </Button>
                </div>
              )}
            </div>
          }
        >
          {t('step_claude_description')}
        </Step>
        )}
      </ol>
      <OtherCompaniesLine />
    </section>
  )
}

/**
 * The person's other companies from their BankID (CompanyContext.offeredCompanies),
 * named once under the getting-started steps: inside the app, after the first
 * company's onboarding, never in the journey itself. "Lägg till" opens the
 * BankID picker, which lists them all. Nothing when there are none.
 */
function OtherCompaniesLine() {
  const t = useTranslations('initial_setup')
  const offered = useCompanyOptional()?.offeredCompanies ?? []
  if (offered.length === 0) return null
  const [first, second] = offered.map((company) => company.legalName)
  const text =
    offered.length === 1
      ? t('other_companies_one', { a: first })
      : offered.length === 2
        ? t('other_companies_two', { a: first, b: second })
        : t('other_companies_more', { a: first, b: second, rest: offered.length - 2 })
  return (
    <p className="mt-3 border-t-hairline pt-3 text-xs leading-5 text-muted-foreground">
      {text}{' '}
      <Link
        href={ADD_COMPANY_HREF}
        className="underline decoration-foreground/25 underline-offset-[3px] transition-colors hover:text-foreground"
      >
        {t('other_companies_add')}
      </Link>
    </p>
  )
}

/**
 * One numbered step on the thread: dot + hairline down to the next step.
 * `children` (the pitch) and `marks` (partner logos) render only while this
 * is the step the user is on. `action` renders on every step that is not
 * done: filled on the active step, outline on the ones further down, so no
 * step is ever unreachable just because it is not next in line.
 * The title row is a constant 36px so it matches the h-9 action button and
 * the dot (mt-1) centres in it; the spine then runs dot-bottom to dot-top
 * (top-8 to -bottom-1) without visible breaks.
 */
function Step({
  number,
  done,
  active,
  title,
  badge,
  action,
  marks,
  doneNote,
  footnote,
  onSkip,
  skipLabel,
  last = false,
  children,
}: {
  number: number
  done: boolean
  active: boolean
  title: string
  badge?: string
  action?: (variant: 'default' | 'outline') => React.ReactNode
  marks?: React.ReactNode
  /** Small note rendered next to the title once the step is DONE: the one
   *  exception to "done steps collapse to their title" (e.g. the bank step's
   *  sweep outcome, which is the payoff the migrator is waiting for). */
  doneNote?: React.ReactNode
  /** Block content below the pitch while the step is open. Unlike `children`
   *  (which lives inside a <p>), this may hold nested block elements, e.g.
   *  the Claude step's ChatGPT and Grok side doors. */
  footnote?: React.ReactNode
  /** Offered on the open step only: skipping counts it as done. */
  onSkip?: () => void
  skipLabel?: string
  last?: boolean
  children: React.ReactNode
}) {
  const open = active && !done
  // While Hem's top bar holds the filled button (Börja), the open step's
  // action is outline too: one filled button in view.
  const primaryTaken = useContext(HemPrimaryTaken)

  return (
    <li
      className="relative flex gap-3 pb-3 last:pb-0"
      aria-current={open ? 'step' : undefined}
    >
      {!last && (
        <span
          className="absolute -bottom-1 left-[13px] top-8 w-px bg-border"
          aria-hidden="true"
        />
      )}
      <span
        className={cn(
          'relative z-10 mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs tabular-nums',
          done
            ? 'border-success/40 text-success'
            : open
              ? 'border-foreground bg-foreground text-background'
              : 'border-border text-muted-foreground',
        )}
      >
        {done ? <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" /> : number}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-2">
          <div
            className={cn(
              'flex items-center gap-2 text-sm',
              open ? 'font-medium' : 'text-muted-foreground',
            )}
          >
            <span>{title}</span>
            {badge && (
              <Badge
                variant="secondary"
                className={cn('shrink-0', !open && 'font-normal')}
              >
                {badge}
              </Badge>
            )}
          </div>
          {!done && action?.(open && !primaryTaken ? 'default' : 'outline')}
          {open && onSkip && skipLabel && (
            <button
              type="button"
              onClick={onSkip}
              className="text-xs text-muted-foreground underline decoration-foreground/25 underline-offset-[3px] transition-colors hover:text-foreground"
            >
              {skipLabel}
            </button>
          )}
          {done && doneNote && (
            <span className="text-xs tabular-nums text-muted-foreground">{doneNote}</span>
          )}
        </div>
        {open && (
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
            <p className="text-xs leading-5 text-muted-foreground">{children}</p>
            {marks && <span className="flex items-center gap-2">{marks}</span>}
          </div>
        )}
        {open && footnote}
      </div>
    </li>
  )
}

/** Tiny partner mark: real logo on a white chip; `mono` darkens a white
 *  source logo in light mode and lifts it in dark (Enable Banking). */
function LogoMark({ src, name, mono = false }: { src?: string; name: string; mono?: boolean }) {
  return (
    <span
      className={cn(
        'flex h-6 w-6 items-center justify-center overflow-hidden rounded-sm border border-border',
        !mono && src && 'bg-white',
      )}
      title={name}
    >
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt={name}
          className={cn(
            'h-4 w-4 object-contain',
            mono &&
              'opacity-90 [filter:grayscale(100%)_brightness(0.18)] dark:[filter:grayscale(100%)_brightness(1.5)]',
          )}
        />
      ) : (
        <span role="img" className="text-xs font-semibold text-foreground" aria-label={name}>
          {name.charAt(0)}
        </span>
      )}
    </span>
  )
}
