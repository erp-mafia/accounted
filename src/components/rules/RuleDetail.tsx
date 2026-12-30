'use client'

import { useId, useState } from 'react'
import Link from 'next/link'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { LoadError, NotFoundState } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { TH_CLASS, TD_CLASS } from '@/components/ui/dry-table'
import { RowFailure } from '@/components/ui/row-failure'
import { useToast } from '@/components/ui/use-toast'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { ruleCategoryAccount, ruleDirection, ruleOrigin, ruleSettlementAccount, type RuleRow } from '@/lib/rules/model'
import { canChooseOwn, ruleWay, ruleWays, type RuleWay } from '@/lib/rules/way'
import type { RuleMatch } from '@/lib/rules/service'
import type { RuleTrackRecord } from '@/lib/rules/track-record'
import { amountLimitOf, type AutopilotAmountLimit, type AutopilotEarned } from '@/lib/rules/autopilot-gate'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { DIRECT_BOOKING_ON, type DirectBookingSettings } from '@/lib/transactions/direct-booking'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { AmountLimitSelect } from './AmountLimitSelect'
import { LetRuleBookDialog } from './LetRuleBookDialog'
import { PauseRuleDialog } from './PauseRuleDialog'
import { RuleTestRunDifferences, RuleTestRunValue, useRuleTestRun } from './RuleTestRun'
import { RuleWayChoice, saveRuleWay } from './RuleWay'
import { accountLabel, counterpartyTitle, ruleTitle, vatLabelKey } from './rule-text'

interface Payload {
  rule: RuleRow
  matches: RuleMatch[]
  direct_booking?: DirectBookingSettings
  /** Null when it could not be read; absent from an older server. */
  track_record?: RuleTrackRecord | null
  /** Whether the rule has earned booking on its own; null when unread, absent from an older server. */
  autopilot?: AutopilotEarned | null
  /** Whether the reader is an owner or admin, who may let the rule book on its own. */
  can_manage?: boolean
}

async function fetchRule(url: string): Promise<Payload> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} ${res.status}`)
  const json = (await res.json()) as { data: Payload }
  return json.data
}

/**
 * One rule (UI v2 PR 5): what it does as one sentence, how its hits are
 * booked as one choice of three (lib/rules/way.ts), this year's matches with
 * the ones it booked itself marked, and beside them the few facts to judge it
 * by, with a test run over the last 12 months on request. Booking on its own
 * is there to choose once the rule has earned it (lib/rules/autopilot-gate.ts)
 * and only for an owner or admin, after a confirmation that says what it will
 * do; a rule that does it says how far an amount may differ before it waits
 * for a person. The top bar pauses the rule, which asks why, or resumes it; a paused
 * rule says since when and why where the choice stood.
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
  const limitLabelId = useId()
  const [limitFailure, setLimitFailure] = useState<string | null>(null)

  async function resume() {
    setBusy(true)
    try {
      const res = await fetch(`/api/rules/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'propose' }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body.error) {
        toast({ title: t('toast_failed'), description: getErrorMessage(body, { statusCode: res.status }), variant: 'destructive' })
        return
      }
      toast({ title: t('toast_resumed') })
      await mutate()
    } finally {
      setBusy(false)
    }
  }

  async function chooseLimit(limit: AutopilotAmountLimit) {
    setBusy(true)
    setLimitFailure(null)
    try {
      const res = await fetch(`/api/rules/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auto_amount_limit: limit }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body.error) {
        setLimitFailure(getErrorMessage(body, { statusCode: res.status }))
        return
      }
      toast({ title: t('toast_way_changed') })
      await mutate()
    } catch {
      // No answer from the server: said beside the choice, which still shows the limit that stands.
      setLimitFailure(t('toast_failed'))
    } finally {
      setBusy(false)
    }
  }

  async function chooseWay(rule: RuleRow, way: RuleWay) {
    if (way === 'own') {
      setAllowingAuto(true)
      return
    }
    setBusy(true)
    try {
      const saved = await saveRuleWay(rule, way)
      if (!saved.ok) {
        toast({ title: t('toast_failed'), description: getErrorMessage(saved.body, { statusCode: saved.status }), variant: 'destructive' })
        return
      }
      toast({ title: t('toast_way_changed') })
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
  const directBooking = data.direct_booking ?? DIRECT_BOOKING_ON
  const evidence = data.autopilot ?? null
  const canManage = data.can_manage === true
  const options = ruleWays(rule, directBooking, {
    offered: canManage && canChooseOwn(rule, directBooking, evidence?.earned === true),
    canManage,
    evidence,
  })
  const way = ruleWay(rule, directBooking)
  const vatKey = rule.vat_treatment ? vatLabelKey(rule.vat_treatment) : null

  return (
    <>
      <PageHeader
        title={<span data-ph-mask>{ruleTitle(rule)}</span>}
        parent={{ label: tNav('v2_rules'), href: '/rules' }}
        action={
          rule.mode === 'paused' ? (
            <Button size="toolbar" disabled={!canWrite || busy} title={lockedTitle} onClick={() => void resume()}>
              {t('resume')}
            </Button>
          ) : (
            <Button size="toolbar" variant="outline" disabled={!canWrite || busy} title={lockedTitle} onClick={() => setPausing(true)}>
              {t('pause')}
            </Button>
          )
        }
      />
      <LetRuleBookDialog
        open={allowingAuto}
        onOpenChange={setAllowingAuto}
        rule={rule}
        onAllowed={async () => {
          toast({ title: t('toast_auto_on') })
          await mutate()
        }}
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

      <div className="grid gap-x-12 gap-y-8 md:grid-cols-[minmax(0,1fr)_280px]">
        <div className="min-w-0 space-y-8">
          <p className="max-w-[96ch] text-[13px] leading-5" data-ph-mask>
            {t('sentence', {
              direction: ruleDirection(rule.debit_account, rule.credit_account),
              counterparty: counterpartyTitle(rule.counterparty_name),
              account: accountLabel(ruleCategoryAccount(rule)),
              vat: vatKey ? ` ${t(vatKey)}` : '',
              settlement: accountLabel(ruleSettlementAccount(rule)),
            })}
          </p>

          {rule.mode === 'paused' ? (
            <AttnLine>
              {t('paused_line', { date: rule.paused_at ? formatDate(rule.paused_at) : '' })}
              {rule.paused_reason && <span data-ph-mask>: {rule.paused_reason}</span>}
            </AttnLine>
          ) : (
            <div className="space-y-4">
              <RuleWayChoice
                way={way}
                options={options}
                disabled={!canWrite || busy}
                lockedTitle={lockedTitle}
                onChoose={(way) => void chooseWay(rule, way)}
              />
              {way === 'own' && (
                <div className="flex flex-col gap-x-3 gap-y-1.5 text-[13px] sm:flex-row sm:flex-wrap sm:items-center" title={lockedTitle}>
                  <span id={limitLabelId} className="shrink-0 text-muted-foreground">
                    {t('limit_label')}
                  </span>
                  <AmountLimitSelect
                    value={amountLimitOf(rule)}
                    onChange={(limit) => void chooseLimit(limit)}
                    labelledBy={limitLabelId}
                    disabled={!canWrite || busy}
                    widest={canManage ? undefined : amountLimitOf(rule)}
                  />
                  {limitFailure && <RowFailure className="basis-full">{limitFailure}</RowFailure>}
                </div>
              )}
            </div>
          )}

          <section>
            <h2 className="mb-2 text-xs font-medium text-muted-foreground">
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
          </section>
        </div>

        <aside className="text-[13px]">
          <h2 className="mb-2 text-xs font-medium text-muted-foreground">{t('facts_title')}</h2>
          <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1.5">
            <Fact label={t('hits_label')}>
              <span className="tabular-nums">{t('hits_line', { hits: rule.occurrence_count, corrections: rule.corrections })}</span>
            </Fact>
            {data.track_record && (
              <Fact label={t('track_label')}>
                <TrackRecordValue record={data.track_record} />
              </Fact>
            )}
            <Fact label={t('dry_run_label')}>
              <RuleTestRunValue state={testRun.state} run={testRun.run} />
            </Fact>
            <Fact label={t('created_label')}>
              <span className="block">{formatDate(rule.created_at)}</span>
              <span className="block text-muted-foreground">{t(`origin_${ruleOrigin(rule.source)}`)}</span>
            </Fact>
          </dl>
        </aside>
      </div>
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

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  )
}
