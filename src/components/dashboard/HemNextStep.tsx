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

/** Opens a chat in the person's AI with the bookkeeping run typed in. The prompt names no company and no count. */
export function startPreparation(client: AiClient, prompt: string): void {
  trackInstructions('instructions_start_clicked', { item: 'bookkeep', kind: 'workflow', client, surface: 'hem', target: 'web' })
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

export function clientOf(id: AiClient): { name: string; logo: string } {
  return AI_CLIENTS.find((c) => c.id === id)!
}

const QUIET_LINK =
  'rounded-sm text-foreground underline underline-offset-[3px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70'

/**
 * Hem's next step in words, under the headline: what happens next and who
 * does it, then the quiet ways to do it differently. The step itself is the
 * page's one button (HemCalm), except connecting an AI and the weekly run,
 * which are offers: their link is in the line and the button stays Hem's own.
 */
export function HemNextStep({ step, rest, bookHref, onHandedOff }: {
  step: HemStep
  /** The things on Hem that are left after the step. */
  rest: number
  /** The list where the rows are booked by hand. */
  bookHref: string
  /** Work was handed to the AI: Hem is read again when the person comes back. */
  onHandedOff: () => void
}) {
  const t = useTranslations('hem')
  const company = useCompanyOptional()?.company
  const router = useRouter()
  const [weeklyOpen, setWeeklyOpen] = useState(false)

  // Scheduled or not now, the offer is answered: Hem stops making it (hem-step.ts).
  function closeWeekly(answered: boolean) {
    setWeeklyOpen(false)
    if (!answered || !company) return
    void saveUiState({ weekly_run_answered: { [company.id]: new Date().toISOString() } })
      .then((res) => { if (res.ok) router.refresh() })
      .catch(() => {}) // The offer then stays on Hem, to be answered again.
  }

  const weeklyLink = (label: string) => (
    <button type="button" className={QUIET_LINK} onClick={() => setWeeklyOpen(true)}>
      {label}
    </button>
  )

  let line: ReactNode
  if (step.kind === 'approve') {
    line = rest > 0 ? t('step_approve_rest', { rest }) : t('step_approve')
  } else if (step.kind === 'prepare') {
    line = (
      <>
        {t('step_prepare', { client: clientOf(step.client).name, count: step.rows })}{' '}
        <Link href={bookHref} className={QUIET_LINK}>
          {t('step_prepare_self')}
        </Link>
        {step.weekly && company && (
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
    if (!company) return null
    line = (
      <>
        {t('step_weekly', { client: clientOf(step.client).name })} {weeklyLink(t('step_weekly_action'))}
      </>
    )
  }

  return (
    <div className="mt-1.5 max-w-[640px] text-[13px] text-muted-foreground">
      {line}
      {weeklyOpen && company && <WeeklyRunDialog company={{ id: company.id, name: company.name }} onSent={onHandedOff} onClose={closeWeekly} />}
    </div>
  )
}
