'use client'

import { useId, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { sendRoutine } from '@/components/skills/RoutinePanel'
import { useRoutineTranslate } from '@/components/skills/use-routine-translate'
import { CopyIcon } from '@/components/skills/CopyIcon'
import { trackInstructions } from '@/components/skills/track'
import {
  COWORK_WEB, ROUTINE_DAYS, routinePrompt, routineTime, routineWhen, type RoutineChoice, type RoutineDay, type RoutineSent,
} from '@/lib/agent-skills/routine'
import { AI_CLIENTS } from '@/lib/onboarding/ai-clients'

/**
 * Hem's weekly run: which day Claude goes through the new bank rows by
 * itself. The same request "Gör till rutin" writes on the skills page
 * (lib/agent-skills/routine.ts), for the bookkeeping run Hem starts: it only
 * prepares proposals, and the person approves them here. Claude holds the
 * schedule and asks the person to confirm it, so nothing is stored.
 */
export function WeeklyRunDialog({ company, onSent, onDecline, onClose }: {
  company: { id: string; name: string }
  /** The request reached Claude, which runs it once at once. */
  onSent: () => void
  /** Inte nu: the offer is turned down. */
  onDecline: () => void
  /** Closed another way; `sent` when the request went out first. */
  onClose: (sent: boolean) => void
}) {
  const t = useTranslations('skills_registry')
  const tHem = useTranslations('hem')
  const tDashboard = useTranslations('dashboard')
  const translate = useRoutineTranslate()
  const [choice, setChoice] = useState<RoutineChoice>({ cadence: 'weekly', day: 'mon', time: '07:00' })
  const [status, setStatus] = useState<RoutineSent | 'blocked' | null>(null)
  // Stays true when the day is changed after sending: the first request is out.
  const [sent, setSent] = useState(false)
  const dayId = useId()
  const timeId = useId()
  const prompt = routinePrompt({ choice, run: tDashboard('first_thing_book_prompt'), readOnly: false, company }, translate)
  const claude = AI_CLIENTS.find((c) => c.id === 'claude')!

  function change(next: Partial<RoutineChoice>) {
    setChoice((prev) => ({ ...prev, ...next }))
    setStatus(null)
  }

  function send() {
    trackInstructions('instructions_routine_opened', { item: 'bookkeep', kind: 'workflow', cadence: choice.cadence, target: 'web', surface: 'hem' })
    void sendRoutine('web', prompt).then((result) => {
      setStatus(result ?? 'blocked')
      if (!result) return
      setSent(true)
      onSent()
    })
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(sent) }}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{tHem('weekly_title')}</DialogTitle>
          <DialogDescription>{tHem('weekly_body', { client: claude.name, when: routineWhen(choice, translate) })}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor={dayId}>{t('routine_day')}</Label>
            <Select value={choice.day} onValueChange={(day) => change({ day: day as RoutineDay })}>
              <SelectTrigger id={dayId}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ROUTINE_DAYS.map((day) => (
                  <SelectItem key={day} value={day}>{t(`routine_days.${day}`)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={timeId}>{t('routine_time')}</Label>
            <Input id={timeId} type="time" value={choice.time} onChange={(e) => change({ time: routineTime(e.target.value, choice.time) })} />
          </div>
        </div>
        <p role="status" className="text-[13px] text-foreground empty:hidden">
          {status && (
            <>
              {t(`routine_sent_${status}`)}{' '}
              {status === 'blocked' && (
                <a className="underline underline-offset-[3px]" href={COWORK_WEB} target="_blank" rel="noreferrer">{t('routine_open_claude')}</a>
              )}
            </>
          )}
        </p>
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">{t('routine_exact')}</summary>
          <div className="mt-2 flex items-start gap-2">
            <p className="min-w-0 flex-1" data-ph-mask="">{prompt}</p>
            <CopyIcon text={prompt} label={t('routine_copy')} />
          </div>
        </details>
        <p className="text-xs text-muted-foreground">{tHem('weekly_plan')}</p>
        <DialogFooter>
          <Button variant="ghost" onClick={() => (sent ? onClose(true) : onDecline())}>{tHem(sent ? 'weekly_done' : 'weekly_not_now')}</Button>
          <Button className="gap-2" onClick={send}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={claude.logo} alt="" width={16} height={16} className="h-4 w-4 rounded-full" />
            {t('routine_go')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
