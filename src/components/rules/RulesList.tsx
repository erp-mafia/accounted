'use client'

import { Fragment, useCallback, useMemo, useState } from 'react'
import Link from 'next/link'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { EllipsisHorizontalIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { pressRowLink } from '@/components/ui/row-press'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { TH_CLASS, TD_CLASS, HOVER_REVEAL_CLASS, LIST_BLEED_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { Skeleton } from '@/components/ui/skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { BrandMark } from '@/components/parties/BrandMark'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useToast } from '@/components/ui/use-toast'
import { cn, formatDate } from '@/lib/utils'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import type { AutopilotEarned } from '@/lib/rules/autopilot-gate'
import { ruleCategoryAccount, type RuleMode, type RuleRow } from '@/lib/rules/model'
import { ruleWay, type RuleWay } from '@/lib/rules/way'
import { DIRECT_BOOKING_ON, type DirectBookingSettings } from '@/lib/transactions/direct-booking'
import { accountLabel, counterpartyTitle, ruleTitle } from './rule-text'
import { LetRuleBookDialog } from './LetRuleBookDialog'
import { PauseRuleDialog } from './PauseRuleDialog'
import { RuleWayMenu, saveRuleWay } from './RuleWay'

const LADDER: RuleMode[] = ['proposed', 'propose', 'auto', 'paused']
type Filter = 'all' | 'ready' | RuleMode
const COLUMNS = 6
/** The columns a phone does without: they are on the rule's own page. */
const WIDE_ONLY = 'hidden md:table-cell'
const NONE: ReadonlySet<string> = new Set()
const BOX_UNCONFIRMED: AutopilotEarned = { earned: false, reason: 'box_unconfirmed' }

interface RulesPayload {
  rules: RuleRow[]
  directBooking: DirectBookingSettings
  /** The rules the reader can let book on their own now; empty for one who may not. */
  offered: ReadonlySet<string>
  /** The rules that wait for their reverse-charge box before that; empty for one who may not. */
  boxUnconfirmed: ReadonlySet<string>
}

async function fetchRules(url: string): Promise<RulesPayload> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} ${res.status}`)
  const json = (await res.json()) as {
    data?: RuleRow[]
    direct_booking?: DirectBookingSettings
    autopilot_offered?: string[]
    autopilot_box_unconfirmed?: string[]
  }
  return {
    rules: json.data ?? [],
    directBooking: json.direct_booking ?? DIRECT_BOOKING_ON,
    offered: new Set(json.autopilot_offered ?? []),
    boxUnconfirmed: new Set(json.autopilot_box_unconfirmed ?? []),
  }
}

/**
 * What stands under the list: shown once the list has its length, since a list
 * of no rules, one or forty cannot be reserved for. Both read at the same time,
 * so nothing waits longer than the list itself.
 */
export function BelowRules({ children }: { children: React.ReactNode }) {
  const { isLoading } = useSWR<RulesPayload>('/api/rules', fetchRules)
  return <div className={cn('space-y-8', isLoading && 'invisible')}>{children}</div>
}

/**
 * Regler (UI v2 PR 5): every counterparty rule as one line that says how it
 * books: after a review, with one click or on its own (lib/rules/way.ts), and
 * opens the three to choose from. A rule starts as a suggestion, proposes once
 * confirmed, and can book on its own once it has earned it and an owner or
 * admin lets it (lib/rules/autopilot-gate.ts). Those steps are the toolbar's
 * segmented control, a step only while a rule is on it; the rules an owner or
 * admin can let book on their own have a segment too, where the row offers
 * it at rest. A correction shows in the Rättad column.
 */
export default function RulesList() {
  const t = useTranslations('rules')
  const tCommon = useTranslations('common')
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const { data: payload, error, isLoading, mutate } = useSWR<RulesPayload>('/api/rules', fetchRules)
  const data = payload?.rules
  const directBooking = payload?.directBooking ?? DIRECT_BOOKING_ON
  const offered = payload?.offered ?? NONE
  const boxUnconfirmed = payload?.boxUnconfirmed ?? NONE
  // The step a rule is on by what it does: one on 'auto' that is reviewed all the same proposes.
  const stepOf = useCallback((r: RuleRow): RuleMode => (r.mode === 'auto' && ruleWay(r, directBooking) !== 'own' ? 'propose' : r.mode), [directBooking])
  // Ready for the next step, unless a person chose to review it: that is an answer, not a rule waiting for one.
  const ready = useMemo(
    () => new Set((data ?? []).filter((r) => offered.has(r.id) && ruleWay(r, directBooking) !== 'review').map((r) => r.id)),
    [data, offered, directBooking],
  )
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [busyId, setBusyId] = useState<string | null>(null)
  // A row action that failed says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  // The rule the pause dialog asks about; kept while it closes so its title stays.
  const [pauseTarget, setPauseTarget] = useState<RuleRow | null>(null)
  const [pausing, setPausing] = useState(false)
  // The rule the "book on its own" dialog asks about, kept the same way.
  const [letTarget, setLetTarget] = useState<RuleRow | null>(null)
  const [letting, setLetting] = useState(false)
  const { dialogProps: deleteDialogProps, confirm: confirmDelete } = useDestructiveConfirm()

  const rows = useMemo(() => {
    const all = data ?? []
    const q = search.trim().toLowerCase()
    return all.filter((r) => (filter === 'all' || (filter === 'ready' ? ready.has(r.id) : stepOf(r) === filter)) && (!q || r.counterparty_name.includes(q) || r.debit_account.includes(q) || r.credit_account.includes(q)))
  }, [data, search, filter, ready, stepOf])

  const countFor = (m: RuleMode) => (data ?? []).filter((r) => stepOf(r) === m).length
  // A step shows while a rule is on it, or while it is the chosen one: never an empty promise.
  const steps = LADDER.filter((m) => m === 'propose' || countFor(m) > 0 || filter === m)
  const hasRules = (data?.length ?? 0) > 0

  async function resume(rule: RuleRow) {
    clearRowFailure()
    setBusyId(rule.id)
    try {
      const res = await fetch(`/api/rules/${rule.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'propose' }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body.error) {
        failRow(rule.id, `${t('toast_failed')}: ${getErrorMessage(body, { statusCode: res.status })}`)
        return
      }
      toast({ title: t('toast_resumed') })
      await mutate()
    } finally {
      setBusyId(null)
    }
  }

  async function removeRule(rule: RuleRow) {
    clearRowFailure()
    await confirmDelete(
      {
        title: t('delete_title', { counterparty: counterpartyTitle(rule.counterparty_name) }),
        // A paused rule also keeps the counterparty's history quiet: deleting it is not a stronger pause.
        description: rule.mode === 'paused' ? t('delete_description_paused') : t('delete_description'),
        confirmLabel: t('delete_confirm'),
      },
      async () => {
        // A refusal stays in the confirm, said in its footer.
        let res: Response
        try {
          res = await fetch(`/api/rules/${rule.id}`, { method: 'DELETE' })
        } catch {
          // No answer from the server: said in the footer too, where the same press tries again.
          return t('delete_failed')
        }
        // Already gone (deleted by someone else, or an answer that was lost): the list drops the row.
        if (res.status === 404) await mutate()
        if (!res.ok) return getErrorMessage(await res.json().catch(() => ({})), { statusCode: res.status })
        toast({ title: t('toast_deleted') })
        await mutate()
      },
    )
  }

  function openLet(rule: RuleRow) {
    setLetTarget(rule)
    setLetting(true)
  }

  async function chooseWay(rule: RuleRow, way: RuleWay) {
    if (way === ruleWay(rule, directBooking)) return
    clearRowFailure()
    if (way === 'own') return openLet(rule)
    setBusyId(rule.id)
    try {
      const saved = await saveRuleWay(rule, way)
      if (!saved.ok) {
        failRow(rule.id, `${t('toast_failed')}: ${getErrorMessage(saved.body, { statusCode: saved.status })}`)
        return
      }
      toast({ title: t('toast_way_changed') })
      await mutate()
    } finally {
      setBusyId(null)
    }
  }

  // First time: one sentence where the list would be, no toolbar over nothing.
  if (!isLoading && !error && !hasRules) {
    return <EmptyState title={t('empty_title')} description={t('empty_description')} />
  }

  // The ladder's steps first, Alla last with the whole count (V7 list toolbars).
  const filters = [
    // No number until the rules are read: a 0 then would be a claim.
    ...steps.flatMap((m) => {
      const step = { value: m as Filter, label: t(`filter_${m}`), count: data ? countFor(m) : undefined }
      // Rules ready for the next step, between the two; only while there are any.
      return m === 'propose' && (ready.size > 0 || filter === 'ready')
        ? [step, { value: 'ready' as Filter, label: t('filter_ready'), count: ready.size }]
        : [step]
    }),
    { value: 'all' as Filter, label: t('filter_all'), count: data?.length },
  ]

  return (
    <div className="stagger-enter space-y-4">
      {/* A failed refresh keeps the rows under one line (Stil v3 states). */}
      {error && data && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void mutate() }}>{tCommon('refresh_failed')}</AttnLine>
      )}

      {/* One toolbar row: the ladder step, then the search at the right end (V7 list toolbars). */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="max-w-full overflow-x-auto">
          <SegmentedControl value={filter} onChange={setFilter} options={filters} aria-label={t('ladder_label')} className="whitespace-nowrap" />
        </div>
        <ToolbarSearch
          placeholder={t('search')}
          aria-label={t('search')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          containerClassName={TOOLBAR_SEARCH_END_CLASS}
        />
      </div>

      <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={cn(TH_CLASS, 'w-full')}>{t('th_rule')}</th>
              <th className={TH_CLASS}>{t('th_way')}</th>
              <th className={cn(TH_CLASS, WIDE_ONLY, 'text-right')}>{t('th_hits')}</th>
              <th className={cn(TH_CLASS, WIDE_ONLY, 'text-right')}>{t('th_corrections')}</th>
              <th className={cn(TH_CLASS, WIDE_ONLY)}>{t('th_last')}</th>
              <th className={cn(TH_CLASS, 'w-10')} aria-hidden="true"></th>
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              // animate-late: LateReveal's hold-back on the row itself, so a
              // fast load never flashes the skeleton rows. Shaped like the rows.
              [1, 2, 3].map((i) => (
                <tr key={i} aria-busy className="animate-late">
                  <td className={TD_CLASS}>
                    <Skeleton className="h-4 w-full max-w-64" />
                  </td>
                  <td className={TD_CLASS}>
                    <Skeleton className="h-4 w-24" />
                  </td>
                  <td className={cn(TD_CLASS, WIDE_ONLY)}>
                    <Skeleton className="ml-auto h-4 w-6" />
                  </td>
                  <td className={cn(TD_CLASS, WIDE_ONLY)}>
                    <Skeleton className="ml-auto h-4 w-6" />
                  </td>
                  <td className={cn(TD_CLASS, WIDE_ONLY)}>
                    <Skeleton className="h-4 w-20" />
                  </td>
                  <td className={TD_CLASS} />
                </tr>
              ))
            ) : error && !data ? (
              <tr>
                <td colSpan={COLUMNS} className="px-2">
                  <LoadError title={t('load_failed')} onRetry={() => void mutate()} />
                </td>
              </tr>
            ) : rows.length === 0 ? (
              // No hits for the search or the step: one muted line with the way back.
              <tr>
                <td colSpan={COLUMNS} className={cn(TD_CLASS, 'text-muted-foreground')}>
                  {t('no_matches')}{' '}
                  <button
                    type="button"
                    className={QUIET_LINK_CLASS}
                    onClick={() => {
                      setSearch('')
                      setFilter('all')
                    }}
                  >
                    {tCommon('clear_search')}
                  </button>
                </td>
              </tr>
            ) : (
              rows.map((r) => (
                <Fragment key={r.id}>
                <tr className="group cursor-pointer transition-colors duration-150 hover:bg-secondary/35" onClick={pressRowLink}>
                  {/* py-2.5 keeps the 22px mark inside the 44px row. */}
                  <td className={cn(TD_CLASS, 'max-w-0 py-2.5 align-middle md:min-w-[240px]')}>
                    <div className="flex min-w-0 items-center gap-2">
                      <BrandMark name={counterpartyTitle(r.counterparty_name)} className="shrink-0" />
                      <Link href={`/rules/${r.id}`} data-row-link title={ruleTitle(r)} className="min-w-0 truncate">
                        <span className="text-foreground">{counterpartyTitle(r.counterparty_name)}</span>
                        <span className="text-muted-foreground"> → {accountLabel(ruleCategoryAccount(r))}</span>
                      </Link>
                    </div>
                  </td>
                  {/* py-2 and a flex box keep the 28px controls inside the 44px row. */}
                  <td className={cn(TD_CLASS, 'whitespace-nowrap py-2 align-middle')}>
                    <div className="flex min-h-7 items-center gap-1">
                      <RuleWayMenu
                        rule={r}
                        directBooking={directBooking}
                        offered={offered.has(r.id)}
                        evidence={boxUnconfirmed.has(r.id) ? BOX_UNCONFIRMED : null}
                        readOnly={!canWrite}
                        disabled={busyId === r.id}
                        onChoose={(way) => void chooseWay(r, way)}
                      />
                      {ready.has(r.id) && (
                        <Button
                          variant="row"
                          className={cn('hidden md:inline-flex', filter !== 'ready' && HOVER_REVEAL_CLASS)}
                          disabled={busyId === r.id}
                          aria-label={t('let_book_label', { rule: counterpartyTitle(r.counterparty_name) })}
                          onClick={() => openLet(r)}
                        >
                          {t('let_book')}
                        </Button>
                      )}
                    </div>
                  </td>
                  <td className={cn(TD_CLASS, WIDE_ONLY, 'text-right tabular-nums')}>{r.occurrence_count}</td>
                  <td className={cn(TD_CLASS, WIDE_ONLY, 'text-right tabular-nums', r.corrections === 0 && 'text-muted-foreground')}>
                    {r.corrections || '-'}
                  </td>
                  <td className={cn(TD_CLASS, WIDE_ONLY, 'whitespace-nowrap text-muted-foreground date-figures')}>
                    {r.last_seen_date ? formatDate(r.last_seen_date) : '-'}
                  </td>
                  {/* py-2 and a flex box keep the 28px menu button inside the 44px row. */}
                  <td className={cn(TD_CLASS, 'py-2 align-middle')}>
                    <div className="flex justify-end">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            className={cn('text-muted-foreground hover:text-foreground data-[state=open]:opacity-100', HOVER_REVEAL_CLASS)}
                            aria-label={t('more')}
                            disabled={busyId === r.id}
                          >
                            <EllipsisHorizontalIcon className="h-4 w-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          {r.mode === 'paused' ? (
                            <DropdownMenuItem disabled={!canWrite} onClick={() => void resume(r)}>{t('resume')}</DropdownMenuItem>
                          ) : (
                            <DropdownMenuItem
                              disabled={!canWrite}
                              onClick={() => {
                                setPauseTarget(r)
                                setPausing(true)
                              }}
                            >
                              {t('pause')}
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuItem disabled={!canWrite} onClick={() => void removeRule(r)}>{t('delete')}</DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </td>
                </tr>
                {failureFor(r.id) && (
                  <tr>
                    <td colSpan={COLUMNS} className="px-2 pb-2">
                      <RowFailure>{failureFor(r.id)}</RowFailure>
                    </td>
                  </tr>
                )}
                </Fragment>
              ))
            )}
          </tbody>
        </table>
      </div>

      {pauseTarget && (
        <PauseRuleDialog
          open={pausing}
          onOpenChange={setPausing}
          rule={pauseTarget}
          onPaused={async () => {
            toast({ title: t('toast_paused') })
            await mutate()
          }}
        />
      )}
      {letTarget && (
        <LetRuleBookDialog
          open={letting}
          onOpenChange={setLetting}
          rule={letTarget}
          onAllowed={async () => {
            toast({ title: t('toast_auto_on') })
            // The last ready one: on to the rules that book on their own, not an empty list.
            if (filter === 'ready' && ready.size <= 1) setFilter('auto')
            await mutate()
          }}
        />
      )}
      <DestructiveConfirmDialog {...deleteDialogProps} />
    </div>
  )
}
