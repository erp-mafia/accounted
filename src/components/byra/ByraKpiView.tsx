'use client'

import { useMemo, useState, useTransition, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { ArrowDownIcon, ArrowUpIcon, CheckIcon, ChevronDownIcon, SpinnerIcon } from '@/components/icons'
import { cn, formatCurrency, formatDate, formatRowAmount } from '@/lib/utils'
import { shortDate } from '@/lib/byra/tasks/format'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { AttnLine } from '@/components/ui/attn-line'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { TH_CLASS, TD_CLASS } from '@/components/ui/dry-table'
import { ContextPicker } from '@/components/common/ContextPicker'
import type { MonthlyDataPoint } from '@/components/reports/IncomeExpenseChart'
import {
  KPI_PERIOD_PRESETS,
  type KpiPeriodPreset,
} from '@/lib/byra/kpi-aggregate'
import type { ByraKpiClientRow } from '@/lib/byra/kpi-overview'
import { useEnterClient } from './use-enter-client'

// Recharts is heavy: defer the chart so the tiles and table render first
// (same pattern as components/reports/lazy-views/IncomeStatementView.tsx).
const IncomeExpenseChart = dynamic(
  () => import('@/components/reports/IncomeExpenseChart').then((m) => m.IncomeExpenseChart),
  {
    ssr: false,
    loading: () => (
      <LateReveal>
        <Skeleton className="h-64 w-full" />
      </LateReveal>
    ),
  },
)

interface ByraKpiViewProps {
  preset: KpiPeriodPreset
  allClients: Array<{ companyId: string; name: string }>
  selectedIds: string[]
  rows: ByraKpiClientRow[]
  months: MonthlyDataPoint[]
  /** The switch to the firm's own figures, for who runs the team. */
  viewSwitch: ReactNode
}

type SortKey = 'name' | 'revenue' | 'result' | 'margin' | 'cash' | 'vatLiability' | 'unbookedCount'

const NUMERIC_SORT_KEYS: SortKey[] = [
  'revenue',
  'result',
  'margin',
  'cash',
  'vatLiability',
  'unbookedCount',
]

/** An overview across clients reads in whole kronor: öre in a headline or a column of sums are noise. */
const WHOLE_KRONOR = { maximumFractionDigits: 0 } as const

function formatMargin(margin: number | null): string {
  if (margin === null) return '-'
  return `${new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 1 }).format(margin)} %`
}

/**
 * The Nyckeltal surface (WL-16): period preset + client picker filter the
 * URL (the server page refetches), tiles and chart summarize the selection,
 * and the table ranks clients. Entering a client is the same WL-09 soft
 * switch as the client list.
 */
export default function ByraKpiView({
  preset,
  allClients,
  selectedIds,
  rows,
  months,
  viewSwitch,
}: ByraKpiViewProps) {
  const t = useTranslations('byra')
  const tClients = useTranslations('clients')
  const locale = useLocale()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [isPending, startTransition] = useTransition()
  const { pendingId, enter } = useEnterClient()
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({
    key: 'revenue',
    desc: true,
  })

  const hasExplicitFilter = searchParams.has('companies')
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])

  const updateParams = (mutate: (params: URLSearchParams) => void) => {
    const params = new URLSearchParams(searchParams.toString())
    mutate(params)
    const query = params.toString()
    startTransition(() => {
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
    })
  }

  const handlePreset = (id: string) => {
    updateParams((params) => params.set('period', id))
  }

  /**
   * Picker semantics: no `companies` param = all clients. Choosing a client
   * in the all state focuses on that client; further clicks toggle. An empty
   * or complete selection collapses back to the all state.
   */
  const handleToggleCompany = (companyId: string) => {
    updateParams((params) => {
      const next = hasExplicitFilter ? new Set(selectedIds) : new Set<string>()
      if (next.has(companyId)) next.delete(companyId)
      else next.add(companyId)
      if (next.size === 0 || next.size === allClients.length) {
        params.delete('companies')
      } else {
        params.set(
          'companies',
          allClients
            .filter((c) => next.has(c.companyId))
            .map((c) => c.companyId)
            .join(','),
        )
      }
    })
  }

  const handleAllCompanies = () => {
    updateParams((params) => params.delete('companies'))
  }

  const handleSort = (key: SortKey) => {
    setSort((prev) =>
      prev.key === key
        ? { key, desc: !prev.desc }
        : { key, desc: NUMERIC_SORT_KEYS.includes(key) },
    )
  }

  const sortedRows = useMemo(() => {
    const dir = sort.desc ? -1 : 1
    return [...rows].sort((a, b) => {
      if (sort.key === 'name') return dir * a.name.localeCompare(b.name, 'sv')
      const av = a[sort.key] ?? Number.NEGATIVE_INFINITY
      const bv = b[sort.key] ?? Number.NEGATIVE_INFINITY
      if (av !== bv) return dir * (av - bv)
      return a.name.localeCompare(b.name, 'sv')
    })
  }, [rows, sort])

  const okRows = rows.filter((r) => !r.failed)
  const failedCount = rows.length - okRows.length
  const totals = {
    revenue: okRows.reduce((sum, r) => sum + r.revenue, 0),
    result: okRows.reduce((sum, r) => sum + r.result, 0),
    cash: okRows.reduce((sum, r) => sum + r.cash, 0),
  }

  // Which clients need the byrå is Hem's and Klienter's: the band is money only.
  const tiles = [
    { label: t('kpi_revenue'), value: formatCurrency(totals.revenue, 'SEK', WHOLE_KRONOR), negative: false },
    { label: t('kpi_result'), value: formatCurrency(totals.result, 'SEK', WHOLE_KRONOR), negative: totals.result < 0 },
    { label: t('kpi_cash'), value: formatCurrency(totals.cash, 'SEK', WHOLE_KRONOR), negative: totals.cash < 0 },
  ]
  const today = todayIsoStockholm()

  const filterLabel = !hasExplicitFilter
    ? t('kpi_filter_all')
    : selectedIds.length === 1
      ? (allClients.find((c) => c.companyId === selectedIds[0])?.name ?? t('kpi_filter_count', { count: 1 }))
      : t('kpi_filter_count', { count: selectedIds.length })

  const presetItems = KPI_PERIOD_PRESETS.map((id) => ({
    id,
    label: t(`kpi_period_${id}`),
  }))

  const columns: Array<{ key: SortKey; label: string; numeric: boolean }> = [
    { key: 'name', label: tClients('col_company'), numeric: false },
    { key: 'revenue', label: t('kpi_revenue'), numeric: true },
    { key: 'result', label: t('kpi_result'), numeric: true },
    { key: 'margin', label: t('kpi_margin'), numeric: true },
    { key: 'cash', label: t('kpi_cash'), numeric: true },
    { key: 'vatLiability', label: t('kpi_vat'), numeric: true },
    { key: 'unbookedCount', label: tClients('col_unbooked'), numeric: true },
  ]

  const SortIcon = sort.desc ? ArrowDownIcon : ArrowUpIcon

  return (
    <div className={cn('space-y-8 transition-opacity duration-150', isPending && 'opacity-60')}>
      <div className="flex flex-wrap items-center gap-2">
        {viewSwitch}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="toolbar" variant="outline" aria-label={t('kpi_filter_label')} className="max-w-64">
              <span className="truncate">{filterLabel}</span>
              <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 min-w-60 overflow-y-auto">
            <DropdownMenuItem onSelect={handleAllCompanies} role="menuitemcheckbox" aria-checked={!hasExplicitFilter}>
              <span className="min-w-0 flex-1 truncate">{t('kpi_filter_all')}</span>
              {!hasExplicitFilter && <CheckIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {allClients.map((client) => {
              const active = hasExplicitFilter && selectedSet.has(client.companyId)
              return (
                <DropdownMenuItem
                  key={client.companyId}
                  role="menuitemcheckbox"
                  aria-checked={active}
                  // Stays open: several clients can be chosen in one go.
                  onSelect={(event) => {
                    event.preventDefault()
                    handleToggleCompany(client.companyId)
                  }}
                >
                  <span className="min-w-0 flex-1 truncate">{client.name}</span>
                  {active && <CheckIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                </DropdownMenuItem>
              )
            })}
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="ml-auto">
          <ContextPicker
            items={presetItems}
            value={preset}
            onChange={handlePreset}
            triggerLabel={t(`kpi_period_${preset}`)}
            ariaLabel={t('kpi_period_picker')}
          />
        </div>
      </div>

      {failedCount > 0 && (
        <AttnLine>{t('kpi_failed_notice', { count: failedCount })}</AttnLine>
      )}

      {/* A flat band of headline numbers between hairlines, straight on the panel: no cards inside it. */}
      <dl className="grid grid-cols-2 gap-x-6 gap-y-4 border-t-hairline border-b-hairline py-4 lg:grid-cols-3">
        {tiles.map((tile) => (
          <div key={tile.label} className="min-w-0">
            <dt className="text-xs font-medium text-muted-foreground">{tile.label}</dt>
            <dd
              className={cn(
                'mt-1 truncate font-display text-2xl tabular-nums text-strong',
                tile.negative && 'text-destructive',
              )}
            >
              {tile.value}
            </dd>
          </div>
        ))}
      </dl>

      <IncomeExpenseChart months={months} />

      <div className="-mx-2 overflow-x-auto">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              {columns.map((col) => (
                <th key={col.key} className={cn(TH_CLASS, col.numeric && 'text-right')}>
                  <button
                    type="button"
                    onClick={() => handleSort(col.key)}
                    className={cn(
                      'inline-flex items-center gap-1',
                      col.numeric && 'flex-row-reverse',
                    )}
                  >
                    {col.label}
                    {sort.key === col.key && <SortIcon className="h-3 w-3" />}
                  </button>
                </th>
              ))}
              <th className={TH_CLASS}>{tClients('col_next_deadline')}</th>
            </tr>
          </thead>
          <tbody className="stagger-enter">
            {sortedRows.map((row) => (
              <tr
                key={row.companyId}
                onClick={() => void enter(row.companyId)}
                className={cn(
                  'cursor-pointer transition-colors duration-150 hover:bg-secondary/35',
                  pendingId && pendingId !== row.companyId && 'opacity-50',
                )}
              >
                <td className={TD_CLASS}>
                  <span className="flex items-center gap-2 whitespace-nowrap" title={row.name}>
                    {/* On a phone a long name gives way, so the figures start in view beside it. */}
                    <span className="max-w-36 truncate font-medium text-foreground md:max-w-none">{row.name}</span>
                    {row.orgNumber && (
                      <span className="hidden text-xs text-muted-foreground tabular-nums md:inline">
                        {row.orgNumber}
                      </span>
                    )}
                    {pendingId === row.companyId && (
                      <SpinnerIcon className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                    )}
                  </span>
                </td>
                {row.failed ? (
                  <td className={cn(TD_CLASS, 'text-muted-foreground')} colSpan={6}>
                    {t('kpi_row_failed')}
                  </td>
                ) : (
                  <>
                    <td className={cn(TD_CLASS, 'text-right tabular-nums')}>
                      {formatRowAmount(row.revenue, 'SEK', WHOLE_KRONOR)}
                    </td>
                    <td
                      className={cn(
                        TD_CLASS,
                        'text-right tabular-nums',
                        row.result < 0 && 'text-destructive',
                      )}
                    >
                      {formatRowAmount(row.result, 'SEK', WHOLE_KRONOR)}
                    </td>
                    <td className={cn(TD_CLASS, 'text-right tabular-nums text-muted-foreground')}>
                      {formatMargin(row.margin)}
                    </td>
                    <td
                      className={cn(
                        TD_CLASS,
                        'text-right tabular-nums',
                        row.cash < 0 && 'text-destructive',
                      )}
                    >
                      {formatRowAmount(row.cash, 'SEK', WHOLE_KRONOR)}
                    </td>
                    <td className={cn(TD_CLASS, 'text-right tabular-nums text-muted-foreground')}>
                      {formatRowAmount(row.vatLiability, 'SEK', WHOLE_KRONOR)}
                    </td>
                    <td className={cn(TD_CLASS, 'text-right tabular-nums')}>
                      {row.unbookedCount > 0 ? (
                        row.unbookedCount
                      ) : (
                        <span className="text-muted-foreground">0</span>
                      )}
                    </td>
                  </>
                )}
                <td className={TD_CLASS}>
                  {row.nextDeadline ? (
                    <span className="flex items-center gap-2">
                      {row.nextDeadline.urgency === 'overdue' && (
                        <Badge variant="destructive">{tClients('deadline_overdue')}</Badge>
                      )}
                      {row.nextDeadline.urgency === 'action_needed' && (
                        <Badge variant="warning">{tClients('deadline_action_needed')}</Badge>
                      )}
                      <span
                        className={cn(
                          'truncate',
                          row.nextDeadline.urgency === 'upcoming' && 'text-muted-foreground',
                        )}
                      >
                        {row.nextDeadline.title}
                      </span>
                      <span className="date-figures text-muted-foreground" title={formatDate(row.nextDeadline.dueDate)}>
                        {shortDate(row.nextDeadline.dueDate, locale, today)}
                      </span>
                    </span>
                  ) : (
                    <span className="text-muted-foreground">-</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
