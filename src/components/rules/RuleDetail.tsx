'use client'

import { useState } from 'react'
import Link from 'next/link'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { PageHeader } from '@/components/ui/page-header'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { LoadError, NotFoundState } from '@/components/ui/empty-state'
import { TH_CLASS, TD_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import {
  autopilotHindrance,
  hitsUntilAuto,
  ruleOrigin,
  ruleStep,
  ruleThen,
  ruleWhen,
  RULE_LADDER,
  type RuleMode,
  type RuleRow,
} from '@/lib/rules/model'
import type { RuleMatch } from '@/lib/rules/service'
import type { RuleTrackRecord } from '@/lib/rules/track-record'
import type { AutopilotEarned } from '@/lib/rules/autopilot-gate'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { rememberedReverseChargeKind } from '@/lib/bookkeeping/learned-reverse-charge-box'
import { DIRECT_BOOKING_ON, type DirectBookingSettings } from '@/lib/transactions/direct-booking'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { alwaysReviewToastKey, ModeChip, OneClickControl, saveAlwaysReview } from './RulesList'
import { PauseRuleDialog } from './PauseRuleDialog'
import { RuleTestRunDifferences, RuleTestRunValue, useRuleTestRun } from './RuleTestRun'
import { accountLabel, counterpartyTitle, ruleTitle, vatLabelKey } from './rule-text'

interface Payload {
  rule: RuleRow
  matches: RuleMatch[]
  direct_booking?: DirectBookingSettings
  /** Null when it could not be read; absent from an older server. */
  track_record?: RuleTrackRecord | null
  /** Whether the rule has earned booking on its own; null when unread, absent from an older server. */
  autopilot?: AutopilotEarned | null
}

async function fetchRule(url: string): Promise<Payload> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} ${res.status}`)
  const json = (await res.json()) as { data: Payload }
  return json.data
}

function Pill({ children }: { children: React.ReactNode }) {
  return <span className="rounded-md border border-border px-2.5 py-0.5 text-xs">{children}</span>
}

/**
 * One rule (UI v2 PR 5): Om / Gör as pills, the sentence Accounted reads
 * the rule as, a test run over the last 12 months on request, this year's
 * matches, and the side with origin, trust and links. One primary action:
 * pause, which asks why, or resume; a paused rule says why above the ladder.
 * The auto step: once the rule has earned it (lib/rules/autopilot-gate.ts),
 * an owner or admin lets it book on its own after a confirmation that says
 * what it will do; the matches it booked itself are marked below.
 */
export default function RuleDetail({ id }: { id: string }) {
  const t = useTranslations('rules')
  const tNav = useTranslations('nav')
  const tCommon = useTranslations('common')
  const { toast } = useToast()
  const { data, isLoading, error, mutate } = useSWR<Payload>(`/api/rules/${id}`, fetchRule)
  const [busy, setBusy] = useState(false)
  const [pausing, setPausing] = useState(false)
  const [allowingAuto, setAllowingAuto] = useState(false)
  const { canWrite } = useCanWrite()
  const { lockedTitle } = useViewerLock()
  const testRun = useRuleTestRun(id)

  async function setMode(mode: RuleMode) {
    const before = data?.rule.mode
    setBusy(true)
    try {
      const res = await fetch(`/api/rules/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body.error) {
        toast({ title: t('toast_failed'), description: getErrorMessage(body, { statusCode: res.status }), variant: 'destructive' })
        return
      }
      toast({
        title:
          mode === 'paused'
            ? t('toast_paused')
            : mode === 'auto'
              ? t('toast_auto_on')
              : before === 'auto'
                ? t('toast_auto_off')
                : t('toast_resumed'),
      })
      await mutate()
    } finally {
      setBusy(false)
    }
  }

  async function setAlwaysReview(rule: RuleRow, alwaysReview: boolean) {
    setBusy(true)
    try {
      const saved = await saveAlwaysReview(id, alwaysReview)
      if (!saved.ok) {
        toast({ title: t('toast_failed'), description: getErrorMessage(saved.body, { statusCode: saved.status }), variant: 'destructive' })
        return
      }
      toast({ title: t(alwaysReviewToastKey(rule, alwaysReview)) })
      await mutate()
    } finally {
      setBusy(false)
    }
  }

  if (isLoading) {
    return (
      <LateReveal className="space-y-3" aria-label={t('loading')}>
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-4 w-2/3" />
      </LateReveal>
    )
  }
  // fetchRule throws "<url> <status>": a 404 is a rule that does not exist,
  // anything else a load that failed and can be tried again.
  const notFound = error instanceof Error && / 404$/.test(error.message)
  if (error || !data) {
    // The header and the way back stay on both states.
    return (
      <>
        <PageHeader title={tNav('v2_rules')} />
        {error && !notFound ? (
          <LoadError title={t('detail_load_failed')} onRetry={() => void mutate()} />
        ) : (
          <NotFoundState title={t('not_found')} backHref="/rules" backLabel={tCommon('back_to_list')} />
        )}
      </>
    )
  }

  const { rule, matches } = data
  const step = ruleStep(rule.mode)
  const remaining = hitsUntilAuto(rule)
  const autopilot = data.autopilot ?? null
  const earned = autopilot?.earned === true
  const when = ruleWhen(rule)
  const then = ruleThen(rule)
  const dir = when.find((w) => w.kind === 'direction')?.value
  const vatKey = rule.vat_treatment ? vatLabelKey(rule.vat_treatment) : null
  const vatText = vatKey ? t(vatKey) : rule.vat_treatment ?? ''

  // A rule reviewed on every hit never books on its own, whatever its step.
  const hindrance = autopilotHindrance(rule, data.direct_booking ?? DIRECT_BOOKING_ON)
  const booksOnItsOwn = rule.mode === 'auto' && !hindrance

  const read = t('read_sentence', {
    counterparty: counterpartyTitle(rule.counterparty_name),
    direction: t(`direction_${dir ?? 'unknown'}`),
    account: accountLabel(then[0].value),
    vat: vatText ? t('read_vat', { vat: vatText }) : '',
    outcome: booksOnItsOwn ? t('read_outcome_auto') : t('read_outcome_propose'),
  })

  const stepText = [
    t(`origin_${ruleOrigin(rule.source)}`) + (rule.created_at ? ` · ${formatDate(rule.created_at)}` : ''),
    rule.mode === 'paused'
      ? t('step_paused', { date: rule.paused_at ? formatDate(rule.paused_at) : '' })
      : t('step_propose', { hits: rule.occurrence_count, corrections: rule.corrections }),
    hindrance ? t('step_auto_reviewed') : booksOnItsOwn ? t('step_auto_on') : earned ? t('step_auto_ready') : t('step_auto_soon'),
  ]

  return (
    <>
      <PageHeader
        title={<span data-ph-mask>{ruleTitle(rule)}</span>}
        parent={{ label: tNav('v2_rules'), href: '/rules' }}
        action={
          rule.mode === 'paused' ? (
            <Button size="toolbar" disabled={!canWrite || busy} title={lockedTitle} onClick={() => void setMode('propose')}>
              {t('resume')}
            </Button>
          ) : (
            <Button size="toolbar" variant="outline" disabled={!canWrite || busy} title={lockedTitle} onClick={() => setPausing(true)}>
              {t('pause')}
            </Button>
          )
        }
      />
      <ConfirmDialog
        open={allowingAuto}
        onOpenChange={setAllowingAuto}
        title={t('auto_confirm_title')}
        description={t('auto_confirm_body', {
          counterparty: counterpartyTitle(rule.counterparty_name),
          account: accountLabel(then[0].value),
        })}
        confirmLabel={t('auto_turn_on')}
        onConfirm={() => setMode('auto')}
      />
      <PauseRuleDialog
        open={pausing}
        onOpenChange={setPausing}
        rule={rule}
        onPaused={async () => {
          toast({ title: t('toast_paused') })
          await mutate()
        }}
      />

      <div className="mb-5 flex overflow-hidden">
        {RULE_LADDER.map((m, i) => (
          <div
            key={m}
            className={cn(
              'flex min-w-0 flex-1 flex-col justify-center gap-0.5 border-r-hairline px-3 py-2 last:border-r-0',
              i === step && 'bg-secondary shadow-[inset_0_-2px_0_hsl(var(--foreground))]',
              i === step && rule.mode === 'paused' && 'shadow-[inset_0_-2px_0_hsl(var(--destructive))]',
            )}
          >
            <span
              className={cn(
                'truncate text-xs font-semibold',
                i < step ? 'text-success' : i === step ? 'text-foreground' : 'text-muted-foreground',
              )}
            >
              {t(`mode_${m}`)}
              {i === step && rule.mode === 'paused' ? ` · ${t('mode_paused').toLowerCase()}` : ''}
            </span>
            <span className={cn('truncate text-xs', i > step ? 'text-muted-foreground' : 'text-foreground/80')}>
              {stepText[i]}
            </span>
          </div>
        ))}
      </div>

      <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0">
          <div className="rounded-lg px-4 py-3 text-[13px] bg-control shadow-raised">
            <div className="flex flex-wrap items-center gap-2 py-1">
              <span className="w-10 text-muted-foreground">{t('om')}</span>
              {when.map((w) => (
                <Pill key={w.kind + w.value}>
                  {w.kind === 'counterparty' ? t('when_counterparty', { name: counterpartyTitle(w.value) }) : t(`when_direction_${w.value}`)}
                </Pill>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2 py-1">
              <span className="w-10 text-muted-foreground">{t('gor')}</span>
              {then.map((x) => (
                <Pill key={x.kind + x.value}>
                  {x.kind === 'account'
                    ? t('then_account', { account: accountLabel(x.value) })
                    : x.kind === 'vat'
                      ? t('then_vat', { vat: vatText })
                      : t('then_settlement', { account: accountLabel(x.value) })}
                </Pill>
              ))}
            </div>
          </div>

          <p className="my-4 max-w-[64ch] text-[13px] leading-relaxed text-foreground/85">
            <span className="text-muted-foreground">{t('read_lead')}</span> {read}
          </p>

          <h2 className="mb-2 mt-6 text-xs font-medium text-muted-foreground">
            {t('matches_title')}
          </h2>
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <th className={cn(TH_CLASS, '!pl-0')}>{t('th_date')}</th>
                <th className={cn(TH_CLASS, 'w-full')}>{t('th_text')}</th>
                <th className={cn(TH_CLASS, 'text-right')}>{t('th_amount')}</th>
                <th className={cn(TH_CLASS, '!pr-0')}>{t('th_entry')}</th>
              </tr>
            </thead>
            <tbody>
              {matches.length === 0 ? (
                <tr>
                  <td colSpan={4} className={cn(TD_CLASS, '!pl-0 text-muted-foreground')}>
                    {t('matches_empty')}
                  </td>
                </tr>
              ) : (
                matches.map((m) => (
                  <tr key={m.id}>
                    <td className={cn(TD_CLASS, '!pl-0 whitespace-nowrap date-figures text-muted-foreground')}>{formatDate(m.date)}</td>
                    <td className={cn(TD_CLASS, 'max-w-0 truncate')}>
                      <span data-ph-mask>{m.description}</span>
                      {m.booked_by_rule && <span className="ml-2 text-xs text-muted-foreground">{t('booked_by_rule')}</span>}
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums', m.amount > 0 && 'text-success')}>
                      {formatRowAmount(m.amount, m.currency)}
                    </td>
                    <td className={cn(TD_CLASS, '!pr-0 whitespace-nowrap')}>
                      {m.journal_entry_id ? (
                        <Link href={`/bookkeeping/${m.journal_entry_id}`} className="underline underline-offset-[3px]">
                          {t('open_entry')}
                        </Link>
                      ) : (
                        <span className="text-muted-foreground">-</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>

          <RuleTestRunDifferences state={testRun.state} />
        </div>

        <aside className="text-[13px]">
          <Section title={t('sect_origin')}>
            <Kv k={t('created_from')} v={t(`origin_${ruleOrigin(rule.source)}`)} />
            <Kv k={t('since')} v={formatDate(rule.created_at)} />
            <Kv k={t('edited')} v={rule.updated_at !== rule.created_at ? formatDate(rule.updated_at) : t('never')} />
            {data.track_record?.version != null && (
              <Kv k={t('version_label')} v={<span className="tabular-nums">{data.track_record.version}</span>} />
            )}
          </Section>
          <Section title={t('sect_trust')}>
            <Kv k={t('mode_label')} v={<ModeChip mode={rule.mode} />} />
            {rule.mode === 'paused' && rule.paused_reason && (
              <Kv k={t('paused_why_label')} v={<span data-ph-mask>{rule.paused_reason}</span>} />
            )}
            <Kv k={t('hits_label')} v={t('hits_line', { hits: rule.occurrence_count, corrections: rule.corrections })} />
            {data.track_record && <Kv k={t('track_label')} v={<TrackRecordValue record={data.track_record} />} />}
            <Kv k={t('dry_run_label')} v={<RuleTestRunValue state={testRun.state} run={testRun.run} />} />
            <Kv
              k={t('th_one_click')}
              v={
                <OneClickControl
                  rule={rule}
                  directBooking={data.direct_booking ?? DIRECT_BOOKING_ON}
                  disabled={!canWrite || busy}
                  onChange={(alwaysReview) => void setAlwaysReview(rule, alwaysReview)}
                />
              }
            />
            <Kv
              k={t('next_label')}
              v={
                <NextStep
                  rule={rule}
                  hindrance={hindrance}
                  autopilot={autopilot}
                  remaining={remaining}
                  disabled={!canWrite || busy}
                  lockedTitle={lockedTitle}
                  onAllow={() => setAllowingAuto(true)}
                  onStop={() => void setMode('propose')}
                />
              }
            />
          </Section>
          <Section title={t('sect_linked')}>
            <Kv k={t('linked_transactions')} v={<Link href="/transactions" className="underline underline-offset-[3px]">{t('open_transactions')}</Link>} />
            <Kv k={t('linked_counterparty')} v={<Link href="/parties" className="underline underline-offset-[3px]">{counterpartyTitle(rule.counterparty_name)}</Link>} />
            <Kv k={t('linked_agents')} v={<span className="text-muted-foreground">{t('agents_same_rule')}</span>} />
          </Section>
        </aside>
      </div>
    </>
  )
}

/**
 * The rule's next step on the ladder, and the one button that takes it: let
 * an earned rule book on its own, or stop one that does. A rule reviewed on
 * every hit says why instead, and is offered nothing. A rule on 'auto' whose
 * evidence no longer holds says how far it is from booking again.
 * Without the gate's verdict (an older server, an unread record) the hit
 * count stands in, as before.
 */
function NextStep({
  rule,
  hindrance,
  autopilot,
  remaining,
  disabled,
  lockedTitle,
  onAllow,
  onStop,
}: {
  rule: RuleRow
  hindrance: ReturnType<typeof autopilotHindrance>
  autopilot: AutopilotEarned | null
  remaining: number
  disabled: boolean
  lockedTitle?: string
  onAllow: () => void
  onStop: () => void
}) {
  const t = useTranslations('rules')
  if (rule.mode === 'paused') return <>{t('next_paused')}</>
  const reviewed = !hindrance
    ? null
    : rule.vat_treatment === 'unknown'
      ? t('next_vat_unknown')
      : rememberedReverseChargeKind(rule) !== null
        ? t('next_box')
        : t('next_reviewed')
  if (reviewed && rule.mode !== 'auto') return <>{reviewed}</>
  if (rule.mode === 'auto') {
    return (
      <>
        <span className="block">
          {reviewed ?? (autopilot && !autopilot.earned ? t('next_auto_on_waiting', { count: autopilot.needed }) : t('next_auto_on'))}
        </span>
        <Button size="toolbar" variant="outline" className="mt-1.5" disabled={disabled} title={lockedTitle} onClick={onStop}>
          {t('auto_turn_off')}
        </Button>
      </>
    )
  }
  if (rule.mode !== 'propose') return <>{t('next_auto', { count: remaining })}</>
  if (!autopilot) return <>{t('next_auto_unread')}</>
  if (!autopilot.earned) return <>{t('next_auto', { count: autopilot.needed })}</>
  return (
    <>
      <span className="block">{t('next_ready', { count: autopilot.decided })}</span>
      <Button size="toolbar" className="mt-1.5" disabled={disabled} title={lockedTitle} onClick={onAllow}>
        {t('auto_turn_on')}
      </Button>
    </>
  )
}

/**
 * How often the rule's suggestion was booked as proposed (lib/rules/track-record),
 * and the same since its current version when it has been changed.
 */
function TrackRecordValue({ record }: { record: RuleTrackRecord }) {
  const t = useTranslations('rules')
  const overall =
    record.decided === 0
      ? t('track_none')
      : t(record.capped ? 'track_capped' : 'track_line', { right: record.as_proposed, count: record.decided })
  const current =
    record.version != null && record.version > 1 && record.current
      ? record.current.decided === 0
        ? t('track_current_none', { version: record.version })
        : t('track_current', { version: record.version, right: record.current.as_proposed, count: record.current.decided })
      : null
  return (
    <>
      <span className="tabular-nums">{overall}</span>
      {current && <span className="block tabular-nums text-muted-foreground">{current}</span>}
    </>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-5">
      <h2 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h2>
      <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1.5">{children}</dl>
    </div>
  )
}

function Kv({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{k}</dt>
      <dd className="min-w-0">{v}</dd>
    </>
  )
}
