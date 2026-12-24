'use client'

import { useEffect, useState, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { trackInstructions } from '@/components/skills/track'
import { AI_CLIENTS, aiPrefilledChatLink, openAiConnector, type AiClient } from '@/lib/onboarding/ai-clients'
import { saveUiState } from '@/lib/ui-state/client'
import type { HemStep } from '@/lib/worklist/hem-step'
import { AgentConnectMenu } from './AgentConnectMenu'

/** Loaded when it is opened, not with Hem. */
const WeeklyRunDialog = dynamic(() => import('./WeeklyRunDialog').then((m) => m.WeeklyRunDialog), { ssr: false })

/**
 * Opens a chat in the person's AI with the run typed in. The prompt names no
 * company and no count. `surface`: the page it was started from. Hem starts
 * the whole to-do list (get_task kind "prepare"); the Inkorg's Bokför starts
 * its bank rows (components/decision-inbox/InkorgNextStep.tsx).
 */
export function startPreparation(client: AiClient, prompt: string, surface: 'hem' | 'inkorg' = 'hem'): void {
  trackInstructions('instructions_start_clicked', { item: surface === 'hem' ? 'prepare' : 'bookkeep', kind: 'workflow', client, surface, target: 'web' })
  openAiConnector(aiPrefilledChatLink(client, prompt))
}

/**
 * The AI works in another tab. Once something was handed to it, Hem is read
 * again each time the person comes back here, so what it prepared is what
 * they meet. Returns the call that says work was handed over.
 */
export function useRefreshOnReturn(): () => void {
  const router = useRouter()
  const [handedOff, setHandedOff] = useState(false)
  useEffect(() => {
    if (!handedOff) return
    const onVisible = () => {
      if (document.visibilityState === 'visible') router.refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [handedOff, router])
  return () => setHandedOff(true)
}

/**
 * The weekly run's dialog, held by the page and not by the line that offers
 * it: the line goes away once the offer is answered, while the dialog still
 * says what to do in Claude. Sending the request, or Inte nu, answers it, and
 * Hem then leaves the offer out for a while (hem-step.ts WEEKLY_ANSWER_DAYS).
 */
export function useWeeklyRun(onHandedOff: () => void): { open: (() => void) | null; dialog: ReactNode } {
  const company = useCompanyOptional()?.company
  const router = useRouter()
  const [isOpen, setIsOpen] = useState(false)
  if (!company) return { open: null, dialog: null }

  // A lost save only means the offer is made again.
  const answer = () =>
    saveUiState({ weekly_run_answered: { [company.id]: new Date().toISOString() } }).then((res) => res.ok, () => false)

  return {
    open: () => setIsOpen(true),
    dialog: isOpen ? (
      <WeeklyRunDialog
        company={{ id: company.id, name: company.name }}
        onSent={() => {
          void answer()
          onHandedOff()
        }}
        onDecline={() => {
          setIsOpen(false)
          void answer().then((saved) => { if (saved) router.refresh() })
        }}
        onClose={(sent) => {
          setIsOpen(false)
          if (sent) router.refresh()
        }}
      />
    ) : null,
  }
}

export function clientOf(id: AiClient): { name: string; logo: string } {
  return AI_CLIENTS.find((c) => c.id === id)!
}

const QUIET_LINK =
  // Padding on touch widens what a finger hits without moving the line.
  'rounded-sm text-foreground underline underline-offset-[3px] pointer-coarse:py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70'

/**
 * Hem's next step in words, under the headline: what happens next and who
 * does it, then the quiet ways to do it differently. The step itself is the
 * page's one button (HemCalm), except connecting an AI and the weekly run,
 * which are offers: their link is in the line and the button stays Hem's own.
 */
export function HemNextStep({ step, rest, bookHref, onWeekly }: {
  step: HemStep
  /** The things on Hem that are left after the step. */
  rest: number
  /** The list where the rows are booked by hand. */
  bookHref: string
  /** Opens the weekly run's dialog (useWeeklyRun); null without a company to schedule it for. */
  onWeekly: (() => void) | null
}) {
  const t = useTranslations('hem')

  const weeklyLink = (label: string) => (
    <button type="button" className={QUIET_LINK} onClick={onWeekly ?? undefined}>
      {label}
    </button>
  )

  let line: ReactNode
  if (step.kind === 'approve') {
    line = rest > 0 ? t('step_approve_rest', { rest }) : t('step_approve')
  } else if (step.kind === 'prepare') {
    line = (
      <>
        {t('step_prepare_all', { client: clientOf(step.client).name })}{' '}
        <Link href={bookHref} className={QUIET_LINK}>
          {t('step_prepare_self')}
        </Link>
        {step.weekly && onWeekly && (
          <>
            {' · '}
            {weeklyLink(t('step_prepare_weekly'))}
          </>
        )}
      </>
    )
  } else if (step.kind === 'connect_ai') {
    line = t.rich('step_connect', {
      count: step.rows,
      connect: (chunks) => (
        <AgentConnectMenu>
          <button type="button" className={QUIET_LINK}>
            {chunks}
          </button>
        </AgentConnectMenu>
      ),
    })
  } else {
    if (!onWeekly) return null
    line = (
      <>
        {t('step_weekly', { client: clientOf(step.client).name })} {weeklyLink(t('step_weekly_action'))}
      </>
    )
  }

  return (
    <div className="mt-1.5 max-w-[640px] text-[13px] text-muted-foreground">{line}</div>
  )
}
