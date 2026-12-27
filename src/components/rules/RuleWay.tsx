'use client'

import { useId } from 'react'
import { useTranslations } from 'next-intl'
import { ChevronDownIcon } from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import type { DirectBookingSettings } from '@/lib/transactions/direct-booking'
import type { AutopilotEarned } from '@/lib/rules/autopilot-gate'
import { ruleOneClick, type RuleRow } from '@/lib/rules/model'
import { ruleWay, ruleWayChange, ruleWays, type RuleWay, type RuleWayOption } from '@/lib/rules/way'
import { ruleTitle } from './rule-text'

/** PATCH /api/rules/[id] with what the chosen way writes; booking on its own goes through LetRuleBookDialog instead. */
export async function saveRuleWay(rule: RuleRow, way: Exclude<RuleWay, 'own'>): Promise<{ ok: true } | { ok: false; status: number; body: unknown }> {
  const res = await fetch(`/api/rules/${rule.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ruleWayChange(rule, way)),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || (body as { error?: unknown }).error) return { ok: false, status: res.status, body }
  return { ok: true }
}

function useNote() {
  const t = useTranslations('rules')
  return (note: RuleWayOption['note']) => (note ? t(note.key, note.count === undefined ? undefined : { count: note.count }) : null)
}

/**
 * How a rule books, as one quiet value in its row: after a review, with one
 * click or on its own, opening the three with what each means. A paused rule,
 * or one nobody confirmed, books nothing yet and says that instead.
 */
export function RuleWayMenu({
  rule,
  directBooking,
  offered,
  evidence,
  readOnly,
  disabled,
  onChoose,
}: {
  rule: RuleRow
  directBooking: DirectBookingSettings
  offered: boolean
  /** The gate's verdict, where the list has it: a rule that waits for its reverse-charge box. */
  evidence?: AutopilotEarned | null
  /** The reader may not change rules: the value alone. */
  readOnly: boolean
  disabled: boolean
  onChoose: (way: RuleWay) => void
}) {
  const t = useTranslations('rules')
  const noteText = useNote()
  if (rule.mode === 'paused' || rule.mode === 'proposed') {
    return <Badge variant={rule.mode === 'proposed' ? 'warning' : 'outline'}>{t(`mode_${rule.mode}`)}</Badge>
  }
  const way = ruleWay(rule, directBooking)
  const oneClick = ruleOneClick(rule, directBooking)
  // One click chosen, but not there yet: how far it is.
  const waits =
    way !== 'one_click' ? null : oneClick.kind === 'hits' ? t('way_in_hits', { count: oneClick.remaining }) : oneClick.kind === 'import' ? t('way_after_review') : null
  const value = (
    <>
      <span className="font-normal text-foreground">{t(`way_${way}`)}</span>
      {waits && <span className="hidden font-normal text-muted-foreground md:inline">{waits}</span>}
    </>
  )
  if (readOnly) return <span className="inline-flex items-center gap-1.5">{value}</span>
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="-ml-2.5 data-[state=open]:bg-secondary/60" disabled={disabled} aria-label={`${t('way_label', { rule: ruleTitle(rule) })}: ${t(`way_${way}`)}`}>
          {value}
          <ChevronDownIcon className="h-3 w-3 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[320px]">
        <DropdownMenuRadioGroup value={way} onValueChange={(next) => onChoose(next as RuleWay)}>
          {ruleWays(rule, directBooking, { offered, evidence }).map((option) => (
            // An option that is not there yet keeps its full ink: its note says what it waits for.
            <DropdownMenuRadioItem key={option.way} value={option.way} disabled={!option.enabled} className="items-start py-2 data-[disabled]:opacity-100 [&>span:first-child]:top-2.5">
              <span>
                <span className={cn('block', !option.enabled && 'text-muted-foreground')}>{t(`way_${option.way}`)}</span>
                {option.note && <span className="block text-xs text-muted-foreground">{noteText(option.note)}</span>}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The same three on the rule's own page, side by side with what each means or waits for. */
export function RuleWayChoice({
  way,
  options,
  disabled,
  lockedTitle,
  onChoose,
}: {
  way: RuleWay
  options: RuleWayOption[]
  disabled: boolean
  lockedTitle?: string
  onChoose: (way: RuleWay) => void
}) {
  const t = useTranslations('rules')
  const noteText = useNote()
  const id = useId()
  return (
    <section aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className="mb-1 text-xs font-medium text-muted-foreground">
        {t('way_title')}
      </h2>
      <div role="radiogroup" aria-labelledby={`${id}-title`} title={lockedTitle}>
        {options.map((option) => {
          const off = disabled || !option.enabled
          return (
            <label key={option.way} className={cn('flex min-h-11 items-start gap-3 border-b-hairline py-3 text-[13px]', !off && 'cursor-pointer')}>
              <input
                type="radio"
                name={id}
                className="mt-0.5 h-4 w-4 shrink-0 accent-foreground"
                checked={way === option.way}
                disabled={off}
                onChange={() => onChoose(option.way)}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-x-3 sm:flex-row">
                <span className={cn('shrink-0 sm:w-36', option.enabled ? 'text-foreground' : 'text-muted-foreground')}>{t(`way_${option.way}`)}</span>
                {option.note && <span className="min-w-0 text-muted-foreground">{noteText(option.note)}</span>}
              </span>
            </label>
          )
        })}
      </div>
    </section>
  )
}
