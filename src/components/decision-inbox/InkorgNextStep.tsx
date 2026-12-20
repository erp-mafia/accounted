'use client'

import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { AgentConnectMenu } from '@/components/dashboard/AgentConnectMenu'
import { clientOf, startPreparation, useWeeklyRun } from '@/components/dashboard/HemNextStep'
import type { HemStep } from '@/lib/worklist/hem-step'
import { trackInkorg } from './track'

type PrepareStep = Extract<HemStep, { kind: 'prepare' | 'connect_ai' }>
type WeeklyStep = Extract<HemStep, { kind: 'weekly' }>

/**
 * The next step Hem names (lib/worklist/hem-step.ts pickHemStep), offered
 * where its rows are listed: under Bokför, the person's AI can prepare the
 * bank rows below, and the person approves them under Godkänn; with no AI
 * connected, the way to connect one. The same words and the same run as
 * Hem's (HemNextStep), so the two never say different things. Its button is
 * the page's main one, as on Hem (the list's Börja med första steps back);
 * the rows stay below to be booked by hand, one line under the lead.
 */
export function InkorgStepLine({ step, onHandedOff }: { step: PrepareStep; onHandedOff: () => void }) {
  const tHem = useTranslations('hem')
  const tDashboard = useTranslations('dashboard')
  const weekly = useWeeklyRun(onHandedOff)

  if (step.kind === 'connect_ai') {
    return (
      <p className="px-2 pb-3 text-[13px] text-muted-foreground">
        {tHem.rich('step_connect', {
          count: step.rows,
          connect: (chunks) => (
            <AgentConnectMenu>
              <button type="button" className={QUIET_LINK_CLASS} onClick={() => trackInkorg('inkorg_step_pressed', { kind: 'connect_ai', action: 'connect' })}>
                {chunks}
              </button>
            </AgentConnectMenu>
          ),
        })}
      </p>
    )
  }

  const client = clientOf(step.client)
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-2 pb-3 text-[13px] text-muted-foreground">
      <span>{tHem('step_prepare', { client: client.name, count: step.rows })}</span>
      <Button
        size="toolbar"
        onClick={() => {
          trackInkorg('inkorg_step_pressed', { kind: 'prepare', action: 'prepare', client: step.client })
          startPreparation(step.client, tDashboard('first_thing_book_prompt'), 'inkorg')
          onHandedOff()
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={client.logo} alt="" className="h-3.5 w-3.5 shrink-0 rounded-full" />
        {tHem('step_prepare_action', { client: client.name })}
      </Button>
      {step.weekly && weekly.open && (
        <button
          type="button"
          className={QUIET_LINK_CLASS}
          onClick={() => {
            trackInkorg('inkorg_step_pressed', { kind: 'prepare', action: 'weekly', client: step.client })
            weekly.open?.()
          }}
        >
          {tHem('step_prepare_weekly')}
        </button>
      )}
      {weekly.dialog}
    </div>
  )
}

/**
 * Nothing waits, and the person's AI prepared the last of it but only runs
 * when somebody asks: the offer to have it prepare what is new every week,
 * under the empty list (Hem's weekly step).
 */
export function InkorgWeeklyLine({ step, onHandedOff }: { step: WeeklyStep; onHandedOff: () => void }) {
  const tHem = useTranslations('hem')
  const weekly = useWeeklyRun(onHandedOff)
  if (!weekly.open) return null
  return (
    <p className="text-[13px] text-muted-foreground">
      {tHem('step_weekly', { client: clientOf(step.client).name })}{' '}
      <button
        type="button"
        className={QUIET_LINK_CLASS}
        onClick={() => {
          trackInkorg('inkorg_step_pressed', { kind: 'weekly', action: 'weekly', client: step.client })
          weekly.open?.()
        }}
      >
        {tHem('step_weekly_action')}
      </button>
      {weekly.dialog}
    </p>
  )
}
